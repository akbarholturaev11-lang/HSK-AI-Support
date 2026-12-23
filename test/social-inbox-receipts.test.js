import test from "node:test";
import assert from "node:assert/strict";
import {verifyV2Receipt,scheduleReceiptRecheck,runReceiptRechecks} from "../src/social-inbox-receipts.js";
import {eventIdentity} from "../src/social-inbox-send.js";
import {ROUTES} from "../src/social-inbox-routes.js";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
const now=Date.parse("2026-12-10T12:00:00Z"),at=new Date(now).toISOString();
const event={accountId:"account",subjectId:"post/a",eventId:"c",providerCommentId:"account:post%2Fa:c",platform:"instagram",channel:"comment",language:"ru"};
const receiptId="account:post%2Fa:r",message="test",base={event,action:"comment-public",receiptId,message,key:"fake",attemptStartedAt:now-1000,now};
const reply={id:receiptId,platform:"instagram",platformCommentId:"r",parentId:"c",from:{isOwner:true},message,createdTime:at,isHidden:false};
const page=(data,extra={})=>({data,pagination:{hasMore:false,nextCursor:null},...extra});
const response=d=>({ok:true,status:200,json:async()=>d});
const commentPage=r=>page([r],{meta:{platform:"instagram",postId:"post/a"},parentComment:{id:event.providerCommentId}});
test("exact public reply is read back through scoped parent query",async()=>{const r=await verifyV2Receipt({...base,fetcher:async(u,o)=>{assert.equal(o.method,"GET");assert.equal(u.origin,"https://api.zernio.com");assert.equal(u.searchParams.get("parentCommentId"),event.providerCommentId);assert.equal(u.searchParams.get("accountId"),event.accountId);return response(commentPage(reply));}});assert.equal(r.verified,true);});
test("wrong author, parent, text, stale timestamp and missing parent proof are uncertain",async()=>{for(const r of [{...reply,from:{isOwner:false}},{...reply,parentId:"other"},{...reply,message:"other"},{...reply,createdTime:new Date(now-60000).toISOString()}])assert.equal((await verifyV2Receipt({...base,fetcher:async()=>response(commentPage(r))})).verified,false);assert.equal((await verifyV2Receipt({...base,fetcher:async()=>response({...commentPage(reply),parentComment:{id:"other"}})})).verified,false);});
const cid="conversation/a",recipientId="recipient",dm={...event,channel:"dm",subjectId:cid,eventId:"incoming",providerCommentId:undefined};
const c={id:cid,accountId:event.accountId,platform:"instagram",participantId:recipientId,status:"active"};
const m={id:"m",conversationId:cid,accountId:event.accountId,platform:"instagram",direction:"outgoing",message,createdAt:at,deliveryStatus:"sent"};
const dmFetch=(conv=c,msg=m)=>async u=>response(u.pathname.endsWith("/messages")?page([msg],{sortApplied:"sent-desc"}):conv);
test("exact existing DM receipt is verified with independent participant and outgoing read",async()=>{assert.equal((await verifyV2Receipt({...base,event:dm,action:"conversation-reply",receiptId:"m",recipientId,fetcher:dmFetch()})).verified,true);});
test("private reply requires independently resolved exact recipient conversation",async()=>{const args={...base,action:"comment-private",receiptId:"m",recipientId,conversationId:cid};assert.equal((await verifyV2Receipt({...args,fetcher:dmFetch()})).verified,true);for(const x of [{conversationId:undefined},{recipientId:undefined},{recipientId:"other"}])assert.equal((await verifyV2Receipt({...args,...x,fetcher:dmFetch()})).verified,false);});
test("DM wrong account, incoming, failed/pending or no delivery status never confirm",async()=>{for(const x of [{...m,accountId:"other"},{...m,direction:"incoming"},{...m,deliveryStatus:"failed"},{...m,deliveryStatus:"pending"},{...m,deliveryStatus:null},{...m,message:"wrong"}])assert.equal((await verifyV2Receipt({...base,event:dm,action:"conversation-reply",receiptId:"m",recipientId,fetcher:dmFetch(c,x)})).verified,false);});
test("partial pagination, 429 and unsupported TikTok DM cannot certify",async()=>{assert.equal((await verifyV2Receipt({...base,fetcher:async()=>response({...commentPage(reply),pagination:{hasMore:true,nextCursor:"same"}})})).verified,false);assert.equal((await verifyV2Receipt({...base,fetcher:async()=>({ok:false,status:429})})).verified,false);assert.equal((await verifyV2Receipt({...base,event:{...dm,platform:"tiktok"},action:"conversation-reply",recipientId,fetcher:async()=>{throw Error("no read");}})).verified,false);});

