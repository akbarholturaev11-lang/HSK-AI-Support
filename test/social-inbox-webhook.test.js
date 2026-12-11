import test from "node:test";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {handleSocialWebhook} from "../src/social-inbox-webhook.js";
import {createPendingStore} from "../src/social-inbox-pending.js";
import {ROUTES} from "../src/social-inbox-routes.js";
const now=Date.parse("2026-12-10T12:00:00Z"),group="ru-primary",secret="test-only-webhook-secret-32-bytes-or-more",account=ROUTES.find(x=>x.group===group&&x.platform==="instagram");
const body={id:"event-1",event:"comment.received",account:{id:account.accountId,platform:"instagram"},timestamp:new Date(now).toISOString(),comment:{text:"customer-private-text",author:{id:"private-customer-id"}},post:{id:"private-post"}};
function fixture(){
 const db=new DatabaseSync(":memory:");db.exec(readFileSync(new URL("../migrations/004_social_inbox_ingress.sql",import.meta.url),"utf8"));
 const DB={prepare(q){return{bind(...args){return{async run(){return{success:true,meta:{changes:Number(db.prepare(q).run(...args).changes)}}},async all(){return{success:true,results:db.prepare(q).all(...args)}}}}}}};
 const env={DB,SOCIAL_INBOX_INGRESS_ENABLED:"true",SOCIAL_INBOX_EVENT_HMAC_SECRET:"different-stable-test-secret-32-bytes",SOCIAL_INBOX_WEBHOOK_SECRET_RU_PRIMARY:secret};
 return {db,DB,env,count:()=>db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n};
}
function request(p=body,headers={},raw=JSON.stringify(p)){
 return new Request("https://example.test/social/webhook/ru-primary",{method:"POST",headers:{"X-Zernio-Signature":createHmac("sha256",secret).update(raw).digest("hex"),"X-Zernio-Event-Id":p.id,"X-Zernio-Event":p.event,...headers},body:raw});
}
const receive=(f,p=body,headers={},g=group)=>handleSocialWebhook(request(p,headers),f.env,g,{now});
test("default off; signed event persists minimal routing metadata and dedupes",async()=>{const f=fixture();assert.equal((await handleSocialWebhook(request(),{...f.env,SOCIAL_INBOX_INGRESS_ENABLED:"false"},group,{now})).status,404);assert.equal((await receive(f)).status,204);assert.equal((await receive(f)).status,204);assert.equal(f.count(),1);const x=JSON.stringify(f.db.prepare("SELECT * FROM social_inbox_pending").all());for(const v of ["customer-private-text","private-customer-id","private-post","event-1"])assert.ok(!x.includes(v));});
test("forged signature, mutated body, mismatched signed event headers denied",async()=>{const f=fixture();assert.equal((await receive(f,body,{"X-Zernio-Signature":"a".repeat(64)})).status,403);assert.equal((await receive(f,body,{"X-Zernio-Event-Id":"different"})).status,400);assert.equal(f.count(),0);});
test("cross-account and mismatched platform rejected, including TJ Facebook on RU route",async()=>{const f=fixture();for(const a of [{id:"unknown",platform:"instagram"},{id:account.accountId,platform:"facebook"},{id:"6ae161de384955d3b3ff194b",platform:"facebook"}])assert.equal((await receive(f,{...body,account:a})).status,403);assert.equal(f.count(),0);});
test("test delivery and old retry are acknowledged without queuing; future rejected",async()=>{const f=fixture();assert.equal((await receive(f,{...body,test:true})).status,204);assert.equal((await receive(f,{...body,timestamp:new Date(now-73*3600000).toISOString()})).status,204);assert.equal((await receive(f,{...body,timestamp:new Date(now+3600000).toISOString()})).status,400);assert.equal(f.count(),0);});
test("oversize stream and bad config rejected",async()=>{const f=fixture();assert.equal((await receive(f,{...body,comment:{text:"x".repeat(66000)}})).status,413);delete f.env.SOCIAL_INBOX_EVENT_HMAC_SECRET;assert.equal((await receive(f)).status,503);assert.equal(f.count(),0);});
test("DB failure returns retryable 503; no fake ACK",async()=>{const f=fixture();f.env.DB={prepare(){throw Error("private data")}};assert.equal((await receive(f)).status,503);assert.equal(f.count(),0);});
test("only Meta DM signals; unsupported event rejected",async()=>{const f=fixture();const dm={...body,event:"message.received",message:{text:"secret"},conversation:{id:"secret"}};assert.equal((await receive(f,dm)).status,204);assert.equal((await receive(f,{...body,id:"event-2",event:"post.published"})).status,422);assert.equal(f.count(),1);});
test("atomic lease, restart recovery and stale completion rejected",async()=>{const f=fixture();await receive(f);const s=createPendingStore(f.DB),t=createPendingStore(f.DB);const a=await s.claim(now);assert.ok(a);assert.equal(await t.claim(now),null);const b=await t.claim(now+61000);assert.notEqual(a.lease_token,b.lease_token);assert.equal(await s.finish({eventKey:a.event_key,token:a.lease_token,now:now+61000,outcome:"done"}),false);assert.equal(await t.finish({eventKey:b.event_key,token:b.lease_token,now:now+61001,outcome:"done"}),true);assert.equal(await s.claim(now+70000),null);});
test("read retry bounded and terminal review; sweep bounded retention",async()=>{const f=fixture();await receive(f);const s=createPendingStore(f.DB);for(let n=0;n<5;n++){const t=now+n*120000,a=await s.claim(t);assert.equal(a.attempts,n+1);assert.equal(await s.finish({eventKey:a.event_key,token:a.lease_token,now:t+1,outcome:"retry-read"}),true);}assert.equal(await s.claim(now+700000),null);assert.equal(f.db.prepare("SELECT status FROM social_inbox_pending").get().status,"review");assert.equal((await s.sweep(now+8*86400000)).pruned,1);});

test("signed exact incoming DM is durably delayed 15 seconds; duplicate does not extend delay",async()=>{const f=fixture();f.db.exec(readFileSync(new URL("../migrations/006_social_inbox_locator.sql",import.meta.url),"utf8"));Object.assign(f.env,{SOCIAL_INBOX_EXACT_READ_ENABLED:"true",SOCIAL_INBOX_DEBOUNCE_ENABLED:"true",SOCIAL_INBOX_LOCATOR_KEY:"a".repeat(64)});const p={...body,event:"message.received",message:{platform:"instagram",direction:"incoming",conversationId:"conv",platformMessageId:"msg"},conversation:{id:"conv"}};const wakes=[];assert.equal((await handleSocialWebhook(request(p),f.env,group,{now,onAccepted:x=>wakes.push(x)})).status,204);assert.equal((await handleSocialWebhook(request(p),f.env,group,{now:now+5000,onAccepted:x=>wakes.push(x)})).status,204);assert.deepEqual(wakes,[15000]);const s=createPendingStore(f.DB);assert.equal(await s.claim(now+14999),null);assert.ok(await s.claim(now+15000));});

test("Facebook TJ accepts signed events on its own verified credential group",async()=>{
 const f=fixture();f.env.SOCIAL_INBOX_WEBHOOK_SECRET_TIKTOK_FACEBOOK=secret;
 const b={...body,account:{id:"6ae161de384955d3b3ff194b",platform:"facebook"}};
 assert.equal((await receive(f,b,{},"tiktok-facebook")).status,204);
 assert.equal(f.count(),1);
});
