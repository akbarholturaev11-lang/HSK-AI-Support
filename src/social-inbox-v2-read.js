// Read-only bounded diagnostic, based on official V2 SDK generated schema.
const metaPlatforms=new Set(["instagram","facebook"]);
const id=x=>typeof x==="string"&&x.length>0&&x.length<=1024&&x!=="."&&x!==".."&&!/[\x00-\x1f]/.test(x);
const date=x=>typeof x==="string"?Date.parse(x):NaN;
const scope=(x,r)=>x?.accountId===r.accountId&&x.platform===r.platform;
const page=d=>Array.isArray(d?.data)&&d.data.length<=25&&typeof d.pagination?.hasMore==="boolean"&&(d.pagination.hasMore?id(d.pagination.nextCursor):d.pagination.nextCursor===null);
const list=(d,r)=>page(d)&&d.meta?.accountsQueried===1&&d.meta.accountsFailed===0&&Array.isArray(d.meta.failedAccounts)&&!d.meta.failedAccounts.length&&(d.meta.accountsSkipped==null||(Array.isArray(d.meta.accountsSkipped)&&!d.meta.accountsSkipped.length))&&d.data.every(x=>scope(x,r));
function commentScope(c,r,p){try{const a=c.id.split(":").map(decodeURIComponent);return c.platform===r.platform&&a.length===3&&a[0]===r.accountId&&a[1]===p&&id(a[2]);}catch{return false;}}
export async function inspectV2({route,key,channel,now=Date.now(),fetcher=fetch,onCandidate}={}){
  const out={status:"disabled",coverage:"sample-only",requests:0,candidate:0,answered:0,unknown:0,retryMs:0};
  if(!route||route.blocked||!id(route.accountId)||typeof key!=="string"||!key.trim()||!["comments","dm"].includes(channel)||(channel==="dm"&&!metaPlatforms.has(route.platform)))return out;
  async function get(path,query){
    if(out.requests>=4)throw {status:"partial"};
    const u=new URL("https://api.zernio.com/v2"+path);
    for(const [k,v] of Object.entries(query))u.searchParams.set(k,String(v));
    out.requests++;
    let r;
    try{r=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});}catch{throw {status:"retry"};}
    if(r.status===429){const h=r.headers?.get?.("Retry-After");const n=h&&(/^\d+$/.test(h)?Number(h)*1000:Date.parse(h)-now);throw {status:"rate-limited",retryMs:Number.isFinite(n)?Math.max(300000,Math.min(86400000,n)):300000};}
    if(!r.ok)throw {status:[401,402,403,404].includes(r.status)?"permission":"retry"};
    try{return await r.json();}catch{throw {status:"schema"};}
  }
  async function pages(path,q,check,max){
    let cursor,complete=false;const seen=new Set(),items=new Map();
    for(let i=0;i<max;i++){
      const d=await get(path,{...q,...(cursor?{cursor}:{})});
      if(!check(d))throw {status:"schema"};
      for(const x of d.data){if(!id(x?.id)||items.has(x.id)&&JSON.stringify(items.get(x.id))!==JSON.stringify(x))throw {status:"schema"};items.set(x.id,x);}
      if(!d.pagination.hasMore){complete=true;break;}
      cursor=d.pagination.nextCursor;if(seen.has(cursor))throw {status:"schema"};seen.add(cursor);
    }
    return {items:[...items.values()],complete};
  }
  try{
    let partial=false;
    if(channel==="comments"){
      const p=await pages("/comments/posts",{accountId:route.accountId,platform:route.platform,limit:20,minComments:1,sort:"created-desc"},d=>list(d,route)&&d.data.every(x=>!x.isAd&&!x.adId),2);
      partial=!p.complete||p.items.length>2;
      for(const post of p.items.slice(0,2)){
        const c=await pages("/comments",{accountId:route.accountId,postId:post.id,limit:25},d=>page(d)&&d.meta?.platform===route.platform&&d.meta.postId===post.id&&!d.meta.adId&&d.data.every(x=>commentScope(x,route,post.id)),1);
        partial||=!c.complete;
        for(const x of c.items){
          const t=date(x.createdTime);
          if(!Number.isFinite(t)||t>now||now-t>7*86400000||x.isHidden===true||x.canReply!==true||x.from?.isOwner===true)continue;
          if(Array.isArray(x.replies)&&x.replies.some(a=>a.from?.isOwner===true)){out.answered++;continue;}
          if(x.from?.isOwner!==false||!id(x.from?.id)||!Number.isSafeInteger(x.replyCount)||!Array.isArray(x.replies)||x.replyCount!==x.replies.length||x.replies.some(a=>a.from?.isOwner!==false)||typeof x.message!=="string"||!x.message.trim()||x.parentId){out.unknown++;continue;}
          out.candidate++;
          if(c.complete&&typeof onCandidate==="function"&&x.isHidden===false&&id(x.platformCommentId)&&decodeURIComponent(x.id.split(":")[2])===x.platformCommentId&&now-t<=72*3600000)await onCandidate({locator:{kind:"comment",subjectId:post.id,eventId:x.platformCommentId},occurredAt:t});
        }
      }
    }else{
      const cs=await pages("/conversations",{accountId:route.accountId,platform:route.platform,limit:20,status:"active",sort:"last-message-desc"},d=>list(d,route),2);
      partial=!cs.complete||cs.items.length>2;
      for(const c of cs.items.slice(0,2)){
        if(!Number.isFinite(date(c.updatedTime))||date(c.updatedTime)>now||now-date(c.updatedTime)>=24*3600000)continue;
        const h=await pages("/conversations/"+encodeURIComponent(c.id)+"/messages",{limit:25,sort:"sent-desc"},d=>page(d)&&d.sortApplied==="sent-desc"&&d.data.every(m=>scope(m,route)&&m.conversationId===c.id&&["incoming","outgoing"].includes(m.direction)&&Number.isFinite(date(m.createdAt))),1);
        if(!h.complete){partial=true;out.unknown++;continue;}
        const rows=h.items.sort((a,b)=>date(b.createdAt)-date(a.createdAt)),m=rows[0];
        if(!m||rows.slice(1).some(x=>date(x.createdAt)===date(m.createdAt))){out.unknown++;continue;}
        if(m.direction==="outgoing"){if(m.isDeleted||m.deliveryStatus==="failed")out.unknown++;else out.answered++;continue;}
        if(date(m.createdAt)>now||now-date(m.createdAt)>=24*3600000)continue;
        if(m.isDeleted||m.contentNotRetained||m.noRenderableContent||m.attachments?.length||typeof m.message!=="string"||!m.message.trim()){out.unknown++;continue;}
        out.candidate++;
        if(typeof onCandidate==="function"&&id(c.participantId)&&m.senderId===c.participantId)await onCandidate({locator:{kind:"dm",subjectId:c.id,eventId:m.id},occurredAt:date(m.createdAt)});
      }
    }
    out.status=partial?"partial":"sample-ok";
  }catch(e){out.status=["partial","retry","permission","schema","rate-limited"].includes(e?.status)?e.status:"retry";out.retryMs=e?.status==="rate-limited"?e.retryMs:0;out.candidate=0;}
  return out;
}
