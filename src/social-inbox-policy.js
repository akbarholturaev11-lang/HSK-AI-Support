// Read-only internal policy bridge. Evidence is written only by a separately verified release process.
// Never take proof, cutover, budget or recipient state from webhook/body/environment truth flags.
import {routeFor,ROUTES} from "./social-inbox-routes.js";
import {OFFICIAL_LINKS} from "./links.js";
import {eventIdentity} from "./social-inbox-send.js";
import {validateFreeProof} from "./social-inbox-ai.js";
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
// Optional one-event pilot restriction. It only narrows normal policy; it never
// grants a permission, bypasses opt-out/quota, or activates a sender.
export async function pilotEventAllowed(env,context,now=Date.now()){
 if(env?.SOCIAL_INBOX_REQUEST_ONLY==="true"&&(typeof context?.text!=="string"||context.text.trim().toLowerCase()!=="hsk"))return false;
 if(env?.SOCIAL_INBOX_PILOT_ONLY===undefined||env.SOCIAL_INBOX_PILOT_ONLY==="false")return true;
 if(env.SOCIAL_INBOX_PILOT_ONLY!=="true")return false;
 const e=context?.event,until=Number(env.SOCIAL_INBOX_PILOT_UNTIL),target=env.SOCIAL_INBOX_PILOT_EVENT_KEY;
 if(e?.accountId!=="6a411e989d9472faae10a430"||e.platform!=="instagram"||e.channel!=="dm"||
    typeof context.text!=="string"||context.text.trim().toLowerCase()!=="hsk"||
    !Number.isSafeInteger(now)||!Number.isSafeInteger(until)||until<=now||until-now>15*60000||
    !Number.isSafeInteger(context.occurredAt)||context.occurredAt>now||now-context.occurredAt>15*60000||
    !/^[a-f0-9]{64}$/.test(target??""))return false;
 try{return (await eventIdentity(e,"pending:dm",env.SOCIAL_INBOX_EVENT_HMAC_SECRET)).id===target;}
 catch{return false;}
}
export function createSocialPolicyReader(env,{clock=Date.now}={}){
 return async function readPolicy(context,{stage,action}={}){
  const event=context?.event;
  const route=ROUTES.find(r=>r.accountId===event?.accountId&&r.platform===event?.platform&&r.language===event?.language);
  if(env?.SOCIAL_INBOX_EXECUTION_ENABLED!=="true"||!routeFor(route?.group,route?.accountId,route?.platform)||!id(context?.recipientId)||!integer(context?.occurredAt)||!["comment","dm"].includes(event?.channel)||!["draft","send","receipt",undefined].includes(stage))return null;
  try{
   const now=clock(),db=env.DB;
   if(!await pilotEventAllowed(env,context,now)||!integer(now)||context.occurredAt>now||now-context.occurredAt>=(event.channel==="dm"?23*3600000:72*3600000)||typeof context.text!=="string"||isSocialOptout(context.text))return null;
   const a=await db.prepare(`SELECT e.*,a.recovery_after_at AS active_cutover FROM social_inbox_release_evidence e
     JOIN social_inbox_account_control a ON a.account_id=e.account_id AND a.paused=0
     JOIN social_inbox_control g ON g.singleton=1 AND g.paused=0 WHERE e.account_id=?`).bind(event.accountId).first();
   if(!a||a.platform!==event.platform||a.credential_group!==route.group||!reference(a.evidence_ref)||!integer(a.verified_at)||!integer(a.valid_until)||a.verified_at>now||a.valid_until<=now||a.valid_until-a.verified_at>24*3600000||!integer(a.cutover_at)||a.cutover_at!==a.active_cutover||context.occurredAt<a.cutover_at||a.native_disabled!==1||a.other_senders_coordinated!==1)return null;
   // Owner-approved initial public rollout: only respond to an explicit NEW
   // HSK download request. Never attest that historical opt-out import is
   // complete. Existing recorded opt-outs, fresh history, manual pause, cutover,
   // permission and quota checks still apply. No reminders or unsolicited sends.
   const requestOnly=env.SOCIAL_INBOX_REQUEST_ONLY==="true";
   if(requestOnly&&context.text.trim().toLowerCase()!=="hsk")return null;
   if(a.optout_complete!==1&&!requestOnly)return null;
   const opt=await db.prepare("SELECT recipient_key FROM social_inbox_optout WHERE recipient_key=?").bind(await recipientPolicyKey(event,context.recipientId,env.SOCIAL_INBOX_EVENT_HMAC_SECRET)).first();
   if(opt)return null;
   const eligiblePrivateReply=event.channel==="comment"&&meta.has(event.platform)&&a.private_verified===1;
   const eligibleConversation=event.channel==="dm"&&meta.has(event.platform)&&a.dm_verified===1;
   const publicVerified=event.channel==="comment"&&a.public_verified===1;
   if(event.channel==="comment"&&!publicVerified||event.channel==="dm"&&!eligibleConversation)return null;
   if(action==="comment-private"&&!eligiblePrivateReply||action==="comment-public"&&!publicVerified||action==="conversation-reply"&&!eligibleConversation||action==="conversation-reminder")return null;
   const u=await db.prepare("SELECT month,sent,checked_at,complete,evidence_ref FROM social_inbox_usage_evidence WHERE singleton=1").bind().first();
   const month=new Date(now).toISOString().slice(0,7);
   const usage=u&&reference(u.evidence_ref)&&u.complete===1&&u.month===month&&integer(u.sent)&&u.sent>=0&&integer(u.checked_at)&&now>=u.checked_at&&now-u.checked_at<=300000?{verified:true,complete:true,month,sent:u.sent,checkedAt:new Date(u.checked_at).toISOString()}:null;
   // If private usage is unknown, do not silently change a private-first reply into a public reply.
   if((eligiblePrivateReply||eligibleConversation)&&!usage)return null;
   const ai=await db.prepare("SELECT proof_json,evidence_ref FROM social_inbox_ai_evidence WHERE singleton=1").bind().first();
   let aiProof;try{const p=JSON.parse(ai?.proof_json??"null");if(reference(ai?.evidence_ref)&&validateFreeProof(p,now))aiProof=p;}catch{}
   return {event,recipientId:context.recipientId,checkedAt:now,optedOut:false,link:OFFICIAL_LINKS.download,eligiblePrivateReply,eligibleConversation,usage,aiProof,
     gates:{enabled:true,accountVerified:true,nativeOverlapCleared:true,freshCandidate:true,writePermissionVerified:true,afterCutover:true,otherSendersCoordinated:true,publicBudgetVerified:publicVerified}};
  }catch{return null;}
 };
}
