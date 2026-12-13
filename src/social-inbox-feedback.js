// Private aggregate-only reporting; no AI, customer text, recipient ID or publishing.
import {eventIdentity} from "./social-inbox-send.js";
import {routeFor} from "./social-inbox-routes.js";
import {classify} from "./social-inbox-intent.js";
import {operatorCategory} from "./social-inbox-ai.js";
import {selectKnowledgeTopics} from "./knowledge.js";
import {detectReplyLanguage} from "./language.js";
const day=86400000;
const hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const topics=new Set(["unknown","download","install","pricing","product","positive","education-review","price-objection","technical-issue","private-payment-account","payments","subscriptions","accounts","android","pwa","telegram","general"]);
const statuses=new Set(["exact-candidate","answered","superseded","skipped","human-paused","opted-out","reply-verified","execution-review","ack-pending","policy-pending","partial","schema","permission","rate-limited","retry","not-found","debounce-wait","cooldown","disabled","unknown"]);
const status=x=>statuses.has(x)?x:"unknown";
const diagnosticCodes=new Set(["comment-not-visible","comment-scope-unverified","comment-coverage-incomplete","dm-not-visible","dm-attachment-present","dm-content-or-scope-unverified","receipt-unconfirmed","invalid-or-untrusted","human-paused","human-control-unavailable","unsafe-input","free-budget-unverified","budget-or-duplicate","knowledge-unavailable","answer-unverified","no-meaningful-answer","draft-review","clarification-needed","policy-unverified","fresh-context-unverified","draft-changed","execution-unavailable","execution-unverified","exact-candidate-required","context-scope","lease-expired","account-paused","conversation-ineligible","draft-cache-unavailable","no-safe-plan","recovery-state-unavailable","reservation-denied","lease-expired-before-reservation","control-or-lease-before-post","prior-uncertain","prior-verified-sent","prior-reserved","prior-definitive-not-sent"]);
export function feedbackTopic(context,defaultLanguage){
 if(typeof context?.text!=="string"||!context.text.trim()||context.text.length>600)return {topic:"unknown",language:defaultLanguage};
 const l=detectReplyLanguage(defaultLanguage==="tg"?"tj":defaultLanguage,context.text),language=l==="tj"?"tg":l;
 const intent=classify(context.text,language),category=operatorCategory(context.text,language);
 const selected=category??(["download","install","pricing","product","positive","education-review"].includes(intent)?(selectKnowledgeTopics(context.text,1)[0]??intent):"unknown");
 return {topic:topics.has(selected)?selected:"unknown",language:["ru","tg","uz"].includes(language)?language:defaultLanguage};
}
export async function observeFeedback(env,{route,locator,item,result,now}={}){
 if(env?.SOCIAL_INBOX_FEEDBACK_ENABLED!=="true"||!hash(item?.event_key)||!Number.isSafeInteger(now)||!["comment","dm"].includes(locator?.kind)||!routeFor(route?.group,route?.accountId,route?.platform)||item.account_id!==route.accountId)return false;
 try{
  const event={accountId:route.accountId,subjectId:locator.subjectId,eventId:locator.eventId};
  const {scope}=await eventIdentity(event,"feedback",env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
  const c=result?.context;
  if(c&&(c.event.accountId!==event.accountId||c.event.subjectId!==event.subjectId||c.event.eventId!==event.eventId||c.event.platform!==route.platform||c.event.channel!==locator.kind))return false;
  const {topic,language}=feedbackTopic(c,route.language),eligible=result?.status==="exact-candidate"?1:0;
  // Read only from the currently leased pending row; late duplicate processing cannot create another observation.
  const r=await env.DB.prepare(`INSERT INTO social_inbox_feedback(event_key,scope,platform,language,channel,received_at,topic,eligible,observed_at,outcome)
   SELECT event_key,?,?,?,?,received_at,?,?,?,? FROM social_inbox_pending WHERE event_key=? AND account_id=? AND status='leased' AND lease_token=? AND lease_until>?
   ON CONFLICT(event_key) DO UPDATE SET topic=CASE WHEN excluded.topic='unknown' THEN social_inbox_feedback.topic ELSE excluded.topic END,
   language=CASE WHEN excluded.topic='unknown' THEN social_inbox_feedback.language ELSE excluded.language END,
   eligible=max(social_inbox_feedback.eligible,excluded.eligible),observed_at=excluded.observed_at,outcome=excluded.outcome
   WHERE social_inbox_feedback.scope=excluded.scope AND social_inbox_feedback.observed_at<=excluded.observed_at`)
    .bind(scope,route.platform,language,locator.kind,topic,eligible,now,status(result?.status),item.event_key,route.accountId,item.lease_token,now).run();
  return r?.success===true&&r.meta?.changes===1;
 }catch{return false;}
}
export async function finishFeedback(env,{item,result,now}={}){
 if(env?.SOCIAL_INBOX_FEEDBACK_ENABLED!=="true"||!hash(item?.event_key)||typeof item.lease_token!=="string"||!Number.isSafeInteger(now))return false;
 try{
  const r=await env.DB.prepare(`UPDATE social_inbox_feedback SET outcome=?,observed_at=? WHERE event_key=? AND observed_at<=?
   AND EXISTS(SELECT 1 FROM social_inbox_pending p WHERE p.event_key=social_inbox_feedback.event_key AND p.status='leased' AND p.lease_token=? AND p.lease_until>?)`).bind(status(result?.status),now,item.event_key,now,item.lease_token,now).run();
  if(r?.success===true&&r.meta?.changes===1){
    try{await env.DB.prepare(`UPDATE social_inbox_feedback SET diagnostic_reason=? WHERE event_key=? AND observed_at=?
      AND EXISTS(SELECT 1 FROM social_inbox_pending p WHERE p.event_key=social_inbox_feedback.event_key AND p.status='leased' AND p.lease_token=? AND p.lease_until>?)`)
      .bind(diagnosticCodes.has(result?.diagnosticReason)?result.diagnosticReason:null,item.event_key,now,item.lease_token,now).run();}catch{}
    return true;
  }
  return false;
 }catch{return false;}
}
export async function buildFeedbackReport(db,{endAt,days=1}={}){
 if(!Number.isSafeInteger(endAt)||endAt%day!==0||![1,7].includes(days))throw Error("invalid report window");
 const startAt=endAt-days*day;
 const rows=await db.prepare(`WITH actions AS (
   SELECT scope,SUM(CASE WHEN action='comment-public' AND status='verified-sent' THEN 1 ELSE 0 END) AS public_sent,
    SUM(CASE WHEN action IN ('comment-private','conversation-reply') AND status='verified-sent' THEN 1 ELSE 0 END) AS dm_sent,
    SUM(CASE WHEN status IN ('reserved','uncertain') THEN 1 ELSE 0 END) AS unresolved
   FROM social_inbox_events WHERE scope IN (SELECT scope FROM social_inbox_feedback WHERE received_at>=? AND received_at<?) GROUP BY scope)
   SELECT f.platform,f.language,f.channel,f.topic,COUNT(*) AS observed_events,SUM(f.eligible) AS exact_candidates,
   SUM(CASE WHEN f.outcome='answered' THEN 1 ELSE 0 END) AS previously_answered,
   SUM(CASE WHEN f.outcome IN ('human-paused','opted-out','execution-review','policy-pending','partial','schema','permission','unknown') THEN 1 ELSE 0 END) AS review_or_blocked,
   SUM(COALESCE(a.public_sent,0)) AS verified_public,SUM(COALESCE(a.dm_sent,0)) AS verified_dm,SUM(COALESCE(a.unresolved,0)) AS unresolved_actions
   FROM social_inbox_feedback f LEFT JOIN actions a ON a.scope=f.scope WHERE f.received_at>=? AND f.received_at<? GROUP BY f.platform,f.language,f.channel,f.topic ORDER BY f.platform,f.language,f.channel,f.topic`).bind(startAt,endAt,startAt,endAt).all();
 if(rows?.success!==true||!Array.isArray(rows.results))throw Error("feedback unavailable");
 const ai=await db.prepare("SELECT COALESCE(SUM(calls),0) AS reserved_calls,COALESCE(SUM(reserved_neurons),0) AS reserved_neurons FROM social_inbox_ai_budget WHERE day>=? AND day<?").bind(new Date(startAt).toISOString().slice(0,10),new Date(endAt).toISOString().slice(0,10)).first();
 if(!ai||!Number.isSafeInteger(ai.reserved_calls)||!Number.isSafeInteger(ai.reserved_neurons))throw Error("AI aggregate unavailable");
 // Cohort grouped by first local receipt UTC day, outcomes as observed at generation, NOT send-day provider billing.
 const counts={observed_events:0,exact_candidates:0,previously_answered:0,review_or_blocked:0,verified_public:0,verified_dm:0,unresolved_actions:0};
 for(const r of rows.results)for(const k of Object.keys(counts)){if(!Number.isSafeInteger(r[k])||r[k]<0)throw Error("invalid aggregate");counts[k]+=r[k];}
 return {schemaVersion:1,source:"support-d1-observed-inbox",window:{start:new Date(startAt).toISOString(),endExclusive:new Date(endAt).toISOString(),basis:"local-received-cohort-UTC"},coverage:"observed-only-not-provider-complete",counts,groups:rows.results,ai:{reservedCalls:ai.reserved_calls,reservedNeurons:ai.reserved_neurons},unknown:{totalProviderInbound:null,uniquePeople:null,manualReplies:null,responseLatency:null,individualClicks:null,reminderOutcomes:null,signups:null,firstLessons:null,proPurchases:null}};
}
export async function exportDailyFeedback(env,{now=Date.now()}={}){
 if(env?.SOCIAL_INBOX_FEEDBACK_ENABLED!=="true"||!env.KB?.put||!Number.isSafeInteger(now))return false;
 const endAt=Math.floor(now/day)*day,date=new Date(endAt-day).toISOString().slice(0,10);
 try{
  for(const days of [1,7]){
   const report=await buildFeedbackReport(env.DB,{endAt,days});
   const key="private-social-feedback/v1/"+(days===1?"daily/":"weekly/")+date+".json";
   await env.KB.put(key,JSON.stringify({...report,generatedAt:new Date(now).toISOString()}),{httpMetadata:{contentType:"application/json"}});
  }
  // Existing daily maintenance only. Minimize retention of per-event opaque metadata.
  await env.DB.prepare("DELETE FROM social_inbox_feedback WHERE event_key IN (SELECT event_key FROM social_inbox_feedback WHERE received_at<? LIMIT 1000)").bind(endAt-14*day).run();
  return true;
 }catch{return false;}
}
