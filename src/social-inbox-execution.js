import {inspectAckRecovery,prepareAckRecovery,hskCommentCopy} from "./social-inbox-ack-recovery.js";
import {resolvePrivateConversation} from "./social-inbox-conversation-resolver.js";
// Single staged composition of exact GET -> Support draft -> D1 reserve -> V2 send -> independent receipt.
// This module has no public route, no env-based attestation shortcut and no live policy reader.
// Only a trusted server integration may supply the proof reader and active lease check.
import {readExact} from "./social-inbox-exact-read.js";
import {draftSocialReply} from "./social-inbox-ai.js";
import {planSupportDraft} from "./social-inbox-intent.js";
import {executeReply} from "./social-inbox-send.js";
import {createInboxStore} from "./social-inbox-store.js";
import {verifyV2Receipt,scheduleReceiptRecheck} from "./social-inbox-receipts.js";
import {createHumanControl,socialThreadKey} from "./social-inbox-human.js";
import {routeFor} from "./social-inbox-routes.js";
import {persistSocialOptout,recipientPolicyKey} from "./social-inbox-policy.js";
const block=reason=>({status:"blocked",reason});
const meta=new Set(["instagram","facebook"]);
const sameEvent=(a,b)=>!!a&&!!b&&["accountId","platform","language","channel","subjectId","eventId","providerCommentId"].every(k=>a[k]===b[k]);
const allGates=["enabled","accountVerified","nativeOverlapCleared","freshCandidate","writePermissionVerified","afterCutover","otherSendersCoordinated"];
function proofValid(p,context,now){
  return !!p&&sameEvent(p.event,context.event)&&p.recipientId===context.recipientId&&p.optedOut===false&&
    Number.isSafeInteger(p.checkedAt)&&now>=p.checkedAt&&now-p.checkedAt<=30000&&
    allGates.every(k=>p.gates?.[k]===true);
}
export async function executeExactCandidate(env,{route,locator,key,initial,readPolicy,leaseActive,fetcher=fetch,clock=Date.now,draftCache}={}){
  if(env?.SOCIAL_INBOX_EXECUTION_ENABLED!=="true"||env.SOCIAL_INBOX_EXACT_READ_ENABLED!=="true"||
     env.SOCIAL_INBOX_HUMAN_CONTROL_ENABLED!=="true"||typeof readPolicy!=="function"||typeof leaseActive!=="function"||
     !routeFor(route?.group,route?.accountId,route?.platform)||typeof key!=="string"||!key.trim())return block("execution-unverified");
  if(!["comment","dm"].includes(locator?.kind)||initial?.status!=="exact-candidate")return block("exact-candidate-required");
  const context=initial.context,event=context?.event,secret=env.SOCIAL_INBOX_EVENT_HMAC_SECRET;
  if(!event||event.accountId!==route.accountId||event.platform!==route.platform||event.language!==route.language||
     event.subjectId!==locator.subjectId||event.eventId!==locator.eventId||event.channel!==locator.kind||
     typeof context.recipientId!=="string"||!context.recipientId.trim())return block("context-scope");
  try{
    if(!await leaseActive())return block("lease-expired");
    const account=await env.DB.prepare("SELECT paused FROM social_inbox_account_control WHERE account_id=?").bind(event.accountId).first();
    if(account?.paused!==0)return block("account-paused");
    const thread=await socialThreadKey(event,secret),control=createHumanControl(env.DB);
    const paused=async observation=>Number.isSafeInteger(observation?.humanAt)?(await control.observeHuman(thread,observation.humanAt)).paused:(await control.state(thread)).paused;
    if(await paused(initial))return block("human-paused");
    const p=await readPolicy(context,{stage:"draft"});
    if(!proofValid(p,context,clock()))return block("policy-unverified");
    if(event.channel==="dm"&&(!meta.has(event.platform)||p.eligibleConversation!==true))return block("conversation-ineligible");
    const recovery=await inspectAckRecovery(env.DB,context,secret,clock());
    if(!["new","recover","recover-fallback","recover-neutral"].includes(recovery.status))return block("prior-"+recovery.status);
    let draft=null;
    if(recovery.status==="new"){
      try{draft=draftCache?await draftCache.get(context,p):null;}catch{return {...block("draft-cache-unavailable"),retryRead:true};}
      if(!draft){
        draft=await draftSocialReply(env,{context,link:p.link,proof:p.aiProof,now:clock(),secret,eligiblePrivateReply:p.eligiblePrivateReply===true,eligibleConversation:p.eligibleConversation===true});
        if(draftCache&&["ai-draft","self-service-draft"].includes(draft.status)){
          try{await draftCache.put(context,p,draft);}catch{return {...block("draft-cache-unavailable"),retryRead:true};}
        }
      }
    }
    const operatorNotification=draft?.operatorNotification;
    if(draft?.status==="review")return block(draft.draftFailure??draft.reason??"draft-review");
    const safe=(r)=>({status:r.status,...(r.reason?{reason:r.reason}:{}),...(r.privateStatus?{privateStatus:r.privateStatus}:{}),...(r.publicStatus?{publicStatus:r.publicStatus}:{}),...(r.rateLimited?{rateLimited:true}:{}),...(r.warning?{warning:true}:{}),...(operatorNotification?{operatorNotification}: {})});
    // Identical keyword policy on every registered account; platform capability
    // and fresh permission gates still decide which actions can be sent.
    const copy=hskCommentCopy(context);
    const plan=(reply)=>{
      if(recovery.status==="recover")return {action:"recover-private-ack",message:recovery.message};
      if(recovery.status==="recover-fallback")return {action:"recover-private-fallback",message:recovery.message};
      if(recovery.status==="recover-neutral")return {action:"recover-private-neutral",message:recovery.message};
      const base=planSupportDraft({...reply,draft,platform:event.platform,channel:event.channel});
      if(!copy)return base;
      if(base.action==="private-then-public-draft")return {...base,hskKeyword:true,publicAfterVerifiedPrivate:copy.ack,publicDefinitiveFallback:copy.failure,publicFallback:copy.public};
      if(base.action==="public-draft"&&reply.eligiblePrivateReply!==true)return {...base,message:meta.has(event.platform)?copy.failure:copy.public};
      return base;
    };
    const planned=plan({text:context.text,link:p.link,eligiblePrivateReply:p.eligiblePrivateReply===true,eligibleConversation:p.eligibleConversation===true});
    if(!["private-then-public-draft","public-draft","dm-draft","recover-private-ack","recover-private-fallback","recover-private-neutral"].includes(planned.action))return safe(block("no-safe-plan"));
    if(planned.action==="private-then-public-draft"&&!await prepareAckRecovery(env.DB,context,secret,draft.language,clock()))return safe(block("recovery-state-unavailable"));
    // Re-read the exact source before each action. Never call the AI again to compare plans.
    let retryMs=0,privateReceiptPolicyValid=false,privateReceiptPolicyDenied=false;
    // Observe 429 on every transport stage, including POST, recipient resolver
    // and receipt GET. Preserve uncertainty; never retry a reserved write.
    const trackedFetch=async(...args)=>{
      const response=await fetcher(...args);
      if(response.status===429){
        const h=response.headers?.get?.("Retry-After");
        const n=h&&(/^\d+$/.test(h)?Number(h)*1000:Date.parse(h)-clock());
        retryMs=Math.max(retryMs,Number.isFinite(n)?Math.max(300000,Math.min(n,86400000)):300000);
      }
      return response;
    };
    const refresh=async(e,{action,previous}={})=>{
      if(!sameEvent(e,event)||!await leaseActive())return null;
      const fresh=await readExact({route,locator,key,now:clock(),fetcher:trackedFetch,observeHuman:true,debounce:env.SOCIAL_INBOX_DEBOUNCE_ENABLED==="true"});
      if(fresh.optoutRecipient)await persistSocialOptout(env,route,fresh.optoutRecipient);
      if(fresh.status==="rate-limited")retryMs=Math.max(retryMs,fresh.retryMs??300000);
      if(fresh.status!=="exact-candidate"||!sameEvent(fresh.context.event,event)||fresh.context.recipientId!==context.recipientId||
         fresh.context.text!==context.text||JSON.stringify(fresh.context.history)!==JSON.stringify(context.history)||await paused(fresh))return null;
      const policy=await readPolicy(fresh.context,{stage:"send",action,previous});
      if(!proofValid(policy,fresh.context,clock())||!await leaseActive())return null;
      return {event,gates:policy.gates,usage:policy.usage,reply:{text:fresh.context.text,link:policy.link,eligiblePrivateReply:policy.eligiblePrivateReply===true,eligibleConversation:policy.eligibleConversation===true}};
    };
    // Receipt is independently read. Private comment conversation ID must come from a fresh trusted resolver.
    let verifiedConversationId;
    const verifyReceipt=async args=>{
      let conversationId;
      if(args.action==="comment-private"){
        const receiptPolicy=await readPolicy(context,{stage:"receipt",action:args.action,receiptId:args.receiptId});
        if(!proofValid(receiptPolicy,context,clock())||!await leaseActive()){privateReceiptPolicyDenied=true;return null;}
        privateReceiptPolicyValid=true;
        conversationId=receiptPolicy.conversationVerified===true?receiptPolicy.conversationId:
          await resolvePrivateConversation({event,recipientId:context.recipientId,key,fetcher:trackedFetch});
        if(!conversationId||!await leaseActive())return null;
        verifiedConversationId=conversationId;
      }
      return verifyV2Receipt({...args,key,fetcher:trackedFetch,recipientId:context.recipientId,conversationId,now:clock()});
    };
    const recipientKey=await recipientPolicyKey(event,context.recipientId,secret);
    const result=await executeReply({event,recipientKey,store:createInboxStore(env.DB,{requireThreadControl:true,requireAccountControl:true,requireRecipientControl:true}),secret,key,refresh,planFor:plan,verifyReceipt,deferReceipt:args=>scheduleReceiptRecheck(env,{...args,recipientId:context.recipientId,conversationId:verifiedConversationId,now:clock()}),fetcher:trackedFetch,clock,enabled:true,leaseActive,canPublicFallback:priv=>retryMs===0&&!privateReceiptPolicyDenied&&(!!copy||privateReceiptPolicyValid||(event.platform==="facebook"&&priv.accepted===false))});
    // Requeue a proven private outcome only when the public action was not reserved.
    const pendingAck=["verified-sent","definitive-not-sent","uncertain"].includes(result.privateStatus)&&result.publicStatus!=="verified-sent"&&["recover","recover-fallback","recover-neutral"].includes((await inspectAckRecovery(env.DB,context,secret,clock())).status);
    const retryRead=!pendingAck&&result.status==="blocked"&&["fresh-context-unverified","draft-changed"].includes(result.reason)&&result.privateStatus!=="verified-sent";
    return {...safe(result),...(pendingAck?{pendingAck:true}:{}),...(retryRead?{retryRead:true,retryMs}:{}),...(retryMs>0?{retryMs}:{})};
  }catch{return block("execution-unavailable");}
}
