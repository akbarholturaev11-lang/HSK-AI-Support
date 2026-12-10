import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {executeExactCandidate} from "../src/social-inbox-execution.js";
import {readExact} from "../src/social-inbox-exact-read.js";
import {ROUTES} from "../src/social-inbox-routes.js";
import {socialThreadKey,createHumanControl} from "../src/social-inbox-human.js";
import {planSupportDraft} from "../src/social-inbox-intent.js";
const route=ROUTES.find(r=>r.platform==="instagram"&&r.group==="ru-primary"),now=Date.parse("2026-12-10T12:00:00Z"),at=new Date(now-1000).toISOString(),secret="test-only-secret-not-production-12345";
const locator={kind:"comment",subjectId:"post",eventId:"comment"},cid="conv",recipientId="person",key="fake",event={accountId:route.accountId,platform:"instagram",language:"ru",channel:"comment",subjectId:"post",eventId:"comment",providerCommentId:route.accountId+":post:comment"};
const gates={enabled:true,accountVerified:true,nativeOverlapCleared:true,freshCandidate:true,writePermissionVerified:true,afterCutover:true,otherSendersCoordinated:true,publicBudgetVerified:true};
const page=(data,extra={})=>({data,pagination:{hasMore:false,nextCursor:null},...extra});
const reply=(d,status=200)=>({ok:true,status,json:async()=>d});
function fixture(text="HSK"){
  const db=new DatabaseSync(":memory:");for(const p of ["003_social_inbox.sql","008_social_inbox_human.sql","010_social_inbox_account_control.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));db.exec("UPDATE social_inbox_control SET paused=0");db.prepare("INSERT INTO social_inbox_account_control VALUES(?,0,?)").run(route.accountId,now);
  const DB={prepare(q){return {bind(...a){return {async run(){return {success:true,meta:{changes:Number(db.prepare(q).run(...a).changes)}}},async first(){return db.prepare(q).get(...a)}}}}}};
  const env={DB,SOCIAL_INBOX_EXECUTION_ENABLED:"true",SOCIAL_INBOX_EXACT_READ_ENABLED:"true",SOCIAL_INBOX_HUMAN_CONTROL_ENABLED:"true",SOCIAL_INBOX_EVENT_HMAC_SECRET:secret};
  const writes=[],outgoing=[];
  const parent={id:event.providerCommentId,platformCommentId:"comment",platform:"instagram",message:text,createdTime:at,from:{id:recipientId,isOwner:false},isHidden:false,canReply:true,replyCount:0,replies:[]};
  const fetcher=async(u,o)=>{
    const url=new URL(u);
    if(o.method==="POST"){
      const body=JSON.parse(o.body);writes.push({url:url.pathname,body});
      if(url.pathname.endsWith("/private-replies")){outgoing.push({id:"dm",accountId:route.accountId,platform:"instagram",conversationId:cid,direction:"outgoing",message:body.text,createdAt:new Date(now).toISOString(),deliveryStatus:"sent"});return reply({messageId:"dm",platform:"instagram"},201);}
      return reply({id:route.accountId+":post:r",platformCommentId:"r",platform:"instagram",isReply:true},201);
    }
    if(url.pathname.endsWith("/messages"))return reply(page(outgoing,{sortApplied:"sent-desc"}));
    if(url.pathname.endsWith("/conversations"))return reply(page([{id:cid,accountId:route.accountId,platform:"instagram",participantId:recipientId,status:"active"}],{meta:{accountsQueried:1,accountsFailed:0,failedAccounts:[]}}));
    if(url.pathname.endsWith("/"+cid))return reply({id:cid,accountId:route.accountId,platform:"instagram",participantId:recipientId,status:"active"});
    if(url.searchParams.has("parentCommentId"))return reply(page([{id:route.accountId+":post:r",platform:"instagram",platformCommentId:"r",parentId:"comment",from:{isOwner:true},isHidden:false,message:writes.at(-1).body.text,createdTime:new Date(now).toISOString()}],{meta:{platform:"instagram",postId:"post"},parentComment:{id:event.providerCommentId}}));
    return reply(page([parent],{meta:{platform:"instagram",postId:"post"}}));
  };
  const policy=async c=>({event:c.event,recipientId:c.recipientId,checkedAt:now,optedOut:false,gates,usage:{verified:true,complete:true,month:"2026-12",sent:0,checkedAt:new Date(now).toISOString()},link:"https://hskai.app/download",eligiblePrivateReply:true,conversationVerified:true,conversationId:cid});
  const initial=()=>readExact({route,locator,key,now,fetcher,observeHuman:true});
  return {db,env,parent,writes,initial,args:{route,locator,key,readPolicy:policy,leaseActive:async()=>true,fetcher,clock:()=>now}};
}
test("exact GET to template to D1 to actual V2 receipt adapter and public ACK; replay cannot send again",async()=>{const f=fixture();const initial=await f.initial();assert.equal(initial.status,"exact-candidate");const r=await executeExactCandidate(f.env,{...f.args,initial});assert.equal(r.privateStatus,"verified-sent");assert.equal(r.publicStatus,"verified-sent");assert.equal(f.writes.length,2);assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_events").get().n,2);await executeExactCandidate(f.env,{...f.args,initial});assert.equal(f.writes.length,2);});
test("missing policy or lease, disabled runtime and stale/opted-out proof never write",async()=>{const f=fixture(),initial=await f.initial();for(const patch of [{readPolicy:undefined},{leaseActive:async()=>false},{readPolicy:async c=>({...await f.args.readPolicy(c),checkedAt:now-31000})},{readPolicy:async c=>({...await f.args.readPolicy(c),optedOut:true})}])assert.equal((await executeExactCandidate(f.env,{...f.args,initial,...patch})).status,"blocked");assert.equal((await executeExactCandidate({...f.env,SOCIAL_INBOX_EXECUTION_ENABLED:"false"},{...f.args,initial})).status,"blocked");assert.equal(f.writes.length,0);});
test("source changes or owner pause block stale draft",async()=>{const f=fixture(),initial=await f.initial();f.parent.message="Changed";await executeExactCandidate(f.env,{...f.args,initial});assert.equal(f.writes.length,0);f.parent.message="HSK";const thread=await socialThreadKey(event,secret);await createHumanControl(f.env.DB).observeHuman(thread,now);await executeExactCandidate(f.env,{...f.args,initial});assert.equal(f.writes.length,0);});
test("invalid private receipt policy prevents false public ACK",async()=>{const f=fixture(),initial=await f.initial();const r=await executeExactCandidate(f.env,{...f.args,initial,readPolicy:async(c,o)=>({...await f.args.readPolicy(c),optedOut:o.stage==="receipt"})});assert.equal(r.privateStatus,"uncertain");assert.equal(f.writes.length,1);});
test("selected price objection keeps operator intent independent from reply",async()=>{const f=fixture("Почему так дорого?"),initial=await f.initial();const r=await executeExactCandidate(f.env,{...f.args,initial});assert.equal(r.status,"verified-sent");assert.equal(r.operatorNotification.category,"price-objection");assert.equal(f.writes.length,2);assert.ok(!JSON.stringify(r).includes("recipient"));});
test("AI drafts route to private for product questions and DM only when eligible; educational replies public",()=>{const draft={status:"ai-draft",language:"ru",answer:"В приложении есть уроки."},base={draft,platform:"instagram",channel:"comment",text:"Какие уроки в приложении?",eligiblePrivateReply:true};assert.equal(planSupportDraft(base).action,"private-then-public-draft");assert.equal(planSupportDraft({...base,eligiblePrivateReply:false}).action,"public-draft");assert.equal(planSupportDraft({...base,channel:"dm"}).action,"review");assert.equal(planSupportDraft({...base,channel:"dm",eligibleConversation:true}).message,draft.answer);assert.equal(planSupportDraft({...base,text:"Как произносится слово?"}).message,draft.answer);});

test("account paused or absent blocks composed execution even with valid policy",async()=>{const f=fixture(),initial=await f.initial();f.db.exec("UPDATE social_inbox_account_control SET paused=1");assert.equal((await executeExactCandidate(f.env,{...f.args,initial})).reason,"account-paused");f.db.exec("DELETE FROM social_inbox_account_control");assert.equal((await executeExactCandidate(f.env,{...f.args,initial})).reason,"account-paused");assert.equal(f.writes.length,0);});
test("account pause after draft blocks atomic reservation",async()=>{const f=fixture(),initial=await f.initial();const r=await executeExactCandidate(f.env,{...f.args,initial,readPolicy:async(c,o)=>{if(o.action)f.db.exec("UPDATE social_inbox_account_control SET paused=1");return f.args.readPolicy(c,o);}});assert.equal(r.status,"blocked");assert.equal(f.writes.length,0);});

test("private receipt resolves exact native recipient without a pre-supplied conversation",async()=>{const f=fixture(),initial=await f.initial();const r=await executeExactCandidate(f.env,{...f.args,initial,readPolicy:async(c,o)=>({...await f.args.readPolicy(c,o),conversationVerified:false,conversationId:undefined})});assert.equal(r.privateStatus,"verified-sent");assert.equal(r.publicStatus,"verified-sent");assert.equal(f.writes.length,2);});