test("long DM exact sent receipt does not require unrelated older history",async()=>{let calls=0;const r=await verifyV2Receipt({...base,event:dm,action:"conversation-reply",receiptId:"m",recipientId,fetcher:async u=>{calls++;return response(u.pathname.endsWith("/messages")?page([m],{sortApplied:"sent-desc",pagination:{hasMore:true,nextCursor:"older"}}):c);}});assert.equal(r.verified,true);assert.equal(calls,2);});

test("V1 public acknowledgement independently resolves exact nested owner reply",async()=>{
 for(const platform of ["tiktok","youtube"]){
  const e={...event,platform},args={...base,event:e,receiptId:undefined};
  const row={id:"c",platform,replyCount:1,replies:[{id:"r",platform,from:{isOwner:true},message,createdTime:at}]};
  const body={meta:{accountId:e.accountId,postId:e.subjectId,platform},comments:[row],pagination:{hasMore:false}};
  const result=await verifyV2Receipt({...args,fetcher:async(u,o)=>{assert.equal(o.method,"GET");assert.ok(u.pathname.startsWith("/v1/inbox/comments/"));assert.equal(u.searchParams.get("accountId"),e.accountId);return response(body);}});
  assert.equal(result.verified,true);assert.equal(result.receiptId,receiptId);
  for(const bad of [{...body,meta:{...body.meta,accountId:"other"}},{...body,comments:[{...row,replies:[{...row.replies[0],from:{isOwner:false}}]}]},{...body,comments:[{...row,replies:[{...row.replies[0],createdTime:new Date(now-60000).toISOString()}]}]}]){
    assert.equal((await verifyV2Receipt({...args,fetcher:async()=>response(bad)})).verified,false);
  }
 }
});

test("live V1 message envelope independently confirms exact receipt when V2 misses it",async()=>{
 const args={...base,event:dm,action:"conversation-reply",receiptId:"m",recipientId};
 for(const msg of [m,{...m,deliveryStatus:"read"}]){
 let calls=0;
 const r=await verifyV2Receipt({...args,fetcher:async(u,o)=>{calls++;assert.equal(o.method,"GET");if(u.pathname.startsWith("/v1/")){assert.equal(u.searchParams.get("accountId"),event.accountId);assert.equal(u.searchParams.get("sortOrder"),"desc");return response({status:"success",messages:[msg],pagination:{hasMore:false},sortOrderApplied:"desc"});}return response(u.pathname.endsWith("/messages")?page([],{sortApplied:"sent-desc"}):c);}});
 assert.equal(r.verified,true);assert.equal(calls,3);
 }
 for(const bad of [{...m,id:"foreign"},{...m,accountId:"foreign"},{...m,deliveryStatus:undefined},{...m,direction:"incoming"}]){
 const r=await verifyV2Receipt({...args,fetcher:async u=>response(u.pathname.startsWith("/v1/")?{messages:[bad]}:u.pathname.endsWith("/messages")?page([],{sortApplied:"sent-desc"}):c)});
 assert.equal(r.verified,false);
 }
 let v1=0;const r=await verifyV2Receipt({...args,fetcher:async u=>{if(u.pathname.startsWith("/v1/"))v1++;return u.pathname.endsWith("/messages")?{ok:false,status:429}:response(c);}});
 assert.equal(r.verified,false);assert.equal(v1,0);
});

test("nested TikTok receipt requires exact parent, never a sibling owner's reply",async()=>{
 const e={...event,platform:"tiktok",eventId:"next",providerCommentId:"account:post%2Fa:next"};
 const owner={id:"r",platform:"tiktok",parentId:"next",from:{isOwner:true},message,createdTime:at};
 const target={id:"next",platform:"tiktok",parentId:"c",replyCount:1,replies:[owner]};
 const root={id:"c",platform:"tiktok",replyCount:1,replies:[target]};
 const body={meta:{accountId:e.accountId,postId:e.subjectId,platform:e.platform},pagination:{hasMore:false},comments:[root]};
 const args={...base,event:e,receiptId:undefined};
 assert.equal((await verifyV2Receipt({...args,fetcher:async()=>response(body)})).verified,true);
 const wrong={...body,comments:[{...root,replies:[{...target,replies:[{...owner,parentId:"c"}]}]}]};
 assert.equal((await verifyV2Receipt({...args,fetcher:async()=>response(wrong)})).verified,false);
});

