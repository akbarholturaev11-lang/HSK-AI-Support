// Shared encrypted exact-resource queue for signed webhook and authenticated recovery reads.
import {eventIdentity} from "./social-inbox-send.js";
import {sealLocator} from "./social-inbox-locator.js";
import {routeFor} from "./social-inbox-routes.js";
export async function exactPendingKey(route,locator,secret){
  if(!routeFor(route?.group,route?.accountId,route?.platform)||!["comment","dm","outgoing"].includes(locator?.kind))throw Error("invalid recovery scope");
  return (await eventIdentity({accountId:route.accountId,subjectId:locator.subjectId,eventId:locator.eventId},"pending:"+locator.kind,secret)).id;
}
export async function enqueueRecovered(env,{route,locator,occurredAt,now,leaseActive}={}){
  if(env?.SOCIAL_INBOX_RECOVERY_ENABLED!=="true"||env.SOCIAL_INBOX_EXACT_READ_ENABLED!=="true"||env.SOCIAL_INBOX_EXECUTION_ENABLED!=="true"||typeof leaseActive!=="function"||!["comment","dm"].includes(locator?.kind)||!Number.isSafeInteger(now)||!Number.isSafeInteger(occurredAt)||occurredAt>now||now-occurredAt>(locator.kind==="dm"?23*3600000:72*3600000))return false;
  try{
    if(!await leaseActive())return false;
    const event_key=await exactPendingKey(route,locator,env.SOCIAL_INBOX_EVENT_HMAC_SECRET),event_type=locator.kind==="comment"?"comment.received":"message.received";
    if(locator.kind==="dm"&&!["instagram","facebook"].includes(route.platform))return false;
    const cipher=await sealLocator(locator,{event_key,account_id:route.accountId,event_type,occurred_at:occurredAt},env.SOCIAL_INBOX_LOCATOR_KEY);
    if(!await leaseActive())return false;
    // Atomic cutover + global/account pause checks. Never enqueue historical backlog or reopen terminal events.
    const r=await env.DB.prepare(`INSERT INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at,locator_cipher)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM social_inbox_control WHERE singleton=1 AND paused=0)
      AND EXISTS(SELECT 1 FROM social_inbox_account_control WHERE account_id=? AND paused=0 AND recovery_after_at IS NOT NULL AND recovery_after_at<=?)
      ON CONFLICT DO NOTHING`).bind(event_key,route.accountId,event_type,occurredAt,now,Math.max(now,occurredAt+(locator.kind==="dm"?15000:0)),cipher,route.accountId,occurredAt).run();
    if(r?.success!==true)throw Error("queue unavailable");
    return r.meta?.changes===1;
  }catch{return false;}
}
