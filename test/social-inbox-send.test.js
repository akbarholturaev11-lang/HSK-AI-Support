import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {createInboxStore} from "../src/social-inbox-store.js";
import {executeReply,sendOnce,eventIdentity} from "../src/social-inbox-send.js";
const event={accountId:"owned-account",subjectId:"post/a",eventId:"comment",providerCommentId:"owned-account:post%2Fa:comment",platform:"instagram",language:"ru",channel:"comment"};
const secret="test-only-secret-not-production-12345",key="fake",now=Date.parse("2026-12-10T12:00:00Z");
const gates={enabled:true,accountVerified:true,nativeOverlapCleared:true,freshCandidate:true,writePermissionVerified:true,afterCutover:true,otherSendersCoordinated:true,publicBudgetVerified:true};
const usage={verified:true,complete:true,month:"2026-12",sent:0,checkedAt:new Date(now).toISOString()};
function fixture(){
 const db=new DatabaseSync(":memory:");db.exec(readFileSync(new URL("../migrations/003_social_inbox.sql",import.meta.url),"utf8"));db.exec("UPDATE social_inbox_control SET paused=0");
 const binding={prepare(q){return {bind(...args){return {async run(){return {success:true,meta:{changes:Number(db.prepare(q).run(...args).changes)}}},async first(){return db.prepare(q).get(...args)}}}}}};
 const calls=[],verifyReceipt=async x=>({...x,status:"verified-sent",verified:true});
 const fetcher=async(url,opts)=>{calls.push({url,body:JSON.parse(opts.body),method:opts.method,headers:opts.headers});return {ok:true,status:201,json:async()=>url.endsWith("private-replies")?{messageId:"dm-receipt",platform:"instagram"}:{id:"owned-account:post%2Fa:public-receipt",platformCommentId:"public-receipt",isReply:true,platform:"instagram"}};};
 const refresh=async e=>({event:e,gates,usage,reply:{text:"HSK",link:"https://hskai.app/download",contextComplete:true,replyStatus:"candidate",eligiblePrivateReply:true}});
 return {db,calls,args:{event,secret,key,store:createInboxStore(binding),enabled:true,refresh,verifyReceipt,fetcher,clock:()=>now}};
}
test("verified private readback precedes public ack; replay blocked",async()=>{const f=fixture();const r=await executeReply(f.args);assert.equal(r.privateStatus,"verified-sent");assert.equal(r.publicStatus,"verified-sent");assert.equal(f.calls.length,2);assert.ok(f.calls[0].url.endsWith("/owned-account%3Apost%252Fa%3Acomment/private-replies"));assert.ok(f.calls[1].url.endsWith("/replies"));assert.match(f.calls[1].body.text,/личных/);assert.ok(f.calls.every(c=>c.headers["Idempotency-Key"]));assert.notEqual(f.calls[0].headers["Idempotency-Key"],f.calls[1].headers["Idempotency-Key"]);assert.equal(f.db.prepare("SELECT reservations FROM social_inbox_monthly").get().reservations,1);await executeReply(f.args);assert.equal(f.calls.length,2);});
test("HTTP success without independent receipt readback never publicly acknowledges",async()=>{const f=fixture();const r=await executeReply({...f.args,verifyReceipt:async()=>null});assert.equal(r.status,"uncertain");assert.equal(r.publicStatus,"not-attempted");assert.equal(f.calls.length,1);await executeReply(f.args);assert.equal(f.calls.length,1);});
test("429 and timeout consume reservation, no public reply or blind retry",async()=>{for(const fetcher of [async()=>({ok:false,status:429}),async()=>{throw Error("private token");}]){const f=fixture();let n=0;const r=await executeReply({...f.args,fetcher:async()=>{n++;return fetcher()}});assert.equal(r.status,"uncertain");assert.equal(n,1);await executeReply({...f.args,fetcher:async()=>{n++;return fetcher()}});assert.equal(n,1);}});
test("disabled runtime, changed account, or changed draft never sends",async()=>{const f=fixture();assert.equal((await executeReply({...f.args,enabled:false})).status,"blocked");assert.equal((await executeReply({...f.args,refresh:async()=>({event:{...event,accountId:"foreign"}})})).status,"blocked");let n=0;assert.equal((await executeReply({...f.args,refresh:async e=>{const b=await f.args.refresh(e);if(n++)b.reply.text="Другой текст";return b;}})).status,"blocked");assert.equal(f.calls.length,0);});
test("TikTok and YouTube select V1 public transport once and require independently discovered reply ID",async()=>{
 for(const platform of ["tiktok","youtube"]){
 const f=fixture(),e={...event,platform};let posts=0;
 const fetcher=async(url,o)=>{posts++;assert.ok(url.endsWith("/v1/inbox/comments/post%2Fa"));assert.deepEqual(JSON.parse(o.body),{accountId:e.accountId,commentId:e.eventId,message:platform==="tiktok"?"Скачать HSK AI можно на сайте hskai.app.":"Ссылка для скачивания HSK AI — в профиле."});assert.ok(o.headers["Idempotency-Key"]);return {ok:true,status:200,json:async()=>({})};};
 const verifyReceipt=async x=>{assert.equal(x.receiptId,undefined);return {...x,status:"verified-sent",verified:true,receiptId:"owned-account:post%2Fa:r"};};
 const args={...f.args,event:e,fetcher,verifyReceipt};
 assert.equal((await executeReply(args)).status,"verified-sent");await executeReply(args);assert.equal(posts,1);
 }
});
test("V1 HTTP 200 without independent proof never becomes verified or gets retried",async()=>{
 const f=fixture();let posts=0;const args={...f.args,event:{...event,platform:"youtube"},fetcher:async()=>{posts++;return {ok:true,status:200}},verifyReceipt:async()=>null};
 assert.equal((await executeReply(args)).status,"uncertain");await executeReply(args);assert.equal(posts,1);
});
test("conversation sends use opaque ID, idempotency header, exact receipt and no tags",async()=>{const r=await sendOnce({event:{...event,subjectId:"c/a",channel:"dm"},action:"conversation-reply",message:"test",key,attempt:"attempt",fetcher:async(url,opts)=>{assert.ok(url.endsWith("/v2/messages"));assert.equal(opts.headers["Idempotency-Key"],"attempt");assert.deepEqual(JSON.parse(opts.body),{conversationId:"c/a",message:"test"});return {ok:true,status:200,json:async()=>({conversationId:"c/a",messageId:"m"})};}});assert.equal(r.status,"receipt-candidate");});
test("wrong comment or platform receipt cannot authorize ack",async()=>{const f=fixture();const r=await executeReply({...f.args,fetcher:async()=>({ok:true,status:201,json:async()=>({messageId:"x",platform:"facebook"})})});assert.equal(r.status,"uncertain");assert.equal(r.publicStatus,"not-attempted");});
test("HMAC scopes bind same event and differ per action and account",async()=>{const a=await eventIdentity(event,"comment-private",secret),b=await eventIdentity(event,"comment-public",secret),c=await eventIdentity({...event,accountId:"other"},"comment-public",secret);assert.equal(a.scope,b.scope);assert.notEqual(a.id,b.id);assert.notEqual(c.scope,b.scope);});

