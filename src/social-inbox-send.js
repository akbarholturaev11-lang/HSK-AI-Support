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
export async function eventIdentity(event,action,secret){
  const tuple=[event.accountId,event.subjectId,event.eventId];
  if(!tuple.every(validId))throw Error("invalid inbox event");
  return {scope:await digest(secret,["scope",...tuple]),id:await digest(secret,["action",...tuple,action])};
}
export async function sendOnce({event,action,message,key,attempt,fetcher=fetch}){
  if(![event?.accountId,event?.subjectId,event?.eventId].every(validId)||!validMessage(message)||typeof key!=="string"||!key.trim())return {status:"uncertain"};
  const {accountId,subjectId,eventId,platform}=event;
  const subject=encodeURIComponent(subjectId),id=encodeURIComponent(eventId);
  let path,body={accountId,message};
  const headers={Authorization:"Bearer "+key,"Content-Type":"application/json",Accept:"application/json"};
  if(action==="comment-private"&&meta.has(platform))path="comments/"+subject+"/"+id+"/private-reply";
  else if(action==="comment-public"&&publicPlatforms.has(platform)){path="comments/"+subject;body.commentId=eventId;}
  else if(["conversation-reply","conversation-reminder"].includes(action)&&meta.has(platform)&&validId(attempt)){path="conversations/"+subject+"/messages";headers["Idempotency-Key"]=attempt;}
  else return {status:"uncertain"};
  try{
    const r=await fetcher("https://zernio.com/api/v1/inbox/"+path,{method:"POST",headers,body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(12000)});
    if(!r.ok)return {status:"uncertain",rateLimited:r.status===429}; // no blind retry, even on 4xx
    const d=await r.json();
    if(action==="comment-private"&&d.status==="success"&&d.commentId===eventId&&d.platform===platform&&validId(d.messageId))return {status:"receipt-candidate",receiptId:d.messageId};
    if(action==="comment-public"&&d.success===true&&d.data?.isReply===true&&validId(d.data.commentId))return {status:"receipt-candidate",receiptId:d.data.commentId};
    if(action.startsWith("conversation-")&&d.success===true&&d.data?.conversationId===subjectId&&d.data.message===message&&validId(d.data.messageId))return {status:"receipt-candidate",receiptId:d.data.messageId};
    return {status:"uncertain"};
  }catch{return {status:"uncertain"};}
}
// Only server-side callbacks are accepted. No external user-supplied gates or raw provider results in output.
export async function executeReply({event,store,secret,key,refresh,verifyReceipt,fetcher=fetch,clock=Date.now,enabled=false}={}){
  if(enabled!==true||!store?.reserve||!store?.settle||typeof refresh!=="function"||typeof verifyReceipt!=="function"||
     !event||![event.accountId,event.subjectId,event.eventId].every(validId))return blocked("runtime-unverified");
  if(!publicPlatforms.has(event.platform)||!["comment","dm"].includes(event.channel)||typeof key!=="string"||!key.trim()||
     typeof secret!=="string"||encoder.encode(secret).length<32)return blocked("invalid-route");
  const sameEvent=e=>e?.accountId===event.accountId&&e.subjectId===event.subjectId&&e.eventId===event.eventId&&e.platform===event.platform&&e.channel===event.channel&&e.language===event.language;
  const base=await refresh(event);
  if(!sameEvent(base?.event)||base?.gates?.freshCandidate!==true)return blocked("fresh-context-unverified");
  const plan=planReply({...base.reply,language:event.language,platform:event.platform,channel:event.channel});
  if(!["private-then-public-draft","public-draft","dm-draft"].includes(plan.action))return {status:plan.action==="skip"?"skipped":"review"};
  async function step(action,message,receiptType,original){
    // Re-read exact candidate, cutover, permissions, aggregate usage and opt-out immediately before each reservation.
    const fresh=await refresh(event,{action,previous:original?.status});
    if(!sameEvent(fresh?.event)||fresh?.gates?.freshCandidate!==true)return blocked("fresh-context-unverified");
    // If inbound content changed after planning, do not send a stale answer.
    const again=planReply({...fresh.reply,language:event.language,platform:event.platform,channel:event.channel});
    if(JSON.stringify(again)!==JSON.stringify(plan))return blocked("draft-changed");
    const ids=await eventIdentity(event,action,secret);
    const r=await store.reserve({...ids,action,now:clock(),usage:fresh.usage,gates:fresh.gates,receiptType});
    if(r.status!=="reserved")return blocked("reservation-denied");
    // Once reserved, no retry. An exception, timeout or unconfirmed write consumes the reservation.
    const sent=await sendOnce({event,action,message,key,attempt:r.attempt,fetcher});
    let evidence=null;
    if(sent.status==="receipt-candidate"){
      try{evidence=await verifyReceipt({event,action,receiptId:sent.receiptId,message});}catch{}
    }
    const ok=evidence?.verified===true&&evidence.status==="verified-sent"&&evidence.receiptId===sent.receiptId&&sameEvent(evidence.event)&&evidence.action===action;
    const status=ok?"verified-sent":"uncertain";
    const receiptDigest=ok?await digest(secret,["receipt",event.accountId,action,sent.receiptId]):undefined;
    const settled=await store.settle({id:ids.id,attempt:r.attempt,status,verified:ok,receiptDigest});
    if(settled.status!==status)return {status:"uncertain"};
    return {status,warning:r.warning===true,rateLimited:sent.rateLimited===true,...(ok?{receiptId:sent.receiptId}:{})};
  }
  if(plan.action==="private-then-public-draft"){
    const priv=await step("comment-private",plan.privateMessage);
    if(priv.status!=="verified-sent")return {status:priv.status,privateStatus:priv.status,publicStatus:"not-attempted",rateLimited:priv.rateLimited===true};
    const msg=choosePublicAfterPrivate(plan,priv);
    if(!msg)return {status:"uncertain",publicStatus:"not-attempted"};
    const pub=await step("comment-public",msg,"private-ack",priv);
    return {status:pub.status,privateStatus:"verified-sent",publicStatus:pub.status,warning:priv.warning===true,rateLimited:pub.rateLimited===true};
  }
  const r=await step(plan.action==="dm-draft"?"conversation-reply":"comment-public",plan.message,plan.action==="public-draft"?"ordinary-public":undefined);
  return {status:r.status,warning:r.warning===true,rateLimited:r.rateLimited===true};
}
