import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {createSocialPolicyReader,recipientPolicyKey} from "../src/social-inbox-policy.js";
import {ROUTES} from "../src/social-inbox-routes.js";
const route=ROUTES.find(r=>r.group==="ru-primary"&&r.platform==="instagram"),now=Date.parse("2026-12-10T12:00:00Z"),secret="test-only-secret-32-byte-minimum-value";
function fixture(){
 const db=new DatabaseSync(":memory:");for(const p of ["003_social_inbox.sql","010_social_inbox_account_control.sql","012_social_inbox_recovery.sql","014_social_inbox_policy.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));
 const DB={prepare(q){return{bind(...a){return{async first(){return db.prepare(q).get(...a)}}}}}};
 const env={DB,SOCIAL_INBOX_EXECUTION_ENABLED:"true",SOCIAL_INBOX_EVENT_HMAC_SECRET:secret};
 const event={accountId:route.accountId,platform:route.platform,language:route.language,channel:"comment",subjectId:"post",eventId:"comment",providerCommentId:route.accountId+":post:comment"},ctx={event,recipientId:"person",text:"HSK",occurredAt:now-1000};
 const enable=()=>{db.exec("UPDATE social_inbox_control SET paused=0");db.prepare("INSERT INTO social_inbox_account_control VALUES(?,0,?,?)").run(route.accountId,now,now-60000);db.prepare("INSERT INTO social_inbox_release_evidence VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(route.accountId,route.platform,route.group,now-60000,now-1000,now+60000,1,1,1,1,1,1,"test evidence");db.prepare("INSERT INTO social_inbox_usage_evidence VALUES(1,?,?,?,?,?)").run("2026-12",12,now,1,"test meter");};
 return {db,env,ctx,enable,read:createSocialPolicyReader(env,{clock:()=>now})};
}
test("default no evidence and global or account pause fail closed",async()=>{const f=fixture();assert.equal(await f.read(f.ctx,{stage:"draft"}),null);f.enable();assert.ok(await f.read(f.ctx,{stage:"draft"}));for(const q of ["UPDATE social_inbox_control SET paused=1","UPDATE social_inbox_control SET paused=0;UPDATE social_inbox_account_control SET paused=1"]){f.db.exec(q);assert.equal(await f.read(f.ctx),null);}});
test("verified scoped fresh evidence and quota only, no assumed AI proof",async()=>{const f=fixture();f.enable();const p=await f.read(f.ctx,{stage:"send",action:"comment-private"});assert.equal(p.usage.sent,12);assert.equal(p.eligiblePrivateReply,true);assert.equal(p.aiProof,undefined);assert.equal(p.gates.nativeOverlapCleared,true);assert.equal(await f.read({...f.ctx,event:{...f.ctx.event,platform:"facebook"}}),null);assert.equal(await f.read({...f.ctx,occurredAt:now-61000}),null);});
test("stale quota or unknown private entitlement not bypassed",async()=>{const f=fixture();f.enable();f.db.exec("UPDATE social_inbox_usage_evidence SET checked_at="+(now-901000));assert.equal((await f.read(f.ctx)).eligiblePrivateReply,false);assert.equal(await f.read(f.ctx,{action:"comment-private"}),null);f.db.exec("UPDATE social_inbox_release_evidence SET private_verified=0");assert.equal((await f.read(f.ctx)).eligiblePrivateReply,false);assert.equal(await f.read(f.ctx,{action:"comment-private"}),null);});
test("no optout proof, recorded optout, STOP and uncoordinated native sender are blocked",async()=>{const f=fixture();f.enable();assert.equal(await f.read({...f.ctx,text:"STOP"}),null);const key=await recipientPolicyKey(f.ctx.event,f.ctx.recipientId,secret);f.db.prepare("INSERT INTO social_inbox_optout VALUES(?)").run(key);assert.equal(await f.read(f.ctx),null);f.db.exec("DELETE FROM social_inbox_optout;UPDATE social_inbox_release_evidence SET native_disabled=0");assert.equal(await f.read(f.ctx),null);});
test("owner activation persists without daily reapproval; cutover, verified scope and pause remain mandatory",async()=>{
 const f=fixture();f.enable();
 f.db.exec("UPDATE social_inbox_release_evidence SET valid_until="+now+",optout_complete=0");
 assert.ok(await f.read({...f.ctx,text:"Как скачать приложение?"}));
 assert.ok(await f.read({...f.ctx,text:"Спасибо!"}));
 assert.ok(await f.read({...f.ctx,text:"Сколько стоит подписка?"}));
 assert.equal(await f.read({...f.ctx,occurredAt:now-61000}),null);
 assert.equal(await f.read(f.ctx,{action:"conversation-reminder"}),null);
 f.db.exec("UPDATE social_inbox_account_control SET recovery_after_at="+(now-30000));
 assert.equal(await f.read(f.ctx),null);
});
test("all 13 verified owned routes include Facebook TJ; no test-only username or keyword restriction",async()=>{
 assert.equal(ROUTES.filter(r=>!r.blocked).length,13);
 assert.equal(ROUTES.find(r=>r.accountId==="6ae161de384955d3b3ff194b").blocked,false);
 const f=fixture();f.enable();f.db.exec("UPDATE social_inbox_release_evidence SET optout_complete=0");
 assert.ok(await f.read({...f.ctx,text:"Как работает приложение?"}));
 assert.equal(await f.read({...f.ctx,text:"STOP"}),null);
 const key=await recipientPolicyKey(f.ctx.event,f.ctx.recipientId,secret);
 f.db.prepare("INSERT INTO social_inbox_optout VALUES(?)").run(key);
 assert.equal(await f.read(f.ctx),null);
});

test("a missed meter refresh does not stop public replies; incomplete usage blocks only private sends",async()=>{const f=fixture();f.enable();f.db.exec("UPDATE social_inbox_usage_evidence SET checked_at="+(now-301000));assert.ok(await f.read(f.ctx));f.db.exec("UPDATE social_inbox_usage_evidence SET complete=0");assert.equal((await f.read(f.ctx)).eligiblePrivateReply,false);assert.ok(await f.read({...f.ctx,text:"Какие уроки?"},{action:"comment-public"}));assert.equal(await f.read(f.ctx,{action:"comment-private"}),null);assert.equal(await f.read({...f.ctx,event:{...f.ctx.event,channel:"dm"}},{action:"conversation-reply"}),null);});
