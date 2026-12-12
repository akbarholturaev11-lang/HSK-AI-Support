import {socialThreadKey} from "./social-inbox-human.js";
// Worker-compatible transport + durable execution. Not exposed by HTTP or cron.
// The caller must be trusted server code supplying fresh account/candidate evidence and verified readback.
import {planReply,choosePublicAfterPrivate} from "./social-inbox-intent.js";
const meta=new Set(["instagram","facebook"]);
const publicPlatforms=new Set(["instagram","facebook","tiktok","threads","youtube"]);
const validId=x=>typeof x==="string"&&x.length>0&&x.length<=512&&x!=="."&&x!==".."&&!/[\u0000-\u001f]/u.test(x);
const validMessage=x=>typeof x==="string"&&x.trim().length>0&&x.length<=1000;
const hex=b=>Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,"0")).join("");
const blocked=reason=>({status:"blocked",reason});
const encoder=new TextEncoder();
async function digest(secret,parts){
  if(typeof secret!=="string"||encoder.encode(secret).length<32)throw Error("invalid inbox identity configuration");
  const key=await crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return hex(await crypto.subtle.sign("HMAC",key,encoder.encode(JSON.stringify(parts))));
}
export async function receiptDigestFor(event,action,receiptId,secret){return digest(secret,["receipt",event.accountId,action,receiptId]);}
export async function eventIdentity(event,action,secret){
  const tuple=[event.accountId,event.subjectId,event.eventId];
  if(!tuple.every(validId))throw Error("invalid inbox event");
  return {scope:await digest(secret,["scope",...tuple]),id:await digest(secret,["action",...tuple,action])};
}
// V2 composite ID must be the exact ID returned by a scoped authenticated comment read.
// Decode the three components for binding verification; encode the entire original ID for the URL.
export function matchesCommentId(id,event){
  if(typeof id!=="string"||id.length>2048)return false;
  try{const a=id.split(":").map(decodeURIComponent);return a.length===3&&a[0]===event.accountId&&a[1]===event.subjectId&&a[2]===event.eventId;}catch{return false;}
}
function matchesReplyId(id,event){
  if(typeof id!=="string"||id.length>2048)return false;
  try{const a=id.split(":").map(decodeURIComponent);return a.length===3&&a[0]===event.accountId&&a[1]===event.subjectId&&validId(a[2])&&a[2]!==event.eventId;}catch{return false;}
}
export async function sendOnce({event,action,message,key,attempt,fetcher=fetch,hskKeyword=false}={}){
  if(![event?.accountId,event?.subjectId,event?.eventId].every(validId)||!validMessage(message)||typeof key!=="string"||!key.trim()||!validId(attempt))return {status:"uncertain"};
  const {subjectId,platform,channel}=event;
  let path,body,status,version="v2";
  if(channel==="comment"&&matchesCommentId(event.providerCommentId,event)){
    const id=encodeURIComponent(event.providerCommentId);
    if(action==="comment-private"&&meta.has(platform)){path="/comments/"+id+"/private-replies";body={text:message};status=201;}
    else if(action==="comment-public"&&["tiktok","youtube"].includes(platform)){
      // Select the live-tested V1 write route before the only POST.
      // Never switch endpoints after an uncertain write.
      version="v1";path="/inbox/comments/"+encodeURIComponent(subjectId);
      body={accountId:event.accountId,commentId:event.eventId,message};status=200;
    }else if(action==="comment-public"&&publicPlatforms.has(platform)){path="/comments/"+id+"/replies";body={text:message};status=201;}
  }else if(channel==="dm"&&["conversation-reply","conversation-reminder"].includes(action)&&meta.has(platform)){
    path="/messages";body={conversationId:subjectId,message};status=200;
  }
  if(!path)return {status:"uncertain"};
  const headers={Authorization:"Bearer "+key,"Content-Type":"application/json",Accept:"application/json","Idempotency-Key":attempt};
  try{
    const r=await fetcher("https://api.zernio.com/"+version+path,{method:"POST",headers,body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(12000)});
    // A provider may return either 200 or 201 for a successful write.
    // The response still has to match the exact action and pass independent readback.
    if(!r.ok||![200,201].includes(r.status)){
      // Never infer failure from generic HTTP errors. Only explicit provider
      // non-send or documented Instagram refusal; real V2 envelope remains a live gate.
      if(hskKeyword===true&&meta.has(platform)&&action==="comment-private"&&r.status===400){
        const d=await r.json();
        const details=d?.details;
        if(details?.privateReplyConsumed!==true&&details?.privateReplyOutcome!=="unknown"&&
          (details?.privateReplyOutcome==="not_sent"||(platform==="instagram"&&[2534025,2534066].includes(d?.platformError?.error_subcode))))
          return {status:"definitive-not-sent"};
      }
      return {status:"uncertain",rateLimited:r.status===429};
    }
    if(version==="v1")return {status:"receipt-unidentified"};
    const d=await r.json();
    if(action==="comment-private"&&d.platform===platform&&validId(d.messageId))return {status:"receipt-candidate",receiptId:d.messageId};
    if(action==="comment-public"&&d.platform===platform&&d.isReply===true&&matchesReplyId(d.id,event)&&validId(d.platformCommentId)&&matchesCommentId(d.id,{...event,eventId:d.platformCommentId}))return {status:"receipt-candidate",receiptId:d.id};
    if(action.startsWith("conversation-")&&d.conversationId===subjectId&&!d.partialFailure&&validId(d.messageId)&&(!d.messageIds||(Array.isArray(d.messageIds)&&d.messageIds.length===1&&d.messageIds[0]===d.messageId)))return {status:"receipt-candidate",receiptId:d.messageId};
    return {status:"uncertain"};
  }catch{return {status:"uncertain"};}
}
// Only server-side callbacks are accepted. No external user-supplied gates or raw provider results in output.
export async function executeReply({event,recipientKey,store,secret,key,refresh,verifyReceipt,planFor=reply=>planReply(reply),fetcher=fetch,clock=Date.now,enabled=false,leaseActive=async()=>true,canPublicFallback=()=>false,deferReceipt=async()=>false}={}){
  if(enabled!==true||!store?.reserve||!store?.settle||typeof refresh!=="function"||typeof verifyReceipt!=="function"||typeof planFor!=="function"||
     !event||![event.accountId,event.subjectId,event.eventId].every(validId))return blocked("runtime-unverified");
  if(!publicPlatforms.has(event.platform)||!["comment","dm"].includes(event.channel)||typeof key!=="string"||!key.trim()||
     typeof secret!=="string"||encoder.encode(secret).length<32)return blocked("invalid-route");
  if(event.channel==="comment"&&!matchesCommentId(event.providerCommentId,event))return blocked("comment-binding-unverified");
  const sameEvent=e=>e?.accountId===event.accountId&&e.subjectId===event.subjectId&&e.eventId===event.eventId&&e.platform===event.platform&&e.channel===event.channel&&e.language===event.language&&e.providerCommentId===event.providerCommentId;
  const base=await refresh(event);
  if(!sameEvent(base?.event)||base?.gates?.freshCandidate!==true)return blocked("fresh-context-unverified");
  const plan=planFor({...base.reply,language:event.language,platform:event.platform,channel:event.channel});
  if(!["private-then-public-draft","public-draft","dm-draft","recover-private-ack","recover-private-fallback","recover-private-neutral"].includes(plan.action))return {status:plan.action==="skip"?"skipped":"review"};
  async function step(action,message,receiptType,original){
    // Re-read exact candidate, cutover, permissions, aggregate usage and opt-out immediately before each reservation.
    const fresh=await refresh(event,{action,previous:original?.status});
    if(!sameEvent(fresh?.event)||fresh?.gates?.freshCandidate!==true)return blocked("fresh-context-unverified");
    // If inbound content changed after planning, do not send a stale answer.
    const again=planFor({...fresh.reply,language:event.language,platform:event.platform,channel:event.channel});
    if(JSON.stringify(again)!==JSON.stringify(plan))return blocked("draft-changed");
    const ids=await eventIdentity(event,action,secret);
    const threadKey=await socialThreadKey(event,secret);
    if(!await leaseActive())return blocked("lease-expired-before-reservation");
    const attemptStartedAt=clock();
    const r=await store.reserve({...ids,action,now:attemptStartedAt,usage:fresh.usage,gates:fresh.gates,receiptType,threadKey,accountId:event.accountId,recipientKey});
    if(r.status!=="reserved")return blocked("reservation-denied");
    // No HTTP POST if the caller lost its claim while reserving. Keep the reservation consumed.
    if(!await leaseActive()||(typeof store.canSend==="function"&&!await store.canSend({id:ids.id,attempt:r.attempt,threadKey,accountId:event.accountId,recipientKey}))||!await leaseActive()){
      await store.settle({id:ids.id,attempt:r.attempt,status:"definitive-not-sent",verified:true});
      return blocked("control-or-lease-before-post");
    }
    // Once reserved, no retry. An exception, timeout or unconfirmed write consumes the reservation.
    const sent=await sendOnce({event,action,message,key,attempt:r.attempt,fetcher,hskKeyword:plan.hskKeyword===true});
    let evidence=null;
    if(["receipt-candidate","receipt-unidentified"].includes(sent.status)){
      try{evidence=await verifyReceipt({event,action,receiptId:sent.receiptId,message,attemptStartedAt});}catch{}
    }
    const confirmedId=evidence?.receiptId;
    const unidentified=sent.status==="receipt-unidentified"&&action==="comment-public"&&["tiktok","youtube"].includes(event.platform);
    const ok=evidence?.verified===true&&evidence.status==="verified-sent"&&(unidentified?matchesReplyId(confirmedId,event):confirmedId===sent.receiptId)&&sameEvent(evidence.event)&&evidence.action===action;
    const status=ok?"verified-sent":sent.status==="definitive-not-sent"?"definitive-not-sent":"uncertain";
    const receiptDigest=ok?await receiptDigestFor(event,action,confirmedId,secret):undefined;
    const settled=await store.settle({id:ids.id,attempt:r.attempt,status,verified:ok||status==="definitive-not-sent",receiptDigest});
    if(settled.status!==status)return {status:"uncertain"};
    // Accepted but unconfirmed: schedule a GET-only check, never another POST.
    if(status==="uncertain"&&["receipt-candidate","receipt-unidentified"].includes(sent.status)){
      try{await deferReceipt({event,action,receiptId:sent.receiptId,message,attemptStartedAt,id:ids.id,attempt:r.attempt});}catch{}
    }
    return {status,warning:r.warning===true,rateLimited:sent.rateLimited===true,accepted:sent.status==="receipt-candidate",...(ok?{receiptId:confirmedId}:{})};
  }
  if(["recover-private-ack","recover-private-fallback","recover-private-neutral"].includes(plan.action)){
    if(event.channel!=="comment"||!meta.has(event.platform))return blocked("invalid-recovery");
    const failure=plan.action==="recover-private-fallback",neutral=plan.action==="recover-private-neutral";
    const pub=await step("comment-public",plan.message,neutral?"ordinary-public":failure?"private-fallback":"private-ack");
    return {status:pub.status,privateStatus:neutral?"uncertain":failure?"definitive-not-sent":"verified-sent",publicStatus:pub.status,rateLimited:pub.rateLimited===true};
  }
  if(plan.action==="private-then-public-draft"){
    const priv=await step("comment-private",plan.privateMessage);
    if(priv.status!=="verified-sent"){
      if(priv.status==="definitive-not-sent"&&plan.hskKeyword===true&&validMessage(plan.publicDefinitiveFallback)){
        const pub=await step("comment-public",plan.publicDefinitiveFallback,"private-fallback",priv);
        return {status:pub.status,privateStatus:priv.status,publicStatus:pub.status,warning:priv.warning===true,rateLimited:pub.rateLimited===true};
      }
      // A scoped provider acceptance without independent delivery proof is not
      // grounds for "DM sent". A neutral public reply is a different, deduped
      // action, with fresh policy and no additional private send.
      if(priv.status==="uncertain"&&(plan.hskKeyword===true||priv.accepted||event.platform==="facebook")&&!priv.rateLimited&&canPublicFallback(priv)&&validMessage(plan.publicFallback)){
        const pub=await step("comment-public",plan.publicFallback,"ordinary-public",priv);
        return {status:pub.status,privateStatus:priv.status,publicStatus:pub.status,warning:priv.warning===true,rateLimited:pub.rateLimited===true};
      }
      return {status:priv.status,reason:priv.reason,privateStatus:priv.status,publicStatus:"not-attempted",warning:priv.warning===true,rateLimited:priv.rateLimited===true};
    }
    const msg=choosePublicAfterPrivate(plan,priv);
    if(!msg)return {status:"uncertain",publicStatus:"not-attempted"};
    const pub=await step("comment-public",msg,"private-ack",priv);
    return {status:pub.status,privateStatus:"verified-sent",publicStatus:pub.status,warning:priv.warning===true,rateLimited:pub.rateLimited===true};
  }
  const r=await step(plan.action==="dm-draft"?"conversation-reply":"comment-public",plan.message,plan.action==="public-draft"?"ordinary-public":undefined);
  return {status:r.status,reason:r.reason,warning:r.warning===true,rateLimited:r.rateLimited===true};
}
