// Bounded rotating recovery scan; no AI or provider writes. Cursor state contains no message text.
import {enqueueRecovered,exactPendingKey} from "./social-inbox-recovery.js";
import {isSocialOptout,persistSocialOptout} from "./social-inbox-policy.js";
import {scopedCommentRows,addressedToOwner} from "./social-inbox-exact-read.js";
const enc=new TextEncoder(),dec=new TextDecoder("utf-8",{fatal:true});
const valid=x=>typeof x==="string"&&x.length>0&&x.length<=1024&&!/[\x00-\x1f]/.test(x)&&x!=="."&&x!=="..";
const stamp=x=>typeof x==="string"?Date.parse(x):NaN;
const scope=(x,r)=>x?.accountId===r.accountId&&x.platform===r.platform;
const hex=b=>Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,"0")).join("");
const bytes=h=>Uint8Array.from(h.match(/../g),n=>parseInt(n,16));
async function cipherKey(secret){if(!/^[a-f0-9]{64}$/.test(secret??""))throw Error("key");return crypto.subtle.importKey("raw",bytes(secret),"AES-GCM",false,["encrypt","decrypt"]);}
const aad=(route,channel)=>enc.encode(JSON.stringify(["recovery-cursor-v1",route.accountId,route.platform,channel]));
const start=()=>({parent:null,child:null,subject:null,steps:0});
function validState(s){return s&&[s.parent,s.child,s.subject].every(x=>x===null||valid(x))&&Number.isSafeInteger(s.steps)&&s.steps>=0&&s.steps<=5000&&((s.child===null)===(s.subject===null));}
async function seal(s,route,channel,secret){if(!validState(s))throw Error("state");const iv=crypto.getRandomValues(new Uint8Array(12));return "v1."+hex(iv)+"."+hex(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(route,channel)},await cipherKey(secret),enc.encode(JSON.stringify(s))));}
async function open(s,route,channel,secret){if(!/^v1\.[a-f0-9]{24}\.[a-f0-9]{32,16000}$/.test(s??""))throw Error("cipher");const [,iv,body]=s.split(".");const value=JSON.parse(dec.decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes(iv),additionalData:aad(route,channel)},await cipherKey(secret),bytes(body))));if(!validState(value))throw Error("state");return value;}
function page(d,limit){return Array.isArray(d?.data)&&d.data.length<=limit&&typeof d.pagination?.hasMore==="boolean"&&(d.pagination.hasMore?valid(d.pagination.nextCursor):d.pagination.nextCursor===null);}
function list(d,r,limit=1){return page(d,limit)&&d.meta?.accountsQueried===1&&d.meta.accountsFailed===0&&Array.isArray(d.meta.failedAccounts)&&!d.meta.failedAccounts.length&&(d.meta.accountsSkipped==null||(Array.isArray(d.meta.accountsSkipped)&&!d.meta.accountsSkipped.length))&&d.data.every(x=>scope(x,r)&&valid(x.id));}
function commentScope(x,r,p){try{const a=x.id.split(":").map(decodeURIComponent);return x.platform===r.platform&&a.length===3&&a[0]===r.accountId&&a[1]===p&&valid(x.platformCommentId)&&a[2]===x.platformCommentId;}catch{return false;}}
export async function scanRecoveryPage(env,{route,key,channel,now=Date.now(),clock=()=>now,fetcher=fetch,leaseActive,leaseToken,headOnly=false}={}){
 const out={status:"disabled",coverage:headOnly?"recent-head":"rotating-page",requests:0,candidate:0,answered:0,unknown:0,retryMs:0};
 if(env?.SOCIAL_INBOX_RECOVERY_ENABLED!=="true"||env.SOCIAL_INBOX_EXACT_READ_ENABLED!=="true"||env.SOCIAL_INBOX_EXECUTION_ENABLED!=="true"||!route||route.blocked||!valid(key)||!valid(leaseToken)||typeof leaseActive!=="function"||!["comments","dm"].includes(channel)||(channel==="dm"&&!["instagram","facebook"].includes(route.platform)))return out;
 const db=env.DB;
 async function get(path,q){if(out.requests>=(headOnly?4:3))throw {status:"partial"};if(!await leaseActive())throw {status:"retry"};const u=new URL("https://api.zernio.com/v2"+path);for(const [k,v] of Object.entries(q))u.searchParams.set(k,String(v));out.requests++;const r=await fetcher(u,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});if(r.status===429){const h=r.headers?.get?.("Retry-After");const n=h&&(/^\d+$/.test(h)?Number(h)*1000:Date.parse(h)-now);throw {status:"rate-limited",retryMs:Number.isFinite(n)?Math.max(300000,Math.min(n,86400000)):300000};}if(!r.ok)throw {status:q.cursor&&[400,410].includes(r.status)?"cursor-rejected":[401,402,403,404].includes(r.status)?"permission":"retry"};return r.json();}
 try{
  if(!await leaseActive())return {...out,status:"retry"};
  const control=await db.prepare("SELECT a.recovery_after_at AS cutover FROM social_inbox_account_control a JOIN social_inbox_control g ON g.singleton=1 WHERE a.account_id=? AND a.paused=0 AND g.paused=0").bind(route.accountId).first();
  if(!Number.isSafeInteger(control?.cutover)||control.cutover>now)return out;
  const row=await db.prepare("SELECT state_cipher,updated_at FROM social_inbox_recovery_cursor WHERE account_id=? AND channel=?").bind(route.accountId,channel).first();
  // Expired opaque cursors or excessively long traversals restart rather than claiming completion.
  let s=row?await open(row.state_cipher,route,channel,env.SOCIAL_INBOX_LOCATOR_KEY):start();
  if(row&&(now-row.updated_at>72*3600000||s.steps>=5000))s=start();
  const advance=async next=>{
    const cipher=await seal(next,route,channel,env.SOCIAL_INBOX_LOCATOR_KEY);
    if(!await leaseActive())throw {status:"retry"};
    const r=await db.prepare(`INSERT INTO social_inbox_recovery_cursor(account_id,channel,state_cipher,updated_at)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM social_inbox_read_guard WHERE credential_group=? AND lease_token=? AND until_at>?)
      AND EXISTS(SELECT 1 FROM social_inbox_account_control a JOIN social_inbox_control g ON g.singleton=1 WHERE a.account_id=? AND a.paused=0 AND g.paused=0 AND a.recovery_after_at=?)
      ON CONFLICT(account_id,channel) DO UPDATE SET state_cipher=excluded.state_cipher,updated_at=excluded.updated_at WHERE social_inbox_recovery_cursor.updated_at<=excluded.updated_at`).bind(route.accountId,channel,cipher,clock(),route.group,leaseToken,clock(),route.accountId,control.cutover).run();
    if(r?.success!==true||r.meta?.changes!==1)throw {status:"retry"};
  };
  const queue=async(locator,occurredAt)=>{
    const at=clock();
    if(!Number.isSafeInteger(occurredAt)||occurredAt<control.cutover||occurredAt>at||at-occurredAt>(locator.kind==="dm"?23*3600000:72*3600000))return;
    if(await enqueueRecovered(env,{route,locator,occurredAt,now:at,leaseActive})){out.candidate++;return;}
    const eventKey=await exactPendingKey(route,locator,env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
    const existing=await db.prepare("SELECT event_key FROM social_inbox_pending WHERE event_key=? AND account_id=?").bind(eventKey,route.accountId).first();
    if(existing?.event_key!==eventKey)throw {status:"retry"}; // never advance on a failed queue write
  };
  // A positive scoped STOP is meaningful even when the conversation already has an owner reply.
  const optedOut=async(id)=>{if(!await leaseActive())throw {status:"retry"};await persistSocialOptout(env,route,id);};
  const recentStop=t=>Number.isFinite(t)&&t<=now&&now-t<72*3600000;
  async function scanComments(parent,child,extra){
   if(parent.isAd||parent.adId)throw {status:"schema"};
   let c;
   c=await get("/comments",{accountId:route.accountId,postId:parent.id,limit:25,...(child?{cursor:child}:{})});
   if(!page(c,25)||c.meta?.platform!==route.platform||c.meta.postId!==parent.id||c.meta.adId||!c.data.every(x=>commentScope(x,route,parent.id))||c.pagination.nextCursor!==null&&c.pagination.nextCursor===child)throw {status:"schema"};
   const event={accountId:route.accountId,platform:route.platform,subjectId:parent.id};
   let entries=scopedCommentRows(c.data,event);
   // One extra scoped read, if the provider explicitly reports more replies.
   // Preserve the existing request budget; exact candidate read is still required.
   const truncated=c.data.find(x=>Number.isSafeInteger(x.replyCount)&&x.replyCount>(x.replies?.length??0)&&x.repliesHasMore===true);
   if(extra&&truncated&&out.requests<3){
    const h=await get("/comments",{accountId:route.accountId,postId:parent.id,parentCommentId:truncated.platformCommentId,limit:100});
    if(page(h,100)&&h.meta?.platform===route.platform&&h.meta.postId===parent.id&&!h.meta.adId&&h.parentComment?.id===truncated.id&&h.data.every(x=>commentScope(x,route,parent.id)&&[truncated.id,truncated.platformCommentId].includes(x.parentId))){
      const extra=scopedCommentRows([{...truncated,replies:h.data}],event);
      entries=[...new Map([...entries,...extra].map(x=>[x.row.id,x])).values()];
    }
   }
   for(const entry of entries){
    const x=entry.row;
    if(x.from?.isOwner===false&&!addressedToOwner(entry,route))continue;
    const t=stamp(x.createdTime);
    if(recentStop(t)&&x.from?.isOwner===false&&valid(x.from.id)&&x.isHidden===false&&isSocialOptout(x.message)){await optedOut(x.from.id);continue;}
    if(!Number.isFinite(t)||x.from?.isOwner===true||x.isHidden!==false||x.canReply!==true)continue;
    if(Array.isArray(x.replies)&&x.replies.some(r=>r.from?.isOwner===true)){out.answered++;continue;}
    if(x.from?.isOwner!==false||!valid(x.from?.id)||!Number.isSafeInteger(x.replyCount)||typeof x.message!=="string"||!x.message.trim()){out.unknown++;continue;}
    const incomplete=!Array.isArray(x.replies)||x.replyCount!==x.replies.length||x.replies.some(r=>r.from?.isOwner!==false);
    if(incomplete&&!["tiktok","youtube"].includes(route.platform)){out.unknown++;continue;}
    // The exact reader still has to prove the complete reply history before a write.
    await queue({kind:"comment",subjectId:parent.id,eventId:x.platformCommentId},t);
   }
   return c.pagination;
  }
  // Check the three newest commented posts without moving the durable older
  // cursor. One list + up to three thread reads; never skip older pages.
  if(headOnly){
   if(channel!=="comments")return out;
   const h=await get("/comments/posts",{accountId:route.accountId,platform:route.platform,limit:3,minComments:1,sort:"created-desc"});
   if(!list(h,route,3)||new Set(h.data.map(x=>x.id)).size!==h.data.length)throw {status:"schema"};
   for(const parent of h.data)await scanComments(parent,null,false);
   return {...out,status:"scan-head"};
  }
  const q={accountId:route.accountId,platform:route.platform,limit:1,...(s.parent?{cursor:s.parent}:{})};
  let p;
  try{p=await get(channel==="comments"?"/comments/posts":"/conversations",channel==="comments"?{...q,minComments:1,sort:"created-desc"}:{...q,status:"active",folder:"inbox",sort:"last-message-desc"});}catch(e){if(e?.status!=="cursor-rejected")throw e;await advance(start());return {...out,status:"scan-cursor-reset"};}
  if(!list(p,route)||p.pagination.nextCursor!==null&&p.pagination.nextCursor===s.parent)throw {status:"schema"};
  const nextParent=()=>p.pagination.hasMore?{...start(),parent:p.pagination.nextCursor,steps:s.steps+1}:start();
  const parent=p.data[0];
  if(!parent){await advance(nextParent());return {...out,status:p.pagination.hasMore?"scan-progress":"scan-cycle-end"};}
  if(s.subject!==null&&s.subject!==parent.id){await advance({...start(),parent:s.parent,steps:s.steps+1});return {...out,status:"scan-parent-changed"};}
  if(channel==="comments"){
   let pagination;
   try{pagination=await scanComments(parent,s.child,true);}catch(e){if(e?.status!=="cursor-rejected")throw e;await advance({...start(),parent:s.parent,steps:s.steps+1});return {...out,status:"scan-cursor-reset"};}
   if(pagination.hasMore){await advance({parent:s.parent,child:pagination.nextCursor,subject:parent.id,steps:s.steps+1});return {...out,status:"scan-progress"};}
  }else{
   if(parent.status!=="active"||!valid(parent.participantId))throw {status:"schema"};
   const t=stamp(parent.updatedTime);
   if(Number.isFinite(t)&&t<=now&&now-t<72*3600000){
    const h=await get("/conversations/"+encodeURIComponent(parent.id)+"/messages",{limit:100,sort:"sent-desc"});
    if(!page(h,100)||h.sortApplied!=="sent-desc"||!h.data.every(m=>valid(m.id)&&scope(m,route)&&m.conversationId===parent.id&&["incoming","outgoing"].includes(m.direction)&&Number.isFinite(stamp(m.createdAt))))throw {status:"schema"};
    const rows=[...h.data].sort((a,b)=>stamp(b.createdAt)-stamp(a.createdAt)),m=rows[0];
    // Reject ambiguous duplicate IDs before interpreting any message. A verified positive STOP
    // does not require negative proof from the rest of a paginated conversation.
    if(new Set(rows.map(x=>x.id)).size!==rows.length)throw {status:"schema"};
    const stop=rows.some(x=>x.direction==="incoming"&&x.senderId===parent.participantId&&!x.isDeleted&&!x.contentNotRetained&&!x.noRenderableContent&&!x.deliveryError&&recentStop(stamp(x.createdAt))&&isSocialOptout(x.message));
    if(stop){await optedOut(parent.participantId);await advance(nextParent());return {...out,status:p.pagination.hasMore?"scan-progress":"scan-cycle-end"};}
    // A validated newest-first prefix may nominate the latest inbound; exact reader must prove its safety window before sending.
    const prefixOk=!h.pagination.hasMore||(h.data.length>=2&&h.data.every((x,i)=>i===0||stamp(x.createdAt)<=stamp(h.data[i-1].createdAt))&&stamp(h.data.at(-1).createdAt)<stamp(m.createdAt));
    if(!prefixOk||!m||new Set(rows.map(x=>x.id)).size!==rows.length||rows.slice(1).some(x=>stamp(x.createdAt)===stamp(m.createdAt)))out.unknown++;
    else if(m.direction==="outgoing")out.answered++;
    else if(m.senderId===parent.participantId&&!m.isDeleted&&!m.contentNotRetained&&!m.noRenderableContent&&!m.attachments?.length&&typeof m.message==="string"&&m.message.trim())await queue({kind:"dm",subjectId:parent.id,eventId:m.id},stamp(m.createdAt));
    else out.unknown++;
   }
  }
  await advance(nextParent());return {...out,status:p.pagination.hasMore?"scan-progress":"scan-cycle-end"};
 }catch(e){return {...out,status:["partial","permission","schema","rate-limited","retry"].includes(e?.status)?e.status:"retry",retryMs:e?.retryMs??0};}
}
