import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {inspectV2} from "../src/social-inbox-v2-read.js";
import {processPendingRead,drainPendingReads,runSocialReadCron,fallbackRoutes,runFallbackRound,missingCommentRetryAt} from "../src/social-inbox-read-runner.js";
import {ROUTES} from "../src/social-inbox-routes.js";
const route=ROUTES.find(r=>r.group==="ru-primary"&&r.platform==="instagram"),now=Date.parse("2026-12-10T12:00:00Z"),at=new Date(now-1000).toISOString();
const scope={accountId:route.accountId,platform:route.platform},meta={accountsQueried:1,accountsFailed:0,failedAccounts:[]};
const page=(data,extra={})=>({data,pagination:{nextCursor:null,hasMore:false},...extra});
const post={id:"post",...scope,isAd:false},comment={id:route.accountId+":post:comment",platform:"instagram",message:"private-text",createdTime:at,from:{id:"private-user",isOwner:false},isHidden:false,canReply:true,replyCount:0,replies:[]};
const response=d=>({ok:true,status:200,json:async()=>d});
const fetchComments=(calls=[],c=comment)=>async(u,o)=>{calls.push(u.href);assert.equal(o.method,"GET");assert.equal(u.origin,"https://api.zernio.com");assert.equal(u.searchParams.get("accountId"),route.accountId);return response(u.pathname.endsWith("/posts")?page([post],{meta}):page([c],{meta:{platform:"instagram",postId:"post"}}));};
const read=(fetcher,channel="comments",r=route)=>inspectV2({route:r,key:"fake",channel,now,fetcher});
test("V2 paths and aggregate-only output",async()=>{const calls=[];const r=await read(fetchComments(calls));assert.equal(r.status,"sample-ok");assert.equal(r.candidate,1);assert.equal(calls.length,2);assert.ok(calls[0].includes("/v2/comments/posts"));assert.ok(!JSON.stringify(r).includes("private"));});
test("owner reply, missing owner and cross-account never become candidates",async()=>{for(const c of [{...comment,replyCount:1,replies:[{from:{isOwner:true}}]},{...comment,from:{id:"x"}},{...comment,id:"foreign:post:comment"}])assert.equal((await read(fetchComments([],c))).candidate,0);});
test("opaque cursor and bounded partial coverage",async()=>{let n=0;const r=await read(async u=>{n++;if(n===1)return response(page([],{meta,pagination:{hasMore:true,nextCursor:"opaque"}}));if(n===2){assert.equal(u.searchParams.get("cursor"),"opaque");return response(page([post],{meta,pagination:{hasMore:true,nextCursor:"more"}}));}return response(page([comment],{meta:{platform:"instagram",postId:"post"}}));});assert.equal(r.status,"partial");assert.equal(r.requests,3);});
test("Meta DM latest inbound vs manual outgoing and foreign account",async()=>{const c={id:"conv/a",...scope,updatedTime:at},m={id:"m",conversationId:c.id,...scope,direction:"incoming",createdAt:at,message:"private"};for(const [x,expected] of [[m,"candidate"],[{...m,direction:"outgoing"},"answered"],[{...m,accountId:"foreign"},"schema"]]){const r=await read(async u=>response(u.pathname.endsWith("/conversations")?page([c],{meta}):page([x],{sortApplied:"sent-desc"})),"dm");assert.equal(expected==="schema"?r.status:r[expected],expected==="schema"?"schema":1);}});
test("429 Retry-After and TikTok DM blocked",async()=>{let n=0;const r=await read(async()=>{n++;return {ok:false,status:429,headers:new Headers({"Retry-After":"600"})};});assert.equal(r.retryMs,600000);assert.equal(n,1);assert.equal((await read(async()=>{throw Error("no call");},"dm",ROUTES.find(r=>r.platform==="tiktok"))).status,"disabled");});
function fixture(){const db=new DatabaseSync(":memory:");for(const p of ["004_social_inbox_ingress.sql","005_social_inbox_read_health.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));const DB={prepare(q){return{bind(...a){return{async run(){return{success:true,meta:{changes:Number(db.prepare(q).run(...a).changes)}}},async all(){return{success:true,results:db.prepare(q).all(...a)}}}}}}};const env={DB,SOCIAL_INBOX_INGRESS_ENABLED:"true",SOCIAL_INBOX_READ_ENABLED:"true",SOCIAL_INBOX_V2_READ_ACCOUNT_IDS:route.accountId,ZERNIO_RU_API_KEY:"fake"};const enqueue=id=>db.prepare("INSERT INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at) VALUES(?,?,?,?,?,?)").run(id.repeat(64),route.accountId,"comment.received",now,now,now);return {db,env,enqueue};}
test("default off and pending diagnostic only",async()=>{const f=fixture();f.enqueue("a");assert.equal((await processPendingRead({...f.env,SOCIAL_INBOX_READ_ENABLED:"false"},{clock:()=>now})).status,"disabled");assert.equal(f.db.prepare("SELECT attempts FROM social_inbox_pending").get().attempts,0);assert.equal((await processPendingRead(f.env,{clock:()=>now,fetcher:fetchComments()})).status,"sample-ok");assert.equal(f.db.prepare("SELECT status FROM social_inbox_pending").get().status,"done");assert.equal(f.db.prepare("SELECT candidate FROM social_inbox_read_health").get().candidate,1);});
test("persistent credential group cooldown",async()=>{const f=fixture();f.enqueue("a");f.enqueue("b");let n=0;const fetcher=async()=>{n++;return {ok:false,status:429,headers:new Headers({"Retry-After":"600"})};};assert.equal((await processPendingRead(f.env,{clock:()=>now,fetcher})).status,"rate-limited");assert.equal((await processPendingRead(f.env,{clock:()=>now,fetcher})).status,"cooldown");assert.equal(n,1);});
test("fallback slots cover all 13 routes without group overlap",async()=>{const all=[];for(let i=0;i<3;i++){const r=fallbackRoutes(i*300000);assert.ok(r.length<=5);assert.equal(new Set(r.map(x=>x.group)).size,r.length);all.push(...r.map(x=>x.accountId));}assert.equal(new Set(all).size,13);assert.equal((await runSocialReadCron({})).status,"disabled");});

test("429 and same-group queue wait for full Retry-After without using attempts",async()=>{const f=fixture();f.enqueue("a");f.enqueue("b");let t=now,calls=0;const fetcher=async()=>{calls++;return {ok:false,status:429,headers:new Headers({"Retry-After":"600"})};};await processPendingRead(f.env,{clock:()=>t,fetcher});await processPendingRead(f.env,{clock:()=>t,fetcher});t+=599999;assert.equal((await processPendingRead(f.env,{clock:()=>t,fetcher})).status,"empty");assert.equal(calls,1);for(const x of f.db.prepare("SELECT attempts,available_at FROM social_inbox_pending").all()){assert.equal(x.attempts,0);assert.equal(x.available_at,now+600000);}});

test("bounded fallback drains other credential groups behind a large blocked backlog",async()=>{
 const f=fixture(),other=ROUTES.find(r=>r.group==="tg-primary"&&r.platform==="instagram");
 f.env.SOCIAL_INBOX_V2_READ_ACCOUNT_IDS+=","+other.accountId;f.env.ZERNIO_TG_API_KEY="fake-tg";
 f.db.prepare("INSERT INTO social_inbox_read_guard VALUES(?,?,?)").run(route.group,"held",now+600000);
 for(let i=0;i<20;i++)f.db.prepare("INSERT INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at) VALUES(?,?,?,?,?,?)").run(i.toString(16).padStart(64,"0"),route.accountId,"comment.received",now,now,now);
 f.db.prepare("INSERT INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at) VALUES(?,?,?,?,?,?)").run("f".repeat(64),other.accountId,"comment.received",now,now+1,now);
 let calls=0;
 const fetcher=async u=>{calls++;assert.equal(u.searchParams.get("accountId"),other.accountId);return response(page([],{meta}));};
 assert.equal((await drainPendingReads(f.env,{clock:()=>now,fetcher})).processed,1);
 assert.equal(calls,1);assert.equal(f.db.prepare("SELECT COUNT(*) n FROM social_inbox_pending WHERE status='done'").get().n,1);
 assert.equal(f.db.prepare("SELECT SUM(attempts) n FROM social_inbox_pending WHERE account_id=?").get(route.accountId).n,0);
});
test("fallback drain has fixed work cap and honors start-time deadline",async()=>{
 const f=fixture();f.env.SOCIAL_INBOX_V2_READ_ACCOUNT_IDS="";
 for(let i=0;i<20;i++)f.db.prepare("INSERT INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at) VALUES(?,?,?,?,?,?)").run(i.toString(16).padStart(64,"0"),route.accountId,"comment.received",now,now,now);
 assert.equal((await drainPendingReads(f.env,{clock:()=>now})).processed,12);
 assert.equal((await drainPendingReads(f.env,{clock:()=>now+15000,start:now})).processed,0);
 assert.equal(f.db.prepare("SELECT COUNT(*) n FROM social_inbox_pending WHERE status='pending'").get().n,8);
});

test("successful reads drain same credential group without an artificial minute cooldown",async()=>{const f=fixture();f.enqueue("a");f.enqueue("b");const calls=[];assert.equal((await drainPendingReads(f.env,{clock:()=>now,fetcher:fetchComments(calls)})).processed,2);assert.equal(calls.length,4);assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending WHERE status='done'").get().n,2);assert.equal(f.db.prepare("SELECT until_at FROM social_inbox_read_guard WHERE credential_group=?").get(route.group).until_at,now);});

test("recovery gets all first turns, advances up to two extra cursors, and drains discoveries immediately",async()=>{
 const routes=fallbackRoutes(0),calls=[],drains=[];let t=now;
 await runFallbackRound({routes,scheduledTime:0,start:now,clock:()=>t,recovery:true,read:async(r,channel)=>{calls.push(r.accountId);t+=10;return {status:"scan-progress",candidate:1};},drain:async()=>{drains.push(calls.length);}});
 assert.deepEqual(calls.slice(0,routes.length),routes.map(r=>r.accountId));
 assert.equal(calls.length,routes.length+2);
 assert.deepEqual(drains,[routes.length,routes.length+2]);
});
test("recovery extra passes rotate and stop on terminal or provider cooldown; preserve time budget",async()=>{
 const routes=fallbackRoutes(0),calls=[];
 await runFallbackRound({routes,scheduledTime:900000,start:now,clock:()=>now,recovery:true,read:async(r)=>{calls.push(r.accountId);return {status:r===routes[0]?"rate-limited":r===routes[1]?"scan-cycle-end":"scan-progress",candidate:0};},drain:async()=>{throw Error("no discoveries");}});
 assert.deepEqual(calls.slice(0,routes.length),routes.map(r=>r.accountId));
 assert.ok(calls.slice(routes.length).every(id=>![routes[0].accountId,routes[1].accountId].includes(id)));
 assert.equal(calls.length,routes.length+Math.min(2,routes.length-2));
 if(routes.length>3)assert.equal(calls[routes.length],routes[3].accountId);
 let time=now,n=0;
 await runFallbackRound({routes,scheduledTime:0,start:now,clock:()=>time,recovery:true,read:async()=>{n++;time+=21000;return {status:"scan-progress",candidate:1};},drain:async()=>{throw Error("out of time");}});
 assert.equal(n,1);
});
test("diagnostic mode retains single pass without extra reads or draining",async()=>{
 const routes=fallbackRoutes(0);let n=0;
 await runFallbackRound({routes,scheduledTime:0,start:now,clock:()=>now,recovery:false,read:async()=>{n++;return {status:"scan-progress",candidate:1};},drain:async()=>{throw Error("diagnostic must not drain");}});
 assert.equal(n,routes.length);
});

test("scheduled recovery reads independent credentials concurrently then prioritizes recent comments",async()=>{
 const routes=fallbackRoutes(0),calls=[],heads=[];let active=0,peak=0,drained=0;
 await runFallbackRound({routes,scheduledTime:0,start:now,clock:()=>now,recovery:true,read:async(r)=>{
  calls.push(r.accountId);active++;peak=Math.max(peak,active);await Promise.resolve();active--;
  return {status:r===routes[0]?"rate-limited":"scan-progress",candidate:0};
 },headRead:async r=>{heads.push(r.accountId);return {status:"scan-head",candidate:1};},drain:async()=>{drained++;}});
 assert.equal(peak,routes.length);assert.equal(calls.length,routes.length);assert.equal(heads.length,routes.length-1);
 assert.ok(!heads.includes(routes[0].accountId));assert.equal(drained,1);
});

test("missing comments retain existing five-attempt limit with bounded spaced retries",async()=>{
 const f=fixture();f.enqueue("a");const eventKey="a".repeat(64);
 const {createPendingStore}=await import("../src/social-inbox-pending.js");
 const store=createPendingStore(f.env.DB);let tick=now;
 for(let i=1;i<=5;i++){
  const item=await store.claim(tick);assert.equal(item.attempts,i);
  const retryAt=missingCommentRetryAt(tick,item.attempts);
  assert.equal(retryAt-tick,Math.min(15,i*5)*60000);
  await store.finish({eventKey,token:item.lease_token,now:tick,outcome:"retry-read",retryAt});
  assert.equal(await store.claim(tick+60000),null);
  tick=retryAt;
 }
 assert.equal(f.db.prepare("SELECT status FROM social_inbox_pending").get().status,"review");
 assert.equal(await store.claim(tick),null);
});