test("foreign or malformed composite comment IDs fail before reservation or network",async()=>{for(const providerCommentId of ["foreign:post%2Fa:comment","owned-account:another:comment","owned-account:post%2Fa:other","owned-account:post%ZZ:comment",undefined]){const f=fixture();const r=await executeReply({...f.args,event:{...event,providerCommentId}});assert.equal(r.status,"blocked");assert.equal(f.calls.length,0);assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_events").get().n,0);}});
test("V2 receipt candidate is rejected on partial failure or unexpected status",async()=>{for(const d of [{conversationId:"c/a",messageId:"m",partialFailure:{error:"x"}},{conversationId:"wrong",messageId:"m"},{conversationId:"c/a",messageId:"m",messageIds:["m","other"]}]){const r=await sendOnce({event:{...event,subjectId:"c/a",channel:"dm"},action:"conversation-reply",message:"test",key,attempt:"a",fetcher:async()=>({ok:true,status:200,json:async()=>d})});assert.equal(r.status,"uncertain");}});
test("no idempotency key or unsupported channel/action cannot call provider",async()=>{let n=0;const fetcher=async()=>{n++;throw Error("unexpected")};for(const x of [{event,action:"comment-private"},{event:{...event,channel:"dm"},action:"comment-private",attempt:"a"},{event:{...event,platform:"tiktok"},action:"comment-private",attempt:"a"}])assert.equal((await sendOnce({...x,message:"test",key,fetcher})).status,"uncertain");assert.equal(n,0);});

test("accepted private send with missing receipt may send one neutral public reply, never claim delivery or retry private",async()=>{const f=fixture();const r=await executeReply({...f.args,canPublicFallback:()=>true,verifyReceipt:async x=>x.action==="comment-private"?null:{...x,status:"verified-sent",verified:true}});assert.equal(r.privateStatus,"uncertain");assert.equal(r.publicStatus,"verified-sent");assert.equal(f.calls.length,2);assert.doesNotMatch(f.calls[1].body.text,/Ответили|отправили/i);await executeReply(f.args);assert.equal(f.calls.length,2);});

test("successful 200/201 variant is a candidate only with exact action receipt",async()=>{
 for(const status of [200,201]){
  const privateResult=await sendOnce({event,action:"comment-private",message:"test",key,attempt:"a",fetcher:async()=>({ok:true,status,json:async()=>({platform:"instagram",messageId:"m"})})});
  assert.equal(privateResult.status,"receipt-candidate");
  const dmResult=await sendOnce({event:{...event,subjectId:"c/a",channel:"dm"},action:"conversation-reply",message:"test",key,attempt:"a",fetcher:async()=>({ok:true,status,json:async()=>({conversationId:"c/a",messageId:"m"})})});
  assert.equal(dmResult.status,"receipt-candidate");
 }
});
