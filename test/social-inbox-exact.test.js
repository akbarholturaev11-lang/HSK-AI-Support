import test from "node:test";
import assert from "node:assert/strict";
import {locatorFromWebhook,sealLocator,openLocator} from "../src/social-inbox-locator.js";
import {readExact} from "../src/social-inbox-exact-read.js";
const now=Date.parse("2026-12-10T12:00:00Z"),at=new Date(now-1000).toISOString(),route={accountId:"account",platform:"instagram",language:"ru"};
const key="a".repeat(64),row={event_key:"b".repeat(64),account_id:"account",event_type:"comment.received",occurred_at:now};
const loc={kind:"comment",subjectId:"post/a",eventId:"comment"};
test("signed payload locator contains technical IDs only; ciphertext bound to row",async()=>{const x=locatorFromWebhook({event:"comment.received",comment:{id:"comment",platformPostId:"post/a",platform:"instagram",text:"private",author:{id:"user"}}},route);assert.deepEqual(x,loc);const c=await sealLocator(x,row,key);assert.ok(!c.includes("comment"));assert.deepEqual(await openLocator(c,row,key),loc);await assert.rejects(openLocator(c,{...row,account_id:"foreign"},key));await assert.rejects(openLocator(c,row,"c".repeat(64)));});
test("own and ad skip; legitimate nested comment enters exact read",()=>{for(const c of [{author:{isOwnAccount:true}},{ad:{}}])assert.equal(locatorFromWebhook({event:"comment.received",comment:c},route).kind,"skip");assert.deepEqual(locatorFromWebhook({event:"comment.received",comment:{id:"comment",platformPostId:"post/a",platform:"instagram",isReply:true}},route),{...loc,nestedHint:true});assert.equal(locatorFromWebhook({event:"message.received",message:{platform:"instagram",direction:"outgoing",conversationId:"c",platformMessageId:"m"},conversation:{id:"c"}},route),null);});
const page=(data,meta={})=>({data,pagination:{hasMore:false,nextCursor:null},...meta});
const reply=x=>({ok:true,status:200,json:async()=>x});
const comment={id:"account:post%2Fa:comment",platformCommentId:"comment",platform:"instagram",createdTime:at,from:{id:"author",isOwner:false},canReply:true,isHidden:false,replyCount:0,replies:[],message:"HSK"};
const read=(c,extra={})=>readExact({route,locator:loc,key:"fake",now,fetcher:async(u,o)=>{assert.equal(o.method,"GET");assert.equal(u.searchParams.get("postId"),"post/a");return reply(page(c,{meta:{platform:"instagram",postId:"post/a"},...extra}));}});
test("exact comment from authenticated listing, unrelated comment not substituted",async()=>{const r=await read([comment]);assert.equal(r.status,"exact-candidate");assert.equal(r.intent,"download");assert.equal(r.context.event.providerCommentId,comment.id);assert.equal((await read([{...comment,id:"account:post%2Fa:other",platformCommentId:"other"}])).status,"not-found");});
test("owner reply, ambiguous authorship, incomplete page and cross-account never candidates",async()=>{for(const c of [{...comment,from:{id:"a",isOwner:true}},{...comment,from:{id:"a"}},{...comment,replyCount:1,replies:[{from:{isOwner:true}}]},{...comment,id:"other:post%2Fa:comment"}])assert.equal((await read([c])).candidate,0);assert.equal((await read([comment],{pagination:{hasMore:true,nextCursor:"same"}})).candidate,0);});
const dm={kind:"dm",subjectId:"conv",eventId:"msg"},conv={id:"conv",accountId:"account",platform:"instagram",status:"active",participantId:"author"},m={id:"msg",conversationId:"conv",accountId:"account",platform:"instagram",direction:"incoming",createdAt:at,senderId:"author",message:"HSK"};
const dmRead=(rows,c=conv)=>readExact({route,locator:dm,key:"fake",now,fetcher:async u=>reply(u.pathname.endsWith("/messages")?page(rows,{sortApplied:"sent-desc"}):c)});
test("DM exact current inbound; later manual reply or later inbound suppresses old event",async()=>{assert.equal((await dmRead([m])).status,"exact-candidate");assert.equal((await dmRead([m,{...m,id:"next",direction:"outgoing",createdAt:new Date(now).toISOString()}])).status,"answered");assert.equal((await dmRead([m,{...m,id:"next",createdAt:new Date(now).toISOString()}])).status,"superseded");assert.equal((await dmRead([m],{...conv,participantId:"other"})).candidate,0);});
test("outgoing webhook never sends or reads history; rate limit bounded",async()=>{const r=await readExact({route,locator:{...dm,kind:"outgoing"},key:"fake",now,fetcher:async()=>{throw Error("unexpected");}});assert.equal(r.status,"outgoing-observed");assert.equal(r.requests,0);assert.equal((await readExact({route,locator:loc,key:"fake",now,fetcher:async()=>({ok:false,status:429,headers:new Headers({"Retry-After":"600"})})})).retryMs,600000);});

