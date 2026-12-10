import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {createInboxStore} from "../src/social-inbox-store.js";
const sql=readFileSync(new URL("../migrations/003_social_inbox.sql",import.meta.url),"utf8");
const now=Date.parse("2026-12-10T12:00:00Z"),scope="a".repeat(64),id="b".repeat(64);
const gates={enabled:true,accountVerified:true,nativeOverlapCleared:true,freshCandidate:true,writePermissionVerified:true,afterCutover:true,otherSendersCoordinated:true,publicBudgetVerified:true,reminderEligibilityVerified:true};
const usage={verified:true,complete:true,month:"2026-12",sent:0,checkedAt:new Date(now).toISOString()};
const req={id,scope,action:"comment-private",now,gates,usage};
function fixture(enable=true){
  const db=new DatabaseSync(":memory:");db.exec(sql);
  if(enable)db.exec("UPDATE social_inbox_control SET paused=0");
  const binding={prepare(q){return {bind(...args){return {async run(){return {success:true,meta:{changes:Number(db.prepare(q).run(...args).changes)}}},async first(){return db.prepare(q).get(...args)}}}}}};
  return {db,binding,store:createInboxStore(binding)};
}
test("paused default, missing permission and unknown usage block",async()=>{const f=fixture(false);assert.equal((await f.store.reserve(req)).status,"blocked");f.db.exec("UPDATE social_inbox_control SET paused=0");assert.equal((await f.store.reserve({...req,gates:{}})).status,"blocked");assert.equal((await f.store.reserve({...req,usage:{}})).status,"blocked");});
test("real SQLite atomic insert/trigger and duplicate prevention across instances",async()=>{const f=fixture();const r=await Promise.all([f.store.reserve(req),createInboxStore(f.binding).reserve(req)]);assert.equal(r.filter(x=>x.status==="reserved").length,1);assert.equal(f.db.prepare("SELECT reservations FROM social_inbox_monthly").get().reservations,1);assert.equal((await f.store.reserve({...req,id:"c".repeat(64)})).status,"blocked");});
test("global budget includes reservations, warns and blocks at cap",async()=>{const f=fixture();const r=await f.store.reserve({...req,usage:{...usage,sent:9999}});assert.equal(r.warning,true);assert.equal((await f.store.reserve({...req,id:"c".repeat(64),scope:"d".repeat(64),usage:{...usage,sent:9999}})).status,"blocked");});
test("public ack requires verified private outcome in same scope",async()=>{const f=fixture();const pub={...req,id:"c".repeat(64),action:"comment-public",receiptType:"private-ack"};const r=await f.store.reserve(req);assert.equal((await f.store.reserve(pub)).status,"blocked");assert.equal((await f.store.settle({id,attempt:r.attempt,status:"verified-sent"})).status,"blocked");assert.equal((await f.store.settle({id,attempt:r.attempt,status:"verified-sent",verified:true,receiptDigest:"d".repeat(64)})).status,"verified-sent");assert.equal((await f.store.reserve({...pub,scope:"e".repeat(64)})).status,"blocked");assert.equal((await f.store.reserve(pub)).status,"reserved");assert.equal(f.db.prepare("SELECT reservations FROM social_inbox_monthly").get().reservations,1);});
test("uncertain send cannot retry or acknowledge; verified non-send permits fallback",async()=>{const f=fixture();const r=await f.store.reserve(req);const pub={...req,id:"c".repeat(64),action:"comment-public",receiptType:"private-fallback"};await f.store.settle({id,attempt:r.attempt,status:"uncertain"});assert.equal((await f.store.reserve(req)).status,"blocked");assert.equal((await f.store.reserve(pub)).status,"blocked");await f.store.settle({id,attempt:r.attempt,status:"definitive-not-sent",verified:true});assert.equal((await f.store.reserve(pub)).status,"reserved");});
test("reminders require independent gate and share budget",async()=>{const f=fixture();const r={...req,action:"conversation-reminder"};assert.equal((await f.store.reserve({...r,gates:{...gates,reminderEligibilityVerified:false}})).status,"blocked");assert.equal((await f.store.reserve(r)).status,"reserved");assert.equal((await f.store.reserve(r)).status,"blocked");});
