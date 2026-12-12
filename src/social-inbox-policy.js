// One owner-approved account activation with audited initial scope and cutover.
// Fresh authenticated inbound events only; provider permissions, manual pause, opt-outs and budget remain enforced.
import {routeFor,ROUTES} from "./social-inbox-routes.js";
import {OFFICIAL_LINKS} from "./links.js";
import {eventIdentity} from "./social-inbox-send.js";
import {validateFreeProof} from "./social-inbox-ai.js";
import {SOCIAL_USAGE_MAX_AGE} from "./social-inbox-usage.js";
const meta=new Set(["instagram","facebook"]);
const id=x=>typeof x==="string"&&x.length>0&&x.length<=512&&x!=="."&&x!==".."&&!/[\x00-\x1f]/.test(x);
const integer=Number.isSafeInteger;
const reference=x=>typeof x==="string"&&x.trim().length>0&&x.length<=512;
// Match complete requests, not quoted words or educational questions. Normalize
// punctuation/apostrophes but preserve anchored meaning; do not infer consent.
const stop=/^(?:stop|unsubscribe|opt out|(?:please )?(?:do not|don't) (?:message|contact|text) me(?: again)?|отписаться|стоп|(?:пожалуйста )?(?:больше )?не (?:пишите|пиши|присылайте|отправляйте)(?: мне)?(?: больше)?(?: сообщения| уведомления)?(?: пожалуйста)?|(?:илтимос )?(?:дигар )?(?:ба ман )?(?:дигар )?нанависед(?: дигар)?|нависед не|(?:илтимос )?(?:менга )?(?:бошқа|бошка) ёзманг(?: илтимос)?|(?:илтимос )?ёзманг|(?:iltimos )?(?:menga )?(?:boshqa |endi )?yozmang(?: iltimos)?|obunani bekor qilish)[.!]*$/iu;
export function isSocialOptout(text){
  if(typeof text!=="string")return false;
  return text.normalize("NFKC").split(/\r?\n/).some(line=>stop.test(line.trim().replace(/[‘’ʻʼ`]/gu,"'").replace(/[,،]+/gu," ").replace(/\s+/gu," ").trim()));
}
export async function persistSocialOptout(env,route,recipientId){
  if(!routeFor(route?.group,route?.accountId,route?.platform)||!id(recipientId))throw Error("invalid optout scope");
  const key=await recipientPolicyKey({accountId:route.accountId},recipientId,env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
  const row=await env.DB.prepare("INSERT OR IGNORE INTO social_inbox_optout(recipient_key) VALUES(?)").bind(key).run();
  if(row?.success!==true||![0,1].includes(row.meta?.changes))throw Error("optout persistence unavailable");
  return true;
}
export async function recipientPolicyKey(event,recipientId,secret){
 if(!id(recipientId))throw Error("recipient");
 return (await eventIdentity({accountId:event.accountId,subjectId:"recipient-optout",eventId:recipientId},"recipient-policy",secret)).id;
}
export function createSocialPolicyReader(env,{clock=Date.now}={}){
 return async function readPolicy(context,{stage,action}={}){
  const event=context?.event;
  const route=ROUTES.find(r=>r.accountId===event?.accountId&&r.platform===event?.platform&&r.language===event?.language);
  if(env?.SOCIAL_INBOX_EXECUTION_ENABLED!=="true"||!routeFor(route?.group,route?.accountId,route?.platform)||!id(context?.recipientId)||!integer(context?.occurredAt)||!["comment","dm"].includes(event?.channel)||!["draft","send","receipt",undefined].includes(stage))return null;
  try{
   const now=clock(),db=env.DB;
   if(!integer(now)||context.occurredAt>now||now-context.occurredAt>=(event.channel==="dm"?23*3600000:72*3600000)||typeof context.text!=="string"||isSocialOptout(context.text))return null;
   const a=await db.prepare(`SELECT e.*,a.recovery_after_at AS active_cutover FROM social_inbox_release_evidence e
     JOIN social_inbox_account_control a ON a.account_id=e.account_id AND a.paused=0
     JOIN social_inbox_control g ON g.singleton=1 AND g.paused=0 WHERE e.account_id=?`).bind(event.accountId).first();
   if(!a||a.platform!==event.platform||a.credential_group!==route.group||!reference(a.evidence_ref)||!integer(a.verified_at)||!integer(a.valid_until)||a.verified_at>now||!integer(a.cutover_at)||a.cutover_at!==a.active_cutover||context.occurredAt<a.cutover_at||a.native_disabled!==1||a.other_senders_coordinated!==1)return null;
   // Only new inbound replies are authorized, not outbound campaigns or reminders.
   // Historical opt-out completeness is not asserted. Honor persisted STOP and
   // the exact provider history checked by readExact before any response.
   const opt=await db.prepare("SELECT recipient_key FROM social_inbox_optout WHERE recipient_key=?").bind(await recipientPolicyKey(event,context.recipientId,env.SOCIAL_INBOX_EVENT_HMAC_SECRET)).first();
   if(opt)return null;
   let eligiblePrivateReply=event.channel==="comment"&&meta.has(event.platform)&&a.private_verified===1;
   const eligibleConversation=event.channel==="dm"&&meta.has(event.platform)&&a.dm_verified===1;
   const publicVerified=event.channel==="comment"&&a.public_verified===1;
   if(event.channel==="comment"&&!publicVerified||event.channel==="dm"&&!eligibleConversation)return null;
   if(action==="comment-private"&&!eligiblePrivateReply||action==="comment-public"&&!publicVerified||action==="conversation-reply"&&!eligibleConversation||action==="conversation-reminder")return null;
   const u=await db.prepare("SELECT month,sent,checked_at,complete,evidence_ref FROM social_inbox_usage_evidence WHERE singleton=1").bind().first();
   const month=new Date(now).toISOString().slice(0,7);
   const usage=u&&reference(u.evidence_ref)&&u.complete===1&&u.month===month&&integer(u.sent)&&u.sent>=0&&integer(u.checked_at)&&now>=u.checked_at&&now-u.checked_at<=SOCIAL_USAGE_MAX_AGE?{verified:true,complete:true,month,sent:u.sent,checkedAt:new Date(u.checked_at).toISOString()}:null;
   // Private quota applies to private sends, not ordinary public comments.
   // Keep public assistance available when private sending is temporarily unavailable.
   if((!usage||usage.sent>=10000)&&eligiblePrivateReply){if(action==="comment-private")return null;eligiblePrivateReply=false;}
   if(eligibleConversation&&(!usage||usage.sent>=10000))return null;
   // Optional legacy meter is relevant only to an unconfirmed Cloudflare
   // primary at draft time. It must never block OpenRouter or message delivery.
   let aiProof;
   if((stage==="draft"||stage===undefined)&&env.SOCIAL_INBOX_CF_FREE_PLAN_CONFIRMED!=="true"&&!env.OPENROUTER_API_KEY){
     try{
       const ai=await db.prepare("SELECT proof_json,evidence_ref FROM social_inbox_ai_evidence WHERE singleton=1").bind().first();
       const p=JSON.parse(ai?.proof_json??"null");
       if(reference(ai?.evidence_ref)&&validateFreeProof(p,now))aiProof=p;
     }catch{}
   }
   return {event,recipientId:context.recipientId,checkedAt:now,optedOut:false,link:OFFICIAL_LINKS.download,eligiblePrivateReply,eligibleConversation,usage,aiProof,
     gates:{enabled:true,accountVerified:true,nativeOverlapCleared:true,freshCandidate:true,writePermissionVerified:true,afterCutover:true,otherSendersCoordinated:true,publicBudgetVerified:publicVerified}};
  }catch{return null;}
 };
}
