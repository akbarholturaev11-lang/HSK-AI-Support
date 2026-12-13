import {observeFeedback,finishFeedback} from "./social-inbox-feedback.js";
import {runReceiptRechecks} from "./social-inbox-receipts.js";
import {scanRecoveryPage} from "./social-inbox-recovery-scan.js";
import {notifySocialOperator,notifySocialUsageWarning} from "./social-inbox-operator.js";
import {createDraftCache} from "./social-inbox-draft-cache.js";
import {persistSocialOptout,recipientPolicyKey} from "./social-inbox-policy.js";
import {executeExactCandidate} from "./social-inbox-execution.js";
import {createHumanControl,socialThreadKey} from "./social-inbox-human.js";
import {openLocator} from "./social-inbox-locator.js";
import {readExact} from "./social-inbox-exact-read.js";
// Opt-in diagnostic only. No send, AI, new scheduler or public report endpoint.
import {ROUTES,ZERNIO_KEY_NAMES as names} from "./social-inbox-routes.js";
import {refreshSocialUsage} from "./social-inbox-usage.js";
import {createPendingStore} from "./social-inbox-pending.js";
import {inspectV2} from "./social-inbox-v2-read.js";

const enabled=e=>e.SOCIAL_INBOX_READ_ENABLED==="true"&&e.SOCIAL_INBOX_INGRESS_ENABLED==="true"&&e.DB?.prepare;
const allowed=(e,r)=>r&&!r.blocked&&String(e.SOCIAL_INBOX_V2_READ_ACCOUNT_IDS??"").split(",").map(x=>x.trim()).includes(r.accountId);
async function readRoute(env,r,channel,{clock,fetcher,locator,item,operatorTelegram,readPolicy,headOnly=false}){
  if(!allowed(env,r))return {status:"disabled"};
  const keys=(names[r.group]??[]).map(n=>typeof env[n]==="string"?env[n].trim():"").filter(Boolean);
  if(new Set(keys).size!==1)return {status:"disabled"};
  const now=clock(),token=crypto.randomUUID(),db=env.DB;
  const lock=await db.prepare("INSERT INTO social_inbox_read_guard VALUES(?,?,?) ON CONFLICT(credential_group) DO UPDATE SET lease_token=excluded.lease_token,until_at=excluded.until_at WHERE social_inbox_read_guard.until_at<=? RETURNING lease_token").bind(r.group,token,now+60000,now).all();
  if(lock?.success!==true||!Array.isArray(lock.results))throw Error("read guard unavailable");
  if(lock.results.length!==1||lock.results[0].lease_token!==token){
      const held=await db.prepare("SELECT until_at FROM social_inbox_read_guard WHERE credential_group=?").bind(r.group).all();
      return {status:"cooldown",retryAt:held?.results?.[0]?.until_at};
    }
  let result;
  try{
    const humanEnabled=env.SOCIAL_INBOX_HUMAN_CONTROL_ENABLED==="true";
    const recoveryEnabled=!locator&&env.SOCIAL_INBOX_RECOVERY_ENABLED==="true"&&typeof readPolicy==="function";
    const recoveryLease=async()=>{
      const row=await db.prepare("SELECT 1 AS active FROM social_inbox_read_guard WHERE credential_group=? AND lease_token=? AND until_at>?").bind(r.group,token,clock()).first();
      return row?.active===1;
    };
    result=locator?await readExact({route:r,key:keys[0],locator,fetcher,now,observeHuman:humanEnabled,debounce:env.SOCIAL_INBOX_DEBOUNCE_ENABLED==="true"}):recoveryEnabled?await scanRecoveryPage(env,{route:r,key:keys[0],channel,fetcher,now,clock,leaseActive:recoveryLease,leaseToken:token,headOnly}):await inspectV2({route:r,key:keys[0],channel,fetcher,now});
    if(result.optoutRecipient){
      await persistSocialOptout(env,r,result.optoutRecipient);
      result={...result,status:"opted-out",candidate:0,context:undefined};
    }
    if(result.status==="exact-candidate"&&env.SOCIAL_INBOX_EXECUTION_ENABLED==="true"){
      const key=await recipientPolicyKey(result.context.event,result.context.recipientId,env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
      if(await db.prepare("SELECT recipient_key FROM social_inbox_optout WHERE recipient_key=?").bind(key).first())result={...result,status:"opted-out",candidate:0,context:undefined};
    }
    if(item&&locator)await observeFeedback(env,{route:r,locator,item,result,now:clock()});
    if(humanEnabled&&locator&&["dm","outgoing","comment"].includes(locator.kind)){
      const thread=await socialThreadKey({accountId:r.accountId,platform:r.platform,channel:locator.kind==="comment"?"comment":"dm",subjectId:locator.subjectId,eventId:locator.eventId},env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
      const control=createHumanControl(db);
      const state=Number.isSafeInteger(result.humanAt)?await control.observeHuman(thread,result.humanAt):await control.state(thread);
      if(state.paused&&result.status==="exact-candidate"){result={...result,status:"human-paused",candidate:0,context:undefined};}
    }
    if(item&&locator&&result.status==="exact-candidate"){
      // Both the event claim and credential-group lock must still be owned.
      const leaseActive=async()=>{
        const at=clock();
        const row=await db.prepare("SELECT 1 AS active FROM social_inbox_pending p JOIN social_inbox_read_guard g ON g.credential_group=? WHERE p.event_key=? AND p.lease_token=? AND p.status='leased' AND p.lease_until>? AND g.lease_token=? AND g.until_at>?").bind(r.group,item.event_key,item.lease_token,at,token,at).first();
        return row?.active===1;
      };
      // Start operator delivery independently; it must not delay starting the customer reply.
      const alertTask=humanEnabled&&typeof operatorTelegram==="function"?
        notifySocialOperator(env,{route:r,context:result.context,telegram:operatorTelegram,leaseActive,clock}).catch(()=>null):Promise.resolve(null);
      // Internal trusted policy reader is intentionally absent in production until verified.
      // If supplied in a controlled integration, never turn a write failure into an automatic retry.
      if(env.SOCIAL_INBOX_EXECUTION_ENABLED==="true"&&typeof readPolicy==="function"){
        const draftCache=createDraftCache(env,item,{clock,leaseActive});
        const execution=await executeExactCandidate(env,{route:r,locator,key:keys[0],initial:result,readPolicy,leaseActive,fetcher,clock,draftCache});
        // Persist only coarse safe diagnostic codes in logs, not customer text.
        if(execution.status!=="verified-sent")console.info("social-inbox-result",{account:r.accountId,platform:r.platform,status:execution.status,reason:execution.reason??"receipt-unconfirmed"});
        result={...result,status:execution.status==="verified-sent"?"reply-verified":execution.pendingAck?"ack-pending":execution.reason==="policy-unverified"?"policy-pending":execution.retryRead?(execution.retryMs>0?"rate-limited":"retry"):"execution-review",candidate:0,execution,diagnosticReason:execution.status==="verified-sent"?null:execution.reason??"receipt-unconfirmed",writeRateLimited:execution.rateLimited===true,retryMs:execution.retryMs??result.retryMs};
        if(execution.warning===true&&typeof operatorTelegram==="function")await notifySocialUsageWarning(env,{telegram:operatorTelegram,clock}).catch(()=>null);
      }
      await alertTask; // settle before releasing the shared lease; failures do not gate the reply.
    }
    const q=await db.prepare("INSERT INTO social_inbox_read_health VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id,channel) DO UPDATE SET checked_at=excluded.checked_at,status=excluded.status,requests=excluded.requests,candidate=excluded.candidate,answered=excluded.answered,unknown_count=excluded.unknown_count WHERE social_inbox_read_health.checked_at<=excluded.checked_at").bind(r.accountId,channel,now,result.status,result.requests,result.candidate,result.answered,result.unknown).run();
    if(q?.success!==true)throw Error("read health unavailable");
    // Never return exact context outside this read runner or persist it in health.
    const {context,intent,humanAt,execution,writeRateLimited,optoutRecipient,...safe}=result;return safe;
  }finally{
    // Release successful reads immediately; preserve active leases and actual provider backoff.
    const delay=Math.max(result?.writeRateLimited||result?.status==="permission"||result?.status==="rate-limited"?300000:result?.status==="retry"||!result?60000:0,Number.isFinite(result?.retryMs)?result.retryMs:0);
    const q=await db.prepare("UPDATE social_inbox_read_guard SET until_at=? WHERE credential_group=? AND lease_token=?").bind(clock()+delay,r.group,token).run();
    if(q?.success!==true)throw Error("read guard unavailable");
  }
}
// Missing comments may become visible later; spread existing bounded GET attempts across cache windows. No extra attempts or POSTs.
export function missingCommentRetryAt(now,attempts){return now+Math.min(15,Math.max(5,Number.isSafeInteger(attempts)?attempts*5:5))*60000;}
export async function processPendingRead(env, {clock=Date.now,fetcher=fetch,operatorTelegram,readPolicy,excludeAccountIds=[]}={}){
  if(!enabled(env))return {status:"disabled"};
  const p=createPendingStore(env.DB),now=clock(),item=await p.claim(now,{excludeAccountIds});
  if(!item)return {status:"empty"};
  let result={status:"disabled"},outcome="review";
  try{
    const r=ROUTES.find(x=>x.accountId===item.account_id);
    if(allowed(env,r)&&now-item.occurred_at<=72*3600000){
      let locator;
      if(env.SOCIAL_INBOX_EXACT_READ_ENABLED==="true"){
        const row=await env.DB.prepare("SELECT locator_cipher FROM social_inbox_pending WHERE event_key=? AND lease_token=?").bind(item.event_key,item.lease_token).first();
        // Never substitute an unrelated account sample for an exact event.
        if(!row?.locator_cipher)throw Error("exact locator unavailable");
        locator=await openLocator(row.locator_cipher,item,env.SOCIAL_INBOX_LOCATOR_KEY);
      }
      result=await readRoute(env,r,item.event_type==="comment.received"?"comments":"dm",{clock,fetcher,locator,item,operatorTelegram,readPolicy});
      outcome=["sample-ok","exact-candidate","skipped","answered","superseded","outgoing-observed","human-paused","reply-verified","opted-out"].includes(result.status)?"done":(["rate-limited","cooldown","debounce-wait","policy-pending"].includes(result.status)||(result.status==="ack-pending"&&result.retryMs>0))?"defer":["retry","not-found","ack-pending"].includes(result.status)?"retry-read":"review";
    }
  }catch{result={status:"retry"};outcome="retry-read";}
  // Finish feedback while the exact lease is still held. Late workers cannot overwrite a newer result.
  await finishFeedback(env,{item,result,now:clock()});
  const ok=await p.finish({eventKey:item.event_key,token:item.lease_token,now:clock(),outcome,retryAt:result.retryAt??(result.status==="not-found"&&item.event_type==="comment.received"?missingCommentRetryAt(clock(),item.attempts):result.status==="rate-limited"||result.retryMs>0?clock()+Math.max(60000,result.retryMs||300000):undefined)});
  if(ok&&env.SOCIAL_INBOX_EXACT_READ_ENABLED==="true"&&!["retry-read","defer"].includes(outcome))await env.DB.prepare("UPDATE social_inbox_pending SET locator_cipher=NULL WHERE event_key=? AND status IN ('done','review')").bind(item.event_key).run();
  if(ok&&env.SOCIAL_INBOX_EXECUTION_ENABLED==="true")await env.DB.prepare("UPDATE social_inbox_pending SET draft_cipher=NULL,draft_cached_at=NULL WHERE event_key=? AND status IN ('done','review')").bind(item.event_key).run();
  return {status:ok?result.status:"lease-expired"};
}
// Drain a bounded batch in the existing cron only. Per-event and credential-group
// leases/cooldown remain authoritative. No unbounded loop or new scheduler.
export async function drainPendingReads(env,{clock=Date.now,fetcher=fetch,operatorTelegram,readPolicy,start=clock()}={}){
  if(!enabled(env))return {processed:0};
  // Refresh on demand when a scheduled refresh was missed because another group was busy.
  if(env.SOCIAL_INBOX_USAGE_REFRESH_ENABLED==="true")try{
    const u=await env.DB.prepare("SELECT checked_at,complete FROM social_inbox_usage_evidence WHERE singleton=1").bind().first();
    if(!u||clock()-u.checked_at>=300000)await refreshSocialUsage(env,{clock,fetcher});
  }catch{}
  let processed=0;
  for(let i=0;i<12&&clock()-start<15000;i++){
    // One blocked credential must not starve other accounts behind its backlog.
    const held=await env.DB.prepare("SELECT credential_group FROM social_inbox_read_guard WHERE until_at>?").bind(clock()).all();
    if(held?.success!==true||!Array.isArray(held.results))throw Error("read guard unavailable");
    const groups=new Set(held.results.map(x=>x.credential_group));
    const excludeAccountIds=ROUTES.filter(x=>groups.has(x.group)).map(x=>x.accountId);
    if(clock()-start>=15000)break;
    const r=await processPendingRead(env,{clock,fetcher,operatorTelegram,readPolicy,excludeAccountIds});
    if(r.status==="empty")break; // A disabled route can be a claimed terminal item, not an empty queue.
    processed++;
  }
  return {processed};
}
export function fallbackRoutes(now){
  const buckets=[[],[],[]],groups=[new Set(),new Set(),new Set()];
  for(const r of ROUTES.filter(x=>!x.blocked)){
    const i=[0,1,2].filter(n=>!groups[n].has(r.group)).sort((a,b)=>buckets[a].length-buckets[b].length||a-b)[0];
    if(i===undefined)throw Error("invalid fallback scope");
    buckets[i].push(r);groups[i].add(r.group);
  }
  return buckets[Math.floor(now/300000)%3];
}
export async function runSocialReadCron(env,{clock=Date.now,fetcher=fetch,scheduledTime=clock(),operatorTelegram,readPolicy}={}){
  if(!enabled(env))return {status:"disabled"};
  const start=clock();
  if(env.SOCIAL_INBOX_USAGE_REFRESH_ENABLED==="true")try{await refreshSocialUsage(env,{clock,fetcher});}catch{}
  await createPendingStore(env.DB).sweep(start);
  if(env.SOCIAL_INBOX_EXECUTION_ENABLED==="true"){
    await env.DB.prepare("DELETE FROM social_inbox_ack_recovery WHERE scope IN (SELECT scope FROM social_inbox_ack_recovery WHERE created_at<? LIMIT 100)").bind(start-72*3600000).run();
    await env.DB.prepare("UPDATE social_inbox_pending SET draft_cipher=NULL,draft_cached_at=NULL WHERE event_key IN (SELECT event_key FROM social_inbox_pending WHERE draft_cipher IS NOT NULL AND (status IN ('done','review') OR draft_cached_at IS NULL OR draft_cached_at<?) LIMIT 100)").bind(start-3600000).run();
  }
  if(env.SOCIAL_INBOX_EXACT_READ_ENABLED==="true")await env.DB.prepare("UPDATE social_inbox_pending SET locator_cipher=NULL WHERE event_key IN (SELECT event_key FROM social_inbox_pending WHERE locator_cipher IS NOT NULL AND (status IN ('done','review') OR received_at<?) LIMIT 100)").bind(start-72*3600000).run();
  await drainPendingReads(env,{clock,fetcher,operatorTelegram,readPolicy,start});
  if(env.SOCIAL_INBOX_EXECUTION_ENABLED==="true"&&typeof operatorTelegram==="function")await notifySocialUsageWarning(env,{telegram:operatorTelegram,clock}).catch(()=>null);
  // Give each scheduled route its first turn before spending spare time
  // on more pages. Process newly discovered work in this invocation if possible.
  await runFallbackRound({
    routes:fallbackRoutes(scheduledTime),scheduledTime,start,clock,
    recovery:env.SOCIAL_INBOX_RECOVERY_ENABLED==="true"&&typeof readPolicy==="function",
    read:(r,channel)=>readRoute(env,r,channel,{clock,fetcher,readPolicy}),
    headRead:(r)=>readRoute(env,r,"comments",{clock,fetcher,readPolicy,headOnly:true}),
    drain:()=>drainPendingReads(env,{clock,fetcher,operatorTelegram,readPolicy,start})
  });
  await runReceiptRechecks(env,{clock,fetcher});
  return {status:"sample-finished"};
}

// Keep the existing cron and credential locks. Two extra cursor steps at most
// per invocation, only after the first pass, only while time remains. Rotate
// the extra opportunity across routes instead of always favoring the first.
export async function runFallbackRound({routes,scheduledTime,start,clock,read,drain,recovery,headRead}){
  const progress=[];let discovered=0;
  async function visit(r,channel,reader=read){
    if(clock()-start>=20000)return null;
    try{
      const result=await reader(r,channel);
      if(Number.isSafeInteger(result?.candidate)&&result.candidate>0)discovered+=result.candidate;
      return result;
    }catch{return null;}
  }
  async function flush(){
    if(recovery&&discovered>0&&clock()-start<15000){
      discovered=0;
      await drain();
    }
  }
  const channelFor=r=>["instagram","facebook"].includes(r.platform)&&Math.floor(scheduledTime/900000)%2===1?"dm":"comments";
  // Different scheduled credential groups can read concurrently. Their
  // existing leases still prevent same-group overlap and honor provider backoff.
  if(recovery&&typeof headRead==="function"&&new Set(routes.map(r=>r.group)).size===routes.length){
    const first=await Promise.all(routes.map(async r=>({r,channel:channelFor(r),result:await visit(r,channelFor(r))})));
    const heads=first.filter(x=>x.channel==="comments"&&["scan-progress","scan-cycle-end","scan-cursor-reset"].includes(x.result?.status));
    if(clock()-start<20000)await Promise.all(heads.map(({r})=>visit(r,"comments",headRead)));
    await flush();
    return;
  }
  for(const r of routes){
    if(clock()-start>=20000)break;
    const channel=channelFor(r);
    const result=await visit(r,channel);
    if(recovery&&result?.status==="scan-progress")progress.push({r,channel});
  }
  await flush();
  if(recovery&&progress.length){
    const offset=Math.floor(scheduledTime/900000)%progress.length;
    const ordered=[...progress.slice(offset),...progress.slice(0,offset)];
    for(const {r,channel} of ordered.slice(0,2)){
      if(clock()-start>=20000)break;
      await visit(r,channel);
    }
    await flush();
  }
}
