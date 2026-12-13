import {safeSocialHistory,latestHumanAt} from "./social-inbox-human.js";
// Exact event -> fresh V2 resource -> in-memory candidate. GET only.
import {matchesCommentId} from "./social-inbox-send.js";
import {OWN_COMMENT_HANDLES} from "./social-inbox-routes.js";
import {classify} from "./social-inbox-intent.js";
import {isSocialOptout} from "./social-inbox-policy.js";
import {SOCIAL_DM_QUIET_MS} from "./social-inbox-pending.js";
const valid=x=>typeof x==="string"&&x.length>0&&x.length<=2048&&x!=="."&&x!==".."&&!/[\x00-\x1f]/.test(x);
const time=x=>typeof x==="string"?Date.parse(x):NaN;
const scoped=(x,r)=>x?.accountId===r.accountId&&x.platform===r.platform;
// Only traverse children whose authenticated composite ID and explicit parent
// agree with the same owned post. No inference from display names or text.
export function scopedCommentRows(rows,event){
  const found=[],seen=new Set(),ambiguous=new Set();
  function visit(row,parent,ancestors){
    if(!row||row.platform!==event.platform||!valid(row.platformCommentId)||!matchesCommentId(row.id,{...event,eventId:row.platformCommentId}))return;
    if(parent&&![parent.id,parent.platformCommentId].includes(row.parentId))return;
    if(seen.has(row.id)){ambiguous.add(row.id);return;}
    seen.add(row.id);found.push({row,ancestors});
    if(Array.isArray(row.replies))for(const child of row.replies)visit(child,row,[...ancestors,row]);
  }
  for(const row of rows)visit(row,null,[]);
  return found.filter(x=>!ambiguous.has(x.row.id)&&!x.ancestors.some(a=>ambiguous.has(a.id)));
}
// Addressing must be explicit for nested conversations. A reply underneath
// a customer root is not necessarily a reply to our page (flat reply threads).
// A verified own handle is an alternative, never a display name or substring.
function ownHandles(entry,route){
  const handles=new Set(),configured=OWN_COMMENT_HANDLES[route.accountId];
  if(configured)handles.add(configured.toLowerCase());
  for(const a of entry.ancestors??[]){
    if(a.from?.isOwner===true&&typeof a.from.username==="string"&&/^[\p{L}\p{N}_.-]+$/u.test(a.from.username))handles.add(a.from.username.toLowerCase());
  }
  return handles;
}
const mentionPattern=()=>/(^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_.-]+)/gu;
const normalizeHandle=x=>x.replace(/[.]+$/,"").toLowerCase();
export function addressedToOwner(entry,route,nestedHint=false){
  const c=entry?.row;
  if(!c||typeof c.message!=="string")return false;
  const handles=ownHandles(entry,route);
  const mentions=[...c.message.normalize("NFKC").matchAll(mentionPattern())].map(m=>normalizeHandle(m[2]));
  if(mentions.length)return mentions.every(m=>handles.has(m)); // mixed/third-party tags are ambiguous
  if(!c.parentId&&c.isReply!==true&&!nestedHint)return true;
  const parent=entry.ancestors?.at(-1);
  return !!parent&&[parent.id,parent.platformCommentId].includes(c.parentId)&&parent.from?.isOwner===true;
}
function removeOwnMentions(entry,route){
  const handles=ownHandles(entry,route);
  return entry.row.message.normalize("NFKC").replace(mentionPattern(),(all,prefix,name)=>handles.has(normalizeHandle(name))?prefix:all).trim();
}
function commentHistory(entry,recipientId,now){
  if(!entry?.row?.parentId||!entry.ancestors.length)return [];
  const before=time(entry.row.createdTime);
  const candidates=[...entry.ancestors];
  // Flat reply threads (e.g. TikTok) can expose earlier owner replies as
  // siblings under the same customer's root. Do not mix other authors.
  for(const parent of entry.ancestors){
    if(parent.from?.isOwner===false&&parent.from.id===recipientId&&Array.isArray(parent.replies)){
      for(const row of parent.replies){
        if(row.from?.isOwner===true&&row.platform===entry.row.platform&&[parent.id,parent.platformCommentId].includes(row.parentId)&&valid(row.platformCommentId)&&matchesCommentId(row.id,{accountId:entry.row.id.split(":").map(decodeURIComponent)[0],subjectId:entry.row.id.split(":").map(decodeURIComponent)[1],eventId:row.platformCommentId}))candidates.push(row);
      }
    }
  }
  const unique=[...new Map(candidates.map(x=>[x.id,x])).values()];
  return safeSocialHistory(unique.filter(x=>x.isHidden===false&&time(x.createdTime)<before&&(x.from?.isOwner===true||x.from?.isOwner===false&&x.from.id===recipientId)).map(x=>({
    id:x.id,createdAt:x.createdTime,direction:x.from.isOwner?"outgoing":"incoming",senderId:x.from.id,message:x.message,
    ...(x.from.isOwner?{sentVia:"api",deliveryStatus:"sent"}:{})
  })),{participantId:recipientId,now});
}
export async function readExact({route,locator,key,now=Date.now(),fetcher=fetch,observeHuman=false,debounce=false}={}){
  const out={status:"review",requests:0,candidate:0,answered:0,unknown:0,retryMs:0};
  if(!route||route.blocked||!locator||typeof key!=="string"||!key.trim())return out;
  if(locator.kind==="skip"){out.status="skipped";return out;}
  if(![locator.subjectId,locator.eventId].every(valid))return out;
  if(!["comment","dm","outgoing"].includes(locator.kind))return out;
  if(locator.kind==="outgoing"&&!observeHuman){out.status="outgoing-observed";return out;} // never answer an outgoing webhook
  if(["dm","outgoing"].includes(locator.kind)&&!["instagram","facebook"].includes(route.platform))return out;
  async function get(path,q={}){
    if(++out.requests>4)throw {status:"partial"};
    const u=new URL("https://api.zernio.com/v2"+path);
    for(const [k,v] of Object.entries(q))u.searchParams.set(k,String(v));
    const r=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});
    if(r.status===429){const h=r.headers?.get?.("Retry-After"),n=h&&(/^\d+$/.test(h)?Number(h)*1000:Date.parse(h)-now);throw {status:"rate-limited",retryMs:Number.isFinite(n)?Math.max(300000,Math.min(n,86400000)):300000};}
    if(!r.ok)throw {status:[401,402,403,404].includes(r.status)?"permission":"retry"};
    return r.json();
  }
  async function collect(path,q,check,{windowStart,allowPartial=false}={}){
    const seen=new Set(),rows=new Map();let cursor;
    for(let i=0;i<3;i++){
      const d=await get(path,{...q,limit:100,...(cursor?{cursor}:{})});
      if(!Array.isArray(d?.data)||d.data.length>100||typeof d.pagination?.hasMore!=="boolean"||!check(d))throw {status:"schema"};
      if(windowStart!==undefined&&(cursor||d.pagination.hasMore)){
        const last=[...rows.values()].at(-1);
        if(d.data.some((x,i)=>i>0&&time(x.createdAt)>time(d.data[i-1].createdAt))||last&&d.data.length&&time(d.data[0].createdAt)>time(last.createdAt))throw {status:"schema"};
      }
      for(const x of d.data){if(!valid(x.id)||rows.has(x.id))throw {status:"schema"};rows.set(x.id,x);}
      if(!d.pagination.hasMore){if(d.pagination.nextCursor!==null)throw {status:"schema"};return [...rows.values()];}
      cursor=d.pagination.nextCursor;
      if(!valid(cursor)||seen.has(cursor))throw {status:"schema"};seen.add(cursor);
      // A newest-first prefix reaching strictly before the required window proves that window.
      if(windowStart!==undefined&&d.data.length&&time(d.data.at(-1).createdAt)<windowStart)return [...rows.values()];
    }
    if(allowPartial)return {partial:true,rows:[...rows.values()]};
    throw {status:"partial"};
  }
  const event={accountId:route.accountId,platform:route.platform,language:route.language,subjectId:locator.subjectId,eventId:locator.eventId,channel:locator.kind==="comment"?"comment":"dm"};
  const recent=(v,max)=>Number.isFinite(time(v))&&time(v)<=now&&now-time(v)<max;
  try{
    let text,recipientId,occurredAt,history=[];
    if(event.channel==="comment"){
      const listing=await collect("/comments",{accountId:route.accountId,postId:event.subjectId},d=>d.meta?.platform===route.platform&&d.meta.postId===event.subjectId&&!d.meta.adId&&(d.meta.accountId===undefined||d.meta.accountId===event.accountId)&&d.data.every(x=>x.platform===route.platform),{allowPartial:true});
      let rows=Array.isArray(listing)?listing:listing.rows;
      let entry=scopedCommentRows(rows,event).find(x=>x.row.platformCommentId===event.eventId);
      const partialParent=entry?.row;
      const incomplete=partialParent&&(!Array.isArray(partialParent.replies)||partialParent.replyCount!==partialParent.replies.length||partialParent.repliesHasMore===true)&&!partialParent.replies?.some(x=>x.from?.isOwner===true);
      if(!Array.isArray(listing)||!entry||incomplete){
        // Large post or truncated inline children: require full exact parent proof.
        const d=await get("/comments",{accountId:route.accountId,postId:event.subjectId,parentCommentId:event.eventId,limit:100});
        const p=d.parentComment;
        // An empty exact lookup is evidence only inside the expected scope.
        // A malformed or foreign response must not masquerade as absence.
        if(d.meta?.platform!==route.platform||d.meta.postId!==event.subjectId||d.meta.adId||(d.meta.accountId!==undefined&&d.meta.accountId!==event.accountId))throw {status:"schema",diagnosticReason:"comment-scope-unverified"};
        if(!p&&Array.isArray(listing)&&!entry){
          if(!Array.isArray(d.data)||d.data.length>100||d.pagination?.hasMore!==false||d.pagination.nextCursor!==null)throw {status:"partial",diagnosticReason:"comment-coverage-incomplete"};
          out.status="not-found";out.diagnosticReason="comment-not-visible";return out;
        }
        if(d.meta?.platform!==route.platform||d.meta.postId!==event.subjectId||d.meta.adId||!Array.isArray(d.data)||d.data.length>100||d.pagination?.hasMore!==false||d.pagination.nextCursor!==null||!p||p.platform!==route.platform||p.platformCommentId!==event.eventId||!matchesCommentId(p.id,event)||!Number.isSafeInteger(p.replyCount)||p.replyCount!==d.data.length||d.data.some(x=>x.platform!==route.platform||!valid(x.platformCommentId)||!matchesCommentId(x.id,{...event,eventId:x.platformCommentId})||![p.id,event.eventId].includes(x.parentId)||typeof x.from?.isOwner!=="boolean")||new Set(d.data.map(x=>x.id)).size!==d.data.length)throw {status:"partial"};
        const exactParent={...p,replies:d.data,repliesHasMore:false};
        const parent=exactParent.parentId?scopedCommentRows(rows,event).find(x=>[x.row.id,x.row.platformCommentId].includes(exactParent.parentId)):null;
        entry={row:exactParent,ancestors:entry?.ancestors??(parent?[...parent.ancestors,parent.row]:[])};
      }
      if(!entry){out.status="not-found";out.diagnosticReason="comment-not-visible";return out;}
      const c=entry.row;
      if(c.from?.isOwner===false&&!addressedToOwner(entry,route,locator.nestedHint===true)){out.status="skipped";return out;}
      if(c.from?.isOwner===false&&valid(c.from.id)&&c.isHidden===false&&recent(c.createdTime,72*3600000)&&isSocialOptout(c.message))return {...out,status:"opted-out",optoutRecipient:c.from.id};
      if(c.from?.isOwner===true||c.isHidden===true||!recent(c.createdTime,72*3600000)){out.status="skipped";return out;}
      if(Array.isArray(c.replies)&&c.replies.some(x=>x.from?.isOwner===true)){out.status="answered";out.answered=1;return out;}
      if(c.from?.isOwner!==false||!valid(c.from?.id)||c.canReply!==true||c.isHidden!==false||!Number.isSafeInteger(c.replyCount)||!Array.isArray(c.replies)||c.repliesHasMore===true||c.replyCount!==c.replies.length||c.replies.some(x=>x.from?.isOwner!==false)){out.unknown=1;return out;}
      event.providerCommentId=c.id;recipientId=c.from.id;text=removeOwnMentions(entry,route);occurredAt=time(c.createdTime);
      history=commentHistory(entry,recipientId,now);
    }else{
      const c=await get("/conversations/"+encodeURIComponent(event.subjectId));
      if(!scoped(c,route)||c.id!==event.subjectId||c.status!=="active"||!valid(c.participantId))throw {status:"schema"};
      const rows=await collect("/conversations/"+encodeURIComponent(event.subjectId)+"/messages",{sort:"sent-desc"},d=>d.sortApplied==="sent-desc"&&d.data.every(x=>scoped(x,route)&&x.conversationId===event.subjectId&&["incoming","outgoing"].includes(x.direction)&&Number.isFinite(time(x.createdAt))),{windowStart:now-(observeHuman?72*3600000:3600000)});
      const sorted=rows.sort((a,b)=>time(b.createdAt)-time(a.createdAt)),m=sorted[0];
      // Check authenticated inbound history before any newer message becomes a send candidate.
      if(rows.some(x=>x.direction==="incoming"&&x.senderId===c.participantId&&!x.isDeleted&&!x.contentNotRetained&&!x.noRenderableContent&&recent(x.createdAt,72*3600000)&&isSocialOptout(x.message)))return {...out,status:"opted-out",optoutRecipient:c.participantId};
      if(observeHuman){const humanAt=latestHumanAt(rows,now);if(humanAt!==null)out.humanAt=humanAt;}
      if(locator.kind==="outgoing"){const sent=rows.find(x=>x.id===event.eventId);out.status=sent?.direction==="outgoing"?"outgoing-observed":"not-found";return out;}
      if(!m||!rows.some(x=>x.id===event.eventId)){out.status="not-found";out.diagnosticReason="dm-not-visible";return out;}
      if(sorted.slice(1).some(x=>time(x.createdAt)===time(m.createdAt))){out.unknown=1;return out;}
      if(m.id!==event.eventId){out.status=m.direction==="outgoing"?"answered":"superseded";out.answered=m.direction==="outgoing"?1:0;return out;}
      if(m.direction!=="incoming"||!recent(m.createdAt,24*3600000-15*60000)||m.isDeleted||m.contentNotRetained||m.noRenderableContent||m.attachments?.length||m.senderId!==c.participantId){
        out.unknown=1;out.diagnosticReason=m.attachments?.length?"dm-attachment-present":"dm-content-or-scope-unverified";return out;
      }
      recipientId=c.participantId;occurredAt=time(m.createdAt);
      if(debounce){
        // Wait for a quiet interval and merge only the consecutive current inbound burst.
        const latest=time(m.createdAt);
        if(now-latest<SOCIAL_DM_QUIET_MS){out.status="debounce-wait";out.retryAt=latest+SOCIAL_DM_QUIET_MS;return out;}
        const burst=[];let prior=latest;
        for(const x of sorted){
          const at=time(x.createdAt);
          if(x.direction!=="incoming"||prior-at>20000||latest-at>60000)break;
          if(x.senderId!==recipientId||x.isDeleted||x.contentNotRetained||x.noRenderableContent||x.attachments?.length||typeof x.message!=="string"||!x.message.trim()||burst.length>=5||burst.some(y=>time(y.createdAt)===at)){out.unknown=1;return out;}
          burst.push(x);prior=at;
        }
        text=burst.reverse().map(x=>x.message.trim()).join("\n");
        if(!burst.length||text.length>600){out.unknown=1;return out;}
        const ids=new Set(burst.map(x=>x.id));
        history=safeSocialHistory(rows.filter(x=>!ids.has(x.id)),{participantId:recipientId,now});
      }else{text=m.message;history=safeSocialHistory(rows,{participantId:recipientId,excludeId:m.id,now});}
    }
    if(typeof text!=="string"||!text.trim()){out.unknown=1;return out;}
    // Candidate only in memory; runtime persists counts, not this content.
    return {...out,status:"exact-candidate",candidate:1,intent:classify(text,route.language),context:{event,text,recipientId,history,occurredAt}};
  }catch(e){out.status=["partial","schema","permission","rate-limited","retry"].includes(e?.status)?e.status:"retry";out.retryMs=e?.retryMs??0;if(e?.diagnosticReason)out.diagnosticReason=e.diagnosticReason;return out;}
}
