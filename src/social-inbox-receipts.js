// Independent V2 GET receipt verifier; no writes or logging. Missing evidence is uncertain.
import {matchesCommentId} from "./social-inbox-send.js";
const meta=new Set(["instagram","facebook"]);
const id=x=>typeof x==="string"&&x.length>0&&x.length<=2048&&x!=="."&&x!==".."&&!/[\x00-\x1f]/.test(x);
const sentStatuses=new Set(["sent","delivered","read","played"]);
const uncertain=()=>({status:"uncertain",verified:false});
const scope=(x,e)=>x?.accountId===e.accountId&&x.platform===e.platform;
const date=x=>typeof x==="string"?Date.parse(x):NaN;
export async function verifyV2Receipt({event,action,receiptId,message,key,attemptStartedAt,now=Date.now(),fetcher=fetch,recipientId,conversationId}={}){
  const unidentified=receiptId===undefined&&action==="comment-public"&&event?.channel==="comment"&&["tiktok","youtube"].includes(event.platform);
  if(!event||![event.accountId,event.subjectId,event.eventId].every(id)||(!unidentified&&!id(receiptId))||typeof message!=="string"||!message.trim()||typeof key!=="string"||!key.trim()||!Number.isSafeInteger(attemptStartedAt)||!Number.isSafeInteger(now)||now<attemptStartedAt||now-attemptStartedAt>15*60000)return uncertain();
  const recent=t=>Number.isFinite(date(t))&&date(t)>=attemptStartedAt-5000&&date(t)<=now+5000;
  let requests=0,rateLimited=false;
  async function get(path,q={}){
    if(++requests>4)throw Error("receipt read budget");
    const u=new URL("https://api.zernio.com/v2"+path);
    for(const [k,v] of Object.entries(q))u.searchParams.set(k,String(v));
    const r=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});
    if(r.status===429)rateLimited=true;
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
    if(unidentified){
      if(!matchesCommentId(event.providerCommentId,event))return uncertain();
      // V1 acknowledgement can lack a reply ID; prove the exact nested owner
      // reply from a separately authenticated full post read. Never POST here.
      let cursor,rows=[],seen=new Set(),cursors=new Set();
      const path="/v1/inbox/comments/"+encodeURIComponent(event.subjectId);
      for(let i=0;i<3;i++){
        const u=new URL("https://api.zernio.com"+path);
        u.searchParams.set("accountId",event.accountId);u.searchParams.set("limit","50");
        if(cursor)u.searchParams.set("cursor",cursor);
        const res=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});
        if(!res.ok)return uncertain();
        const d=await res.json(),p=d.pagination;
        if(d.meta?.accountId!==event.accountId||d.meta?.postId!==event.subjectId||d.meta?.platform!==event.platform||d.meta?.adId||!Array.isArray(d.comments)||d.comments.length>50||typeof p?.hasMore!=="boolean")return uncertain();
        for(const row of d.comments){
          if(!id(row.id)||seen.has(row.id)||row.platform!==event.platform)return uncertain();
          seen.add(row.id);rows.push(row);
        }
        if(p.hasMore===false){
          const candidates=[];
          const visited=new Set();let ambiguous=false;
          function visit(row,parent){
            if(!id(row?.id)||row.platform!==event.platform||parent&&row.parentId!==parent.id)return;
            if(visited.has(row.id)){ambiguous=true;return;}visited.add(row.id);
            if(row.id===event.eventId)candidates.push(row);
            if(Array.isArray(row.replies))for(const child of row.replies)visit(child,row);
          }
          for(const row of rows)visit(row,null);
          if(ambiguous||candidates.length!==1)return uncertain();
          const parent=candidates[0];
          if(!Array.isArray(parent.replies)||!Number.isSafeInteger(parent.replyCount)||parent.replyCount<parent.replies.length)return uncertain();
          const matches=parent.replies.filter(x=>id(x.id)&&x.id!==event.eventId&&x.from?.isOwner===true&&x.isHidden!==true&&(!x.platform||x.platform===event.platform)&&(!x.parentId||x.parentId===event.eventId)&&(!parent.parentId||x.parentId===event.eventId)&&x.message===message&&recent(x.createdTime));
          if(matches.length!==1||new Set(parent.replies.map(x=>x.id)).size!==parent.replies.length)return uncertain();
          const actual=[event.accountId,event.subjectId,matches[0].id].map(encodeURIComponent).join(":");
          return {status:"verified-sent",verified:true,event,action,receiptId:actual};
        }
        cursor=p.cursor;if(!id(cursor)||cursors.has(cursor))return uncertain();cursors.add(cursor);
      }
      return uncertain();
    }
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
      const positive=r=>r.direction==="outgoing"&&r.message===message&&r.isDeleted!==true&&!r.contentNotRetained&&!r.deliveryError&&!r.attachments?.length&&sentStatuses.has(r.deliveryStatus)&&recent(r.createdAt);
      // The exact scoped V2 conversation was verified above. V1 exposes the
      // independently observed live Meta message ledger with a different envelope.
      // Read only: never repeat a POST or treat absent delivery status as success.
      try{found=await find("/conversations/"+encodeURIComponent(cid)+"/messages",{sort:"sent-desc"},
        d=>d.sortApplied==="sent-desc"&&d.data.every(r=>scope(r,event)&&r.conversationId===cid),positive,{exactOnly:true});}catch{}
      if(!found&&!rateLimited){
        const u=new URL("https://api.zernio.com/v1/inbox/conversations/"+encodeURIComponent(cid)+"/messages");
        u.searchParams.set("accountId",event.accountId);u.searchParams.set("sortOrder","desc");u.searchParams.set("limit","100");
        const response=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});
        if(response.ok){
          const d=await response.json(),rows=d?.messages;
          if(Array.isArray(rows)&&rows.length<=100&&rows.every(r=>id(r.id)&&scope(r,event)&&r.conversationId===cid)&&new Set(rows.map(r=>r.id)).size===rows.length){
            const exact=rows.filter(r=>r.id===receiptId);
            if(exact.length===1&&positive(exact[0]))found=exact[0];
          }
        }
      }
    }else return uncertain();
    return found?{status:"verified-sent",verified:true,event,action,receiptId}:uncertain();
  }catch{return uncertain();}
}