test("accepted uncertain receipt rechecks after cache window, only GET, exact bound evidence, no plaintext",async()=>{
 const route=ROUTES.find(r=>r.platform==="youtube"&&r.language==="ru"),secret="test-only-secret-32-byte-minimum-value";
 const e={accountId:route.accountId,platform:route.platform,language:route.language,subjectId:"video",eventId:"c",providerCommentId:route.accountId+":video:c",channel:"comment"};
 const db=new DatabaseSync(":memory:");
 for(const name of ["003_social_inbox.sql","004_social_inbox_ingress.sql","005_social_inbox_read_health.sql","010_social_inbox_account_control.sql","015_social_inbox_feedback.sql","017_social_inbox_receipt_recheck.sql"])db.exec(readFileSync(new URL("../migrations/"+name,import.meta.url),"utf8"));
 db.exec("UPDATE social_inbox_control SET paused=0");
 db.prepare("INSERT INTO social_inbox_account_control VALUES(?,0,?)").run(route.accountId,now);
 const ids=await eventIdentity(e,"comment-public",secret);
 db.prepare("INSERT INTO social_inbox_events(id,scope,action,status,attempt,month,reserved_at) VALUES(?,?,?,'uncertain',?,?,?)").run(ids.id,ids.scope,"comment-public","attempt","2026-12",now);
 const DB={prepare(q){return {bind(...a){return {async first(){return db.prepare(q).get(...a)},async all(){return {success:true,results:db.prepare(q).all(...a)}},async run(){return {success:true,meta:{changes:Number(db.prepare(q).run(...a).changes)}}}}}}}};
 const env={DB,SOCIAL_INBOX_EXECUTION_ENABLED:"true",SOCIAL_INBOX_READ_ENABLED:"true",SOCIAL_INBOX_V2_READ_ACCOUNT_IDS:route.accountId,SOCIAL_INBOX_LOCATOR_KEY:"a".repeat(64),SOCIAL_INBOX_EVENT_HMAC_SECRET:secret,ZERNIO_RU_API_KEY:"fake"};
 const args={event:e,action:"comment-public",message:"expected private test content",attemptStartedAt:now,id:ids.id,attempt:"attempt",now};
 assert.equal(await scheduleReceiptRecheck(env,{...args,id:"f".repeat(64)}),false);
 assert.equal(await scheduleReceiptRecheck(env,args),true);
 assert.equal(await scheduleReceiptRecheck(env,args),false);
 assert.ok(!JSON.stringify(db.prepare("SELECT * FROM social_inbox_receipt_recheck").all()).includes(args.message));
 let reads=0,atTime=now+11*60000,visible=false;
 const fetcher=async(u,o)=>{
  reads++;assert.equal(o.method,"GET");assert.equal(u.searchParams.get("view"),"full");
  return response({meta:{accountId:e.accountId,postId:e.subjectId,platform:e.platform},pagination:{hasMore:false},comments:[{id:"c",platform:e.platform,replyCount:1,replies:[{id:"r",platform:e.platform,parentId:"c",from:{isOwner:true},message:visible?args.message:"wrong",createdTime:new Date(now+1000).toISOString()}]}]});
 };
 assert.deepEqual(await runReceiptRechecks(env,{clock:()=>now,fetcher}),{checked:0,verified:0});assert.equal(reads,0);
 assert.deepEqual(await runReceiptRechecks(env,{clock:()=>atTime,fetcher}),{checked:1,verified:0});
 assert.equal(db.prepare("SELECT status FROM social_inbox_events").get().status,"uncertain");
 visible=true;atTime+=300000;
 assert.deepEqual(await runReceiptRechecks(env,{clock:()=>atTime,fetcher}),{checked:1,verified:1});
 assert.equal(db.prepare("SELECT status FROM social_inbox_events").get().status,"verified-sent");
 assert.equal(db.prepare("SELECT count(*) n FROM social_inbox_receipt_recheck").get().n,0);
 assert.equal(reads,2);
});
