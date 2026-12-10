// Independent V2 GET receipt verifier; no writes or logging. Missing evidence is uncertain.
import {matchesCommentId} from "./social-inbox-send.js";
const meta=new Set(["instagram","facebook"]);
const id=x=>typeof x==="string"&&x.length>0&&x.length<=2048&&x!=="."&&x!==".."&&!/[\x00-\x1f]/.test(x);
const sentStatuses=new Set(["sent","delivered","read","played"]);
const uncertain=()=>({status:"uncertain",verified:false});
const scope=(x,e)=>x?.accountId===e.accountId&&x.platform===e.platform;
const date=x=>typeof x==="string"?Date.parse(x):NaN;
export async function verifyV2Receipt({event,action,receiptId,message,key,attemptStartedAt,now=Date.now(),fetcher=fetch,recipientId,conversationId}={}){
  if(!event||![event.accountId,event.subjectId,event.eventId,receiptId].every(id)||typeof message!=="string"||!message.trim()||typeof key!=="string"||!key.trim()||!Number.isSafeInteger(attemptStartedAt)||!Number.isSafeInteger(now)||now<attemptStartedAt||now-attemptStartedAt>15*60000)return uncertain();
  const recent=t=>Number.isFinite(date(t))&&date(t)>=attemptStartedAt-5000&&date(t)<=now+5000;
  let requests=0;
  async function get(path,q={}){
    if(++requests>4)throw Error("receipt read budget");
    const u=new URL("https://api.zernio.com/v2"+path);
    for(const [k,v] of Object.entries(q))u.searchParams.set(k,String(v));
    const r=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});
    if(!r.ok)throw Error("receipt read unavailable");
    return r.json();
  }
  async function find(path,q,check,predicate,{exactOnly=false}={}){
    const cursors=new Set(),ids=new Set();let cursor,match=null;
    for(let i=0;i<3;i++){
      const d=await get(path,{...q,limit:100,...(cursor?{cursor}:{})});
      if(!Array.isArray(d?.data)||d.data.length>100||typeof d.pagination?.hasMore!=="boolean"||!check(d))return null;
      for(const row of d.data){
        if(!id(row.id)||ids.has(row.id))return null;
        ids.add(row.id);
        if(row.id===receiptId){if(!predicate(row))return null;match=row;}
      }
      if(!d.pagination.hasMore)return d.pagination.nextCursor===null?match:null;
      cursor=d.pagination.nextCursor;
      if(!id(cursor)||cursors.has(cursor))return null;
      cursors.add(cursor);
      // An exact scoped outgoing receipt is positive proof; older unrelated messages are not needed.
      if(exactOnly&&match)return match;
    }
    return null; // bounded incomplete coverage never proves success
  }
  try{
    let found;
    if(action==="comment-public"&&event.channel==="comment"&&matchesCommentId(event.providerCommentId,event)){
      // Parent query and composite reply ID both bind the exact account/post/comment.
      const replyParts=receiptId.split(":").map(decodeURIComponent);
      if(replyParts.length!==3||replyParts[0]!==event.accountId||replyParts[1]!==event.subjectId||!id(replyParts[2])||replyParts[2]===event.eventId)return uncertain();
      found=await find("/comments",{accountId:event.accountId,postId:event.subjectId,parentCommentId:event.providerCommentId},
        d=>d.meta?.platform===event.platform&&d.meta.postId===event.subjectId&&!d.meta.adId&&d.parentComment?.id===event.providerCommentId&&d.data.every(x=>x.platform===event.platform),
        r=>r.from?.isOwner===true&&r.platformCommentId===replyParts[2]&&(r.parentId===event.providerCommentId||r.parentId===event.eventId)&&r.isHidden===false&&r.message===message&&recent(r.createdTime));
    }else if(meta.has(event.platform)&&((event.channel==="dm"&&["conversation-reply","conversation-reminder"].includes(action))||(event.channel==="comment"&&action==="comment-private"&&matchesCommentId(event.providerCommentId,event)))){
      // Private comment receipt has no conversation ID: require independently resolved conversation
      // and comment author ID from authenticated fresh context, never infer from username.
      const cid=event.channel==="dm"?event.subjectId:conversationId;
      if(!id(cid)||!id(recipientId))return uncertain();
      const c=await get("/conversations/"+encodeURIComponent(cid));
      if(!scope(c,event)||c.id!==cid||c.participantId!==recipientId||c.status!=="active")return uncertain();
      found=await find("/conversations/"+encodeURIComponent(cid)+"/messages",{sort:"sent-desc"},
        d=>d.sortApplied==="sent-desc"&&d.data.every(r=>scope(r,event)&&r.conversationId===cid),
        r=>r.direction==="outgoing"&&r.message===message&&r.isDeleted!==true&&!r.contentNotRetained&&!r.deliveryError&&!r.attachments?.length&&sentStatuses.has(r.deliveryStatus)&&recent(r.createdAt),{exactOnly:true});
    }else return uncertain();
    return found?{status:"verified-sent",verified:true,event,action,receiptId}:uncertain();
  }catch{return uncertain();}
}
