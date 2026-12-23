// Scoped V2 GET /conversations. SDK 00eb28d835f21509f713f2bcfc74e9322b4058d4.
// Resolve only a unique exact recipient; never match names, handles or pictures.
const valid=x=>typeof x==="string"&&x.length>0&&x.length<=512&&x!=="."&&x!==".."&&!/[\x00-\x1f]/.test(x);
export async function resolvePrivateConversation({event,recipientId,key,fetcher=fetch}={}){
  if(event?.channel!=="comment"||!["instagram","facebook"].includes(event.platform)||!valid(event.accountId)||!valid(recipientId)||typeof key!=="string"||!key.trim())return null;
  try{
    const seen=new Set(),ids=new Set(),matches=[];let cursor;
    for(let i=0;i<2;i++){
      const u=new URL("https://api.zernio.com/v2/conversations");
      for(const [k,v] of Object.entries({accountId:event.accountId,platform:event.platform,status:"active",folder:"inbox",sort:"last-message-desc",limit:50,...(cursor?{cursor}:{})}))u.searchParams.set(k,String(v));
      const r=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});
      if(!r.ok)return null;
      const d=await r.json();
      if(!Array.isArray(d?.data)||d.data.length>50||typeof d.pagination?.hasMore!=="boolean"||d.meta?.accountsQueried!==1||d.meta.accountsFailed!==0||!Array.isArray(d.meta.failedAccounts)||d.meta.failedAccounts.length||
        (d.meta.accountsSkipped!=null&&(!Array.isArray(d.meta.accountsSkipped)||d.meta.accountsSkipped.length)))return null;
      for(const c of d.data){
        if(!valid(c?.id)||ids.has(c.id)||c.accountId!==event.accountId||c.platform!==event.platform||c.status!=="active")return null;
        ids.add(c.id);
        if(c.participantId===recipientId)matches.push(c.id);
      }
      if(matches.length>1)return null;
      if(!d.pagination.hasMore)return d.pagination.nextCursor===null&&matches.length===1?matches[0]:null;
      cursor=d.pagination.nextCursor;if(!valid(cursor)||seen.has(cursor))return null;seen.add(cursor);
    }
    return null; // Partial coverage never certifies uniqueness.
  }catch{return null;}
}
