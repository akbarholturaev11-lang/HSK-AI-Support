import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {createPendingStore} from "../src/social-inbox-pending.js";
import {createDraftCache} from "../src/social-inbox-draft-cache.js";
import {isSocialOptout,persistSocialOptout,recipientPolicyKey} from "../src/social-inbox-policy.js";
import {readExact} from "../src/social-inbox-exact-read.js";
import {notifySocialUsageWarning} from "../src/social-inbox-operator.js";
import {ROUTES} from "../src/social-inbox-routes.js";
const now=Date.parse("2026-12-10T12:00:00Z"),month="2026-12",route=ROUTES.find(r=>r.group==="ru-primary"&&r.platform==="instagram"),secret="test-only-event-secret-32-bytes-minimum";
const event={accountId:route.accountId,platform:"instagram",language:"ru",channel:"dm",subjectId:"conv",eventId:"stop"};
function fixture(){
 const db=new DatabaseSync(":memory:");
 for(const p of ["003_social_inbox.sql","004_social_inbox_ingress.sql","014_social_inbox_policy.sql","016_social_inbox_audit_repairs.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));
 const DB={prepare(q){return {bind(...a){return {async run(){return {success:true,meta:{changes:Number(db.prepare(q).run(...a).changes)}}},async all(){return {success:true,results:db.prepare(q).all(...a)}},async first(){return db.prepare(q).get(...a)}}}}}};
 const env={DB,SOCIAL_INBOX_EVENT_HMAC_SECRET:secret,SOCIAL_INBOX_LOCATOR_KEY:"a".repeat(64),SOCIAL_INBOX_OPERATOR_ENABLED:"true",ADMIN_CHAT_ID:"-123456789"};
 const id="a".repeat(64);
 db.prepare("INSERT INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at) VALUES(?,?,?,?,?,?)").run(id,route.accountId,"message.received",now,now,now);
 return {db,env,id};
}
test("429 wait does not consume read attempts or wake before provider Retry-After",async()=>{
 const f=fixture(),s=createPendingStore(f.env.DB);
 const a=await s.claim(now);assert.equal(a.attempts,1);
 assert.equal(await s.finish({eventKey:a.event_key,token:a.lease_token,now:now+1,outcome:"defer",retryAt:now+600000}),true);
 assert.equal(await s.claim(now+599999),null);
 assert.equal((await s.claim(now+600000)).attempts,1);
});
test("deferrals cannot extend original DM eligibility window",async()=>{
 const f=fixture(),s=createPendingStore(f.env.DB),a=await s.claim(now);
 await s.finish({eventKey:a.event_key,token:a.lease_token,now:now+1,outcome:"defer",retryAt:now+23*3600000});
 assert.equal(f.db.prepare("SELECT status FROM social_inbox_pending").get().status,"review");
});
test("validated answer encrypted, survives re-lease, rejects changed context and stale claim",async()=>{
 const f=fixture(),s=createPendingStore(f.env.DB);let t=now;const a=await s.claim(t);
 const c={event,recipientId:"person",text:"private question",history:[],occurredAt:now},p={link:"https://hskai.app/download",eligibleConversation:true},draft={status:"ai-draft",language:"ru",answer:"Проверенный ответ."};
 const cache=createDraftCache(f.env,a,{clock:()=>t,leaseActive:async()=>true});await cache.put(c,p,draft);
 const row=f.db.prepare("SELECT draft_cipher,draft_cached_at FROM social_inbox_pending").get();assert.ok(!row.draft_cipher.includes(draft.answer));assert.ok(!row.draft_cipher.includes("person"));assert.equal(row.draft_cached_at,t);
 await s.finish({eventKey:a.event_key,token:a.lease_token,now:t+1,outcome:"retry-read"});t+=61000;
 const b=await s.claim(t),next=createDraftCache(f.env,b,{clock:()=>t,leaseActive:async()=>true});
 assert.deepEqual(await next.get(c,p),draft);assert.equal(await next.get({...c,text:"changed"},p),null);assert.equal(await next.get({...c,recipientId:"other"},p),null);await assert.rejects(()=>cache.get(c,p));
});
test("superseded STOP on exact scoped Meta conversation persists opaque recipient optout",async()=>{
 const f=fixture(),scope={accountId:route.accountId,platform:route.platform},m=(id,text,at)=>({id,...scope,conversationId:"conv",direction:"incoming",senderId:"person",message:text,createdAt:new Date(at).toISOString()});
 const rows=[m("new","HSK",now-1000),m("stop","STOP",now-2000)];
 const fetcher=async u=>({ok:true,status:200,json:async()=>u.pathname.endsWith("/messages")?{data:rows,pagination:{hasMore:false,nextCursor:null},sortApplied:"sent-desc"}:{id:"conv",...scope,status:"active",participantId:"person"}});
 const r=await readExact({route,locator:{kind:"dm",subjectId:"conv",eventId:"new"},key:"fake",now,fetcher,observeHuman:true});
 assert.equal(r.status,"opted-out");assert.equal(r.optoutRecipient,"person");assert.ok(isSocialOptout("HSK\nSTOP"));
 await persistSocialOptout(f.env,route,r.optoutRecipient);await persistSocialOptout(f.env,route,r.optoutRecipient);
 const saved=f.db.prepare("SELECT * FROM social_inbox_optout").all();
 assert.equal(saved.length,1);assert.equal(saved[0].recipient_key,await recipientPolicyKey(event,"person",secret));assert.ok(!JSON.stringify(saved).includes("person"));
});
test("8k warning is delivered at most once to verified private operator group",async()=>{
 const f=fixture();f.db.prepare("INSERT INTO social_inbox_monthly(month,reservations) VALUES(?,?)").run(month,8000);f.db.prepare("INSERT INTO social_inbox_usage_evidence VALUES(1,?,?,?,?,?)").run(month,0,now,1,"test meter");let sends=0;
 const telegram=async(method,args)=>method==="getChat"?{id:args.chat_id,type:"supergroup"}:(sends++,{chat:{id:args.chat_id},message_id:1});
 const args={telegram,clock:()=>now};
 assert.equal((await notifySocialUsageWarning(f.env,args)).status,"sent");
 assert.equal((await notifySocialUsageWarning(f.env,args)).reason,"duplicate-or-unavailable");assert.equal(sends,1);
});

test("explicit natural opt-out in RU TJ UZ and EN; educational or quoted terms do not opt out",()=>{
 for(const s of ["STOP","не пишите мне","Пожалуйста, больше не пишите мне","Дигар нанависед","Илтимос, ба ман дигар нанависед","Бошқа ёзманг","Boshqa yozmang","Iltimos, boshqa yozmang","Menga boshqa yozmang","Please don't message me again","a".repeat(700)+"\nSTOP"]){
  assert.equal(isSocialOptout(s),true,s);
 }
 for(const s of ["Что значит STOP?","Как сказать не пишите мне на китайском?","Boshqa yozmang degani nima?","请解释 STOP","Iltimos yordam bering","Не пишите иероглиф без pinyin","\"STOP\""]){
  assert.equal(isSocialOptout(s),false,s);
 }
});