test("debounce waits for quiet interval and merges ordered same-recipient inbound burst",async()=>{const older={...m,id:"older",createdAt:new Date(now-6000).toISOString(),message:"Здравствуйте"},args={route,locator:dm,key:"fake",debounce:true,fetcher:async u=>reply(u.pathname.endsWith("/messages")?page([m,older],{sortApplied:"sent-desc"}):conv)};assert.equal((await readExact({...args,now})).status,"debounce-wait");const r=await readExact({...args,now:now+3000});assert.equal(r.status,"exact-candidate");assert.equal(r.context.text,"Здравствуйте\nHSK");assert.deepEqual(r.context.history,[]);});
test("burst never crosses an outbound boundary and rejects unsafe partial or foreign sender",async()=>{const older={...m,id:"older",createdAt:new Date(now-6000).toISOString(),message:"Earlier"},args={route,locator:dm,key:"fake",debounce:true,now:now+3000};const read=rows=>readExact({...args,fetcher:async u=>reply(u.pathname.endsWith("/messages")?page(rows,{sortApplied:"sent-desc"}):conv)});assert.equal((await read([m,{...older,direction:"outgoing"}])).context.text,"HSK");for(const x of [{...older,senderId:"other"},{...older,attachments:[{}]},{...older,message:"x".repeat(601)}])assert.equal((await read([m,x])).candidate,0);});

test("large comment list uses exact scoped parent and full child proof within four GETs",async()=>{let calls=0;const r=await readExact({route,locator:loc,key:"fake",now,fetcher:async u=>{calls++;assert.equal(u.searchParams.get("limit"),"100");if(u.searchParams.has("parentCommentId")){assert.equal(u.searchParams.get("parentCommentId"),"comment");return reply(page([],{meta:{platform:"instagram",postId:"post/a"},parentComment:comment}));}return reply(page([],{meta:{platform:"instagram",postId:"post/a"},pagination:{hasMore:true,nextCursor:"c"+calls}}));}});assert.equal(r.status,"exact-candidate");assert.equal(calls,4);});
test("large post fallback refuses foreign parent, incomplete replies or unverified child ownership",async()=>{for(const patch of [{parentComment:{...comment,id:"other:post%2Fa:comment"}},{parentComment:{...comment,replyCount:1}},{pagination:{hasMore:true,nextCursor:"next"}}]){let n=0;const r=await readExact({route,locator:loc,key:"fake",now,fetcher:async u=>reply(u.searchParams.has("parentCommentId")?page([],{meta:{platform:"instagram",postId:"post/a"},parentComment:comment,...patch}):page([],{meta:{platform:"instagram",postId:"post/a"},pagination:{hasMore:true,nextCursor:"c"+(++n)}}))});assert.equal(r.candidate,0);}});
test("long DM newest prefix can prove full human safety window without reading older history",async()=>{const old={...m,id:"old",createdAt:new Date(now-73*3600000).toISOString()};let calls=0;const r=await readExact({route,locator:dm,key:"fake",now,observeHuman:true,fetcher:async u=>{calls++;return reply(u.pathname.endsWith("/messages")?page([m,old],{sortApplied:"sent-desc",pagination:{hasMore:true,nextCursor:"older"}}):conv);}});assert.equal(r.status,"exact-candidate");assert.equal(calls,2);});
test("long DM partial window, out-of-order pages and missing latest proof stay blocked",async()=>{for(const rows of [[m],[{...m,id:"old",createdAt:new Date(now-73*3600000).toISOString()},m]]){let n=0;const r=await readExact({route,locator:dm,key:"fake",now,observeHuman:true,fetcher:async u=>reply(u.pathname.endsWith("/messages")?page(rows,{sortApplied:"sent-desc",pagination:{hasMore:true,nextCursor:"p"+(++n)}}):conv)});assert.equal(r.candidate,0);}});

