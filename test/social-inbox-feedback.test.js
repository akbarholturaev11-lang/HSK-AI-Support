import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {observeFeedback,finishFeedback,buildFeedbackReport,exportDailyFeedback} from "../src/social-inbox-feedback.js";
import {eventIdentity} from "../src/social-inbox-send.js";
import {ROUTES} from "../src/social-inbox-routes.js";
const route=ROUTES.find(r=>r.group==="ru-primary"&&r.platform==="instagram"),now=Date.parse("2026-12-10T12:00:00Z"),end=Date.parse("2026-12-11T00:00:00Z"),secret="test-only-secret-32-byte-minimum-value",locator={kind:"comment",subjectId:"post",eventId:"comment"},event={accountId:route.accountId,platform:route.platform,language:route.language,channel:"comment",subjectId:locator.subjectId,eventId:locator.eventId};
function fixture(){
 const db=new DatabaseSync(":memory:");for(const p of ["003_social_inbox.sql","004_social_inbox_ingress.sql","007_social_inbox_ai_budget.sql","015_social_inbox_feedback.sql","017_social_inbox_receipt_recheck.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));
 const DB={prepare(q){return{bind(...a){return{async run(){return {success:true,meta:{changes:Number(db.prepare(q).run(...a).changes)}}},async first(){return db.prepare(q).get(...a)},async all(){return {success:true,results:db.prepare(q).all(...a)}}}}}}};
 const writes=[];const env={DB,SOCIAL_INBOX_FEEDBACK_ENABLED:"true",SOCIAL_INBOX_EVENT_HMAC_SECRET:secret,KB:{async put(key,body){writes.push({key,report:JSON.parse(body)});}}};
 const item={event_key:"a".repeat(64),account_id:route.accountId,lease_token:"lease"};
 db.prepare("INSERT INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,status,available_at,lease_token,lease_until) VALUES(?,?,?,?,?,'leased',?,?,?)").run(item.event_key,item.account_id,"comment.received",now-1000,now,now,item.lease_token,now+60000);
 const args={route,locator,item,result:{status:"exact-candidate",context:{event,text:"Почему так дорого?",recipientId:"private-person"}},now};
 return {db,env,args,writes};
}
test("repeat observation dedupes and only retains categorical metadata",async()=>{const f=fixture();assert.equal(await observeFeedback(f.env,f.args),true);assert.equal(await observeFeedback(f.env,f.args),true);const rows=f.db.prepare("SELECT * FROM social_inbox_feedback").all();assert.equal(rows.length,1);assert.equal(rows[0].topic,"price-objection");assert.equal(rows[0].eligible,1);assert.ok(!JSON.stringify(rows).includes("private-person"));assert.ok(!JSON.stringify(rows).includes("Почему"));});
test("aggregate joins verified action outcomes, never labels unknown delivery or conversion as success",async()=>{const f=fixture();await observeFeedback(f.env,f.args);for(const [action,status] of [["comment-private","verified-sent"],["comment-public","uncertain"]]){const {scope,id}=await eventIdentity(event,action,secret);f.db.prepare("INSERT INTO social_inbox_events(id,scope,action,status,attempt,month,reserved_at) VALUES(?,?,?,?,?,?,?)").run(id,scope,action,status,"test","2026-12",now);}await finishFeedback(f.env,{item:f.args.item,result:{status:"execution-review"},now});f.db.exec("UPDATE social_inbox_pending SET status='review'");const r=await buildFeedbackReport(f.env.DB,{endAt:end});assert.equal(r.counts.observed_events,1);assert.equal(r.counts.verified_dm,1);assert.equal(r.counts.verified_public,0);assert.equal(r.counts.unresolved_actions,1);assert.equal(r.unknown.proPurchases,null);assert.equal(r.unknown.manualReplies,null);assert.equal(r.coverage,"observed-only-not-provider-complete");});
test("wrong lease, outgoing event and disabled flag never record",async()=>{const f=fixture();assert.equal(await observeFeedback(f.env,{...f.args,item:{...f.args.item,lease_token:"other"}}),false);assert.equal(await observeFeedback(f.env,{...f.args,locator:{...locator,kind:"outgoing"}}),false);assert.equal(await observeFeedback({...f.env,SOCIAL_INBOX_FEEDBACK_ENABLED:"false"},f.args),false);assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_feedback").get().n,0);});
test("daily and seven-day private R2 reports use exact UTC cohorts, no raw keys or messages",async()=>{const f=fixture();await observeFeedback(f.env,f.args);assert.equal(await exportDailyFeedback(f.env,{now:end+3*3600000}),true);assert.equal(f.writes.length,2);assert.equal(f.writes[0].key,"private-social-feedback/v1/daily/2026-12-10.json");assert.equal(f.writes[1].report.window.start,"2026-12-04T00:00:00.000Z");assert.equal(f.writes[0].report.counts.observed_events,1);assert.ok(!JSON.stringify(f.writes).includes(f.args.item.event_key));assert.ok(!JSON.stringify(f.writes).includes("private-person"));assert.equal(await exportDailyFeedback({...f.env,SOCIAL_INBOX_FEEDBACK_ENABLED:"false"},{now:end}),false);});

test("feedback completion belongs only to exact active lease; late old worker cannot overwrite newer outcome",async()=>{
 const f=fixture(),old=f.args.item;await observeFeedback(f.env,f.args);
 f.db.prepare("UPDATE social_inbox_pending SET lease_token=?,lease_until=?").run("new",now+120000);
 const item={...old,lease_token:"new"};
 assert.equal(await finishFeedback(f.env,{item,result:{status:"reply-verified"},now:now+1000}),true);
 assert.equal(await finishFeedback(f.env,{item:old,result:{status:"retry"},now:now+2000}),false);
 f.db.exec("UPDATE social_inbox_pending SET status='done',lease_token=NULL,lease_until=NULL");
 assert.equal(await finishFeedback(f.env,{item:old,result:{status:"retry"},now:now+3000}),false);
 assert.equal(f.db.prepare("SELECT outcome FROM social_inbox_feedback").get().outcome,"reply-verified");
});

test("diagnostic stores only approved categorical cause, never arbitrary content",async()=>{
 const f=fixture();await observeFeedback(f.env,f.args);
 await finishFeedback(f.env,{item:f.args.item,result:{status:"execution-review",diagnosticReason:"answer-unverified"},now});
 assert.equal(f.db.prepare("SELECT diagnostic_reason FROM social_inbox_feedback").get().diagnostic_reason,"answer-unverified");
 await finishFeedback(f.env,{item:f.args.item,result:{status:"execution-review",diagnosticReason:"private customer text"},now});
 assert.equal(f.db.prepare("SELECT diagnostic_reason FROM social_inbox_feedback").get().diagnostic_reason,null);
});
