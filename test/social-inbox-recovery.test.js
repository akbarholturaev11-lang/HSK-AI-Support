import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {createHmac} from "node:crypto";
import {enqueueRecovered,exactPendingKey} from "../src/social-inbox-recovery.js";
import {handleSocialWebhook} from "../src/social-inbox-webhook.js";
import {openLocator} from "../src/social-inbox-locator.js";
import {ROUTES} from "../src/social-inbox-routes.js";
const route=ROUTES.find(r=>r.group==="ru-primary"&&r.platform==="instagram"),now=Date.parse("2026-12-10T12:00:00Z"),secret="stable-test-secret-32-bytes-minimum",webhook="separate-webhook-secret-32-bytes-minimum",locator={kind:"comment",subjectId:"post",eventId:"comment"};
function fixture(){
 const db=new DatabaseSync(":memory:");for(const p of ["003_social_inbox.sql","004_social_inbox_ingress.sql","006_social_inbox_locator.sql","010_social_inbox_account_control.sql","012_social_inbox_recovery.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));
 db.exec("UPDATE social_inbox_control SET paused=0");db.prepare("INSERT INTO social_inbox_account_control(account_id,paused,changed_at,recovery_after_at) VALUES(?,0,?,?)").run(route.accountId,now,now-60000);
 const DB={prepare(q){return{bind(...a){return{async run(){return {success:true,meta:{changes:Number(db.prepare(q).run(...a).changes)}}},async first(){return db.prepare(q).get(...a)}}}}}};
 const env={DB,SOCIAL_INBOX_RECOVERY_ENABLED:"true",SOCIAL_INBOX_EXACT_READ_ENABLED:"true",SOCIAL_INBOX_EXECUTION_ENABLED:"true",SOCIAL_INBOX_INGRESS_ENABLED:"true",SOCIAL_INBOX_EVENT_HMAC_SECRET:secret,SOCIAL_INBOX_LOCATOR_KEY:"a".repeat(64),SOCIAL_INBOX_WEBHOOK_SECRET_RU_PRIMARY:webhook};
 return {db,env,args:{route,locator,occurredAt:now-1000,now,leaseActive:async()=>true}};
}
async function ingress(f){
 const p={id:"provider-event",event:"comment.received",account:{id:route.accountId,platform:route.platform},timestamp:new Date(now-1000).toISOString(),comment:{id:"comment",platformPostId:"post",platform:"instagram"},post:{id:"post"}},raw=JSON.stringify(p);
 const req=new Request("https://example.test/social/webhook/ru-primary",{method:"POST",body:raw,headers:{"X-Zernio-Signature":createHmac("sha256",webhook).update(raw).digest("hex"),"X-Zernio-Event-Id":p.id,"X-Zernio-Event":p.event}});
 return handleSocialWebhook(req,f.env,route.group,{now});
}
test("recovery and signed webhook share one exact-resource queue key in either arrival order",async()=>{for(const first of ["recovery","webhook"]){const f=fixture();if(first==="recovery"){assert.equal(await enqueueRecovered(f.env,f.args),true);assert.equal((await ingress(f)).status,204);}else{assert.equal((await ingress(f)).status,204);assert.equal(await enqueueRecovered(f.env,f.args),false);}const rows=f.db.prepare("SELECT * FROM social_inbox_pending").all();assert.equal(rows.length,1);assert.equal(rows[0].event_key,await exactPendingKey(route,locator,secret));assert.deepEqual(await openLocator(rows[0].locator_cipher,rows[0],f.env.SOCIAL_INBOX_LOCATOR_KEY),locator);}});
test("missing cutover, historical source, account/global pause and expired lease never enqueue",async()=>{for(const sql of ["UPDATE social_inbox_account_control SET recovery_after_at=NULL","UPDATE social_inbox_account_control SET recovery_after_at=9999999999999","UPDATE social_inbox_account_control SET paused=1","UPDATE social_inbox_control SET paused=1"]){const f=fixture();f.db.exec(sql);assert.equal(await enqueueRecovered(f.env,f.args),false);}const f=fixture();assert.equal(await enqueueRecovered(f.env,{...f.args,leaseActive:async()=>false}),false);assert.equal(await enqueueRecovered({...f.env,SOCIAL_INBOX_RECOVERY_ENABLED:"false"},f.args),false);assert.equal(f.db.prepare("SELECT count(*) n FROM social_inbox_pending").get().n,0);});
test("terminal event cannot be reopened by recovery",async()=>{const f=fixture();assert.equal(await enqueueRecovered(f.env,f.args),true);f.db.exec("UPDATE social_inbox_pending SET status='done',locator_cipher=NULL");assert.equal(await enqueueRecovered(f.env,f.args),false);assert.equal(f.db.prepare("SELECT status FROM social_inbox_pending").get().status,"done");});
