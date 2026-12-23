import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {scanRecoveryPage} from "../src/social-inbox-recovery-scan.js";
import {recipientPolicyKey} from "../src/social-inbox-policy.js";
import {ROUTES} from "../src/social-inbox-routes.js";
const route=ROUTES.find(r=>r.group==="ru-primary"&&r.platform==="instagram"),now=Date.parse("2026-12-10T12:00:00Z"),at=new Date(now-1000).toISOString(),token="lease";
const scope={accountId:route.accountId,platform:route.platform},meta={accountsQueried:1,accountsFailed:0,failedAccounts:[]};
const page=(data,meta,nextCursor=null)=>({data,meta,pagination:{hasMore:nextCursor!==null,nextCursor}});
const response=d=>({ok:true,status:200,json:async()=>d});
const comment=p=>({id:route.accountId+":"+p+":c",platformCommentId:"c",platform:route.platform,createdTime:at,from:{id:"private-person",isOwner:false},isHidden:false,canReply:true,replyCount:0,replies:[],message:"private text"});
function fixture(){
 const db=new DatabaseSync(":memory:");for(const p of ["003_social_inbox.sql","004_social_inbox_ingress.sql","005_social_inbox_read_health.sql","006_social_inbox_locator.sql","010_social_inbox_account_control.sql","012_social_inbox_recovery.sql","013_social_inbox_recovery_cursor.sql","014_social_inbox_policy.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));
 db.exec("UPDATE social_inbox_control SET paused=0");db.prepare("INSERT INTO social_inbox_account_control VALUES(?,0,?,?)").run(route.accountId,now,now-60000);db.prepare("INSERT INTO social_inbox_read_guard VALUES(?,?,?)").run(route.group,token,now+60000);
 const DB={prepare(q){return{bind(...a){return{async run(){return{success:true,meta:{changes:Number(db.prepare(q).run(...a).changes)}}},async first(){return db.prepare(q).get(...a)}}}}}};
 const env={DB,SOCIAL_INBOX_RECOVERY_ENABLED:"true",SOCIAL_INBOX_EXACT_READ_ENABLED:"true",SOCIAL_INBOX_EXECUTION_ENABLED:"true",SOCIAL_INBOX_EVENT_HMAC_SECRET:"test-only-32-byte-secret-minimum-value",SOCIAL_INBOX_LOCATOR_KEY:"a".repeat(64)};
 const run=(fetcher,extra={})=>scanRecoveryPage(env,{route,key:"fake",channel:"comments",now,fetcher,leaseToken:token,leaseActive:async()=>true,...extra});
 return {db,env,run};
}
test("checkpoint resumes child cursor then rotates parent and restarts at end; encrypted state only",async()=>{
 const f=fixture(),calls=[];let childCount=0;
 const fetcher=async(u,o)=>{assert.equal(o.method,"GET");calls.push(u.href);if(u.pathname.endsWith("/posts")){const p=u.searchParams.has("cursor")?"p2":"p1";return response(page([{id:p,...scope}],meta,p==="p1"?"parent-next":null));}const p=u.searchParams.get("postId");if(p==="p1"){childCount++;if(childCount===1)return response(page([comment(p)],{platform:"instagram",postId:p},"child-next"));assert.equal(u.searchParams.get("cursor"),"child-next");return response(page([{...comment(p),id:route.accountId+":"+p+":d",platformCommentId:"d"}],{platform:"instagram",postId:p}));}return response(page([comment(p)],{platform:"instagram",postId:p}));};
 assert.equal((await f.run(fetcher)).status,"scan-progress");assert.equal((await f.run(fetcher)).status,"scan-progress");assert.equal((await f.run(fetcher)).status,"scan-cycle-end");assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,3);
 const state=JSON.stringify(f.db.prepare("SELECT * FROM social_inbox_recovery_cursor").all());for(const x of ["parent-next","child-next","private-person","private text"])assert.ok(!state.includes(x));assert.equal(calls.length,6);
});
test("429 and invalid scope never advance checkpoint",async()=>{const f=fixture();assert.equal((await f.run(async()=>({ok:false,status:429,headers:new Headers({"Retry-After":"600"})}))).retryMs,600000);assert.equal((await f.run(async()=>response(page([{id:"p",...scope,accountId:"foreign"}],meta)))).status,"schema");assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_recovery_cursor").get().n,0);});
test("pause, missing cutover and invalid lease block scanning",async()=>{for(const sql of ["UPDATE social_inbox_control SET paused=1","UPDATE social_inbox_account_control SET paused=1","UPDATE social_inbox_account_control SET recovery_after_at=NULL"]){const f=fixture();f.db.exec(sql);assert.equal((await f.run(async()=>{throw Error("unexpected")})).status,"disabled");}const f=fixture();assert.equal((await f.run(async()=>{throw Error("unexpected")},{leaseActive:async()=>false})).status,"retry");});
test("queue failure keeps page checkpoint and old history is excluded",async()=>{const f=fixture(),fetcher=async u=>response(u.pathname.endsWith("/posts")?page([{id:"p",...scope}],meta):page([comment("p")],{platform:"instagram",postId:"p"}));f.db.exec("CREATE TRIGGER reject_queue BEFORE INSERT ON social_inbox_pending BEGIN SELECT RAISE(ABORT,'test'); END;");assert.equal((await f.run(fetcher)).status,"retry");assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_recovery_cursor").get().n,0);f.db.exec("DROP TRIGGER reject_queue; UPDATE social_inbox_account_control SET recovery_after_at="+now);assert.equal((await f.run(fetcher)).status,"scan-cycle-end");assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,0);});
test("DM latest scoped participant queues; incomplete history remains unknown",async()=>{const f=fixture(),c={id:"conv",...scope,status:"active",participantId:"person",updatedTime:at},m={id:"m",...scope,conversationId:c.id,senderId:"person",direction:"incoming",createdAt:at,message:"hi"};const get=more=>async u=>response(u.pathname.endsWith("/conversations")?page([c],meta):{...page([m],{},more?"next":null),sortApplied:"sent-desc"});assert.equal((await f.run(get(true),{channel:"dm"})).unknown,1);assert.equal((await f.run(get(false),{channel:"dm"})).candidate,1);});

test("ordered partial DM prefix nominates latest only; later exact read remains mandatory",async()=>{const f=fixture(),c={id:"conv",...scope,status:"active",participantId:"person",updatedTime:at},m={id:"m",...scope,conversationId:c.id,senderId:"person",direction:"incoming",createdAt:at,message:"hi"},old={...m,id:"old",createdAt:new Date(now-2000).toISOString()};const get=rows=>async u=>response(u.pathname.endsWith("/conversations")?page([c],meta):{...page(rows,{},"next"),sortApplied:"sent-desc"});assert.equal((await f.run(get([old,m]),{channel:"dm"})).candidate,0);assert.equal((await f.run(get([m,old]),{channel:"dm"})).candidate,1);});

test("recovery persists exact STOP even after owner reply or closed comment eligibility",async()=>{
 const f=fixture(),p="p",stop={...comment(p),message:"Пожалуйста, больше не пишите мне",canReply:false,replyCount:1,replies:[{from:{isOwner:true}}]};
 const fetcher=async u=>response(u.pathname.endsWith("/posts")?page([{id:p,...scope}],meta):page([stop],{platform:route.platform,postId:p}));
 assert.equal((await f.run(fetcher)).status,"scan-cycle-end");
 const k=await recipientPolicyKey({accountId:route.accountId},"private-person",f.env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
 assert.equal(f.db.prepare("SELECT recipient_key FROM social_inbox_optout").get().recipient_key,k);
 assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,0);
});
test("recovery preserves STOP in scoped DM history despite newer outgoing and >24h age",async()=>{
 const f=fixture(),older=new Date(now-25*3600000).toISOString(),c={id:"conv",...scope,status:"active",participantId:"person",updatedTime:older};
 const stop={id:"stop",...scope,conversationId:c.id,senderId:"person",direction:"incoming",createdAt:older,message:"STOP"},out={...stop,id:"out",direction:"outgoing",createdAt:at,message:"already sent"};
 const fetcher=async u=>response(u.pathname.endsWith("/conversations")?page([c],meta):{...page([out,stop],{}),sortApplied:"sent-desc"});
 assert.equal((await f.run(fetcher,{channel:"dm"})).status,"scan-cycle-end");
 assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_optout").get().n,1);
 assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,0);
});
test("failed STOP persistence keeps cursor unchanged; retry persists before advance",async()=>{
 const f=fixture(),p="p",fetcher=async u=>response(u.pathname.endsWith("/posts")?page([{id:p,...scope}],meta):page([{...comment(p),message:"STOP"}],{platform:route.platform,postId:p}));
 f.db.exec("CREATE TRIGGER reject_stop BEFORE INSERT ON social_inbox_optout BEGIN SELECT RAISE(ABORT,'test'); END;");
 assert.equal((await f.run(fetcher)).status,"retry");assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_recovery_cursor").get().n,0);
 f.db.exec("DROP TRIGGER reject_stop");assert.equal((await f.run(fetcher)).status,"scan-cycle-end");assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_optout").get().n,1);
});
test("rejected parent or child cursor resets only checkpoint, retains dedupe and restarts bounded read",async()=>{
 for(const mode of ["parent","child"]){
  const f=fixture(),p="p";let phase=0;
  const fetcher=async u=>{
   const parent=u.pathname.endsWith("/posts"),cursor=u.searchParams.get("cursor");
   if(phase===1&&cursor)return {ok:false,status:400};
   if(phase===2)assert.equal(cursor,null);
   return response(parent?page([{id:p,...scope}],meta,mode==="parent"?"parent-next":null):page([comment(p)],{platform:route.platform,postId:p},mode==="child"?"child-next":null));
  };
  assert.equal((await f.run(fetcher)).status,"scan-progress");phase=1;
  assert.equal((await f.run(fetcher)).status,"scan-cursor-reset");phase=2;
  assert.equal((await f.run(fetcher)).status,"scan-progress");
  assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,1);
 }
});

test("recovery discovers unanswered customer follow-up under already answered root without queueing owner",async()=>{
 const f=fixture(),p="p",root={...comment(p),replyCount:2};
 const owner={...comment(p),id:route.accountId+":"+p+":owner",platformCommentId:"owner",parentId:root.id,from:{id:"page",isOwner:true}};
 const follow={...comment(p),id:route.accountId+":"+p+":follow",platformCommentId:"follow",parentId:owner.id,message:"А приложение бесплатное?"};
 owner.replyCount=1;owner.replies=[follow];root.replyCount=1;
 const fetcher=async u=>response(u.pathname.endsWith("/posts")?page([{id:p,...scope}],meta):page([{...root,replies:[owner]}],{platform:route.platform,postId:p}));
 const first=await f.run(fetcher);assert.equal(first.candidate,1);assert.equal(first.answered,1);
 assert.equal((await f.run(fetcher)).candidate,0);assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,1);
});

test("recovery never queues unaddressed customer-to-customer conversation even if root has an owner reply",async()=>{
 const f=fixture(),p="p",root={...comment(p),replyCount:2};
 const owner={...comment(p),id:route.accountId+":"+p+":owner",platformCommentId:"owner",parentId:root.id,from:{id:"page",isOwner:true}};
 const other={...comment(p),id:route.accountId+":"+p+":other",platformCommentId:"other",parentId:root.id,message:"Спасибо!"};
 const fetcher=async u=>response(u.pathname.endsWith("/posts")?page([{id:p,...scope}],meta):page([{...root,replies:[owner,other]}],{platform:route.platform,postId:p}));
 const result=await f.run(fetcher);assert.equal(result.candidate,0);
 assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,0);
});

test("priority head scans three recent posts without moving older cursor",async()=>{
 const f=fixture(),calls=[];
 const fetcher=async u=>{
  calls.push(u.searchParams.get("postId")??"list");
  if(u.pathname.endsWith("/posts")){
   if(u.searchParams.get("limit")==="3")return response(page(["p1","p2","p3"].map(id=>({id,...scope})),meta,"more"));
   return response(page([{id:"old",...scope}],meta,"older"));
  }
  const p=u.searchParams.get("postId");
  return response(page([comment(p)],{platform:"instagram",postId:p}));
 };
 assert.equal((await f.run(fetcher)).status,"scan-progress");
 const before=f.db.prepare("SELECT state_cipher FROM social_inbox_recovery_cursor").get().state_cipher;
 calls.length=0;
 const result=await f.run(fetcher,{headOnly:true});
 assert.equal(result.status,"scan-head");assert.equal(result.candidate,3);assert.equal(result.requests,4);
 assert.deepEqual(calls,["list","p1","p2","p3"]);
 assert.equal(f.db.prepare("SELECT state_cipher FROM social_inbox_recovery_cursor").get().state_cipher,before);
 assert.equal((await f.run(fetcher,{headOnly:true})).candidate,0);
});