test("nested follow-up on an already answered root is its own exact candidate, with scoped history",async()=>{
 const root={...comment,createdTime:new Date(now-30000).toISOString(),replyCount:2};
 const own={...comment,id:"account:post%2Fa:owner",platformCommentId:"owner",parentId:root.id,from:{id:"page",isOwner:true},createdTime:new Date(now-20000).toISOString(),message:"Ссылка в профиле.",replyCount:1};
 const next={...comment,id:"account:post%2Fa:next",platformCommentId:"next",parentId:own.id,message:"А приложение бесплатное?"};
 own.replies=[next];root.replyCount=1;root.replies=[own];
 const readNext=async(row,extra={})=>readExact({route,locator:{...loc,eventId:"next"},key:"fake",now,fetcher:async()=>reply(page([row],{meta:{platform:"instagram",postId:"post/a"},...extra}))});
 const r=await readNext(root);
 assert.equal(r.status,"exact-candidate");assert.equal(r.context.event.eventId,"next");assert.equal(r.context.text,next.message);
 assert.deepEqual(r.context.history,[{role:"user",content:"HSK"},{role:"assistant",content:"Ссылка в профиле."}]);
 for(const bad of [{...next,from:{id:"page",isOwner:true}},{...next,id:"foreign:post%2Fa:next"},{...next,parentId:"foreign"},{...next,replyCount:1,replies:[{from:{isOwner:true}}]}]){
  assert.equal((await readNext({...root,replies:[{...own,replies:[bad]}]})).candidate,0);
 }
});
test("exact nested target without parent evidence is not addressed; explicit own mention can qualify",async()=>{
 const nested={...comment,id:"account:post%2Fa:next",platformCommentId:"next",parentId:comment.id,message:"А приложение бесплатное?"};
 let calls=0;
 const r=await readExact({route,locator:{...loc,eventId:"next"},key:"fake",now,fetcher:async u=>{calls++;return reply(u.searchParams.has("parentCommentId")?page([],{meta:{platform:"instagram",postId:"post/a"},parentComment:nested}):page([comment],{meta:{platform:"instagram",postId:"post/a"}}));}});
 assert.equal(r.status,"skipped");assert.equal(r.candidate,0);assert.equal(calls,2);
});

test("foreign conversations and foreign mentions are skipped; verified account mention and top-level HSK remain eligible",async()=>{
 const real={...route,accountId:"6a411e989d9472faae10a430"};
 const root={...comment,id:real.accountId+":post%2Fa:root",platformCommentId:"root",replyCount:1};
 const follow={...comment,id:real.accountId+":post%2Fa:comment",parentId:root.id};
 const check=async text=>readExact({route:real,locator:loc,key:"fake",now,fetcher:async()=>reply(page([{...root,replies:[{...follow,message:text}]}],{meta:{platform:"instagram",postId:"post/a"}}))});
 assert.equal((await check("Спасибо!")).status,"skipped");
 assert.equal((await check("А приложение бесплатное?")).status,"skipped");
 assert.equal((await check("@other Спасибо!")).status,"skipped");
 assert.equal((await check("@hskai.app2 Спасибо!")).status,"skipped");
 const tagged=await check("@hskai.app А приложение бесплатное?");assert.equal(tagged.status,"exact-candidate");assert.equal(tagged.context.text,"А приложение бесплатное?");
 assert.equal((await check("@hskai.app @other Спасибо!")).status,"skipped");
 assert.equal((await read([{...comment,message:"@other привет"}])).status,"skipped");
 assert.equal((await read([comment])).status,"exact-candidate");
});

test("signed reply hint cannot be treated as top-level when provider omits parent",async()=>{
 const result=await readExact({route,locator:{...loc,nestedHint:true},key:"fake",now,fetcher:async()=>reply(page([comment],{meta:{platform:"instagram",postId:"post/a"}}))});
 assert.equal(result.status,"skipped");assert.equal(result.candidate,0);
});

test("missing comment is distinguished from invalid exact-lookup scope or incomplete coverage",async()=>{
 const args={route,locator:loc,key:"fake",now};
 for(const [meta,pagination,expected,reason] of [
   [{platform:"instagram",postId:"post/a"},{hasMore:false,nextCursor:null},"not-found","comment-not-visible"],
   [{platform:"instagram",postId:"other"},{hasMore:false,nextCursor:null},"schema","comment-scope-unverified"],
   [{platform:"instagram",postId:"post/a",accountId:"foreign"},{hasMore:false,nextCursor:null},"schema","comment-scope-unverified"],
   [{platform:"instagram",postId:"post/a"},{hasMore:true,nextCursor:"next"},"partial","comment-coverage-incomplete"]
 ]){
  const result=await readExact({...args,fetcher:async u=>reply(u.searchParams.has("parentCommentId")?page([],{meta,pagination}):page([],{meta:{platform:"instagram",postId:"post/a"}}))});
  assert.equal(result.status,expected);assert.equal(result.diagnosticReason,reason);assert.equal(result.candidate,0);
 }
});
test("attachment-only DM records reason without inventing a text candidate",async()=>{
 const r=await dmRead([{...m,message:"",attachments:[{}]}]);
 assert.equal(r.candidate,0);assert.equal(r.diagnosticReason,"dm-attachment-present");
});
