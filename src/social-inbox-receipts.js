// Independent V2 GET receipt verifier; no writes or logging. Missing evidence is uncertain.
import {matchesCommentId,eventIdentity,receiptDigestFor} from "./social-inbox-send.js";
import {ROUTES,ZERNIO_KEY_NAMES} from "./social-inbox-routes.js";
import {resolvePrivateConversation} from "./social-inbox-conversation-resolver.js";
import {createInboxStore} from "./social-inbox-store.js";
const meta=new Set(["instagram","facebook"]);
const id=x=>typeof x==="string"&&x.length>0&&x.length<=2048&&x!=="."&&x!==".."&&!/[\x00-\x1f]/.test(x);
const sentStatuses=new Set(["sent","delivered","read","played"]);
const uncertain=()=>({status:"uncertain",verified:false});
const scope=(x,e)=>x?.accountId===e.accountId&&x.platform===e.platform;
const date=x=>typeof x==="string"?Date.parse(x):NaN;
export async function verifyV2Receipt({event,action,receiptId,message,key,attemptStartedAt,now=Date.now(),fetcher=fetch,recipientId,conversationId,deferred=false}={}){
  const unidentified=receiptId===undefined&&action==="comment-public"&&event?.channel==="comment"&&["tiktok","youtube"].includes(event.platform);
  if(!event||![event.accountId,event.subjectId,event.eventId].every(id)||(!unidentified&&!id(receiptId))||typeof message!=="string"||!message.trim()||typeof key!=="string"||!key.trim()||!Number.isSafeInteger(attemptStartedAt)||!Number.isSafeInteger(now)||now<attemptStartedAt||now-attemptStartedAt>(deferred?3600000:15*60000))return uncertain();
  const recent=t=>Number.isFinite(date(t))&&date(t)>=attemptStartedAt-5000&&date(t)<=Math.min(now+5000,deferred?attemptStartedAt+120000:Infinity);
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
        u.searchParams.set("accountId",event.accountId);u.searchParams.set("limit","50");u.searchParams.set("view","full");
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

// Short-lived encrypted receipt work on the existing D1, cron and group leases.
const encoder=new TextEncoder(),decoder=new TextDecoder("utf-8",{fatal:true});
const hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const hex=x=>Array.from(new Uint8Array(x),n=>n.toString(16).padStart(2,"0")).join("");
const unhex=x=>Uint8Array.from(x.match(/../g),n=>parseInt(n,16));
const aad=r=>encoder.encode(JSON.stringify(["receipt-recheck-v1",r.id,r.attempt,r.account_id]));
async function recheckKey(env){
  if(!hash(env.SOCIAL_INBOX_LOCATOR_KEY))throw Error("receipt key unavailable");
  return crypto.subtle.importKey("raw",unhex(env.SOCIAL_INBOX_LOCATOR_KEY),"AES-GCM",false,["encrypt","decrypt"]);
}
const recheckActions=new Set(["comment-public","comment-private","conversation-reply"]);
const recheckRoute=e=>ROUTES.find(r=>!r.blocked&&r.accountId===e?.accountId&&r.platform===e.platform&&r.language===e.language);
async function validRecheck(env,row,p){
  const e=p?.event;
  if(!hash(row.id)||!id(row.attempt)||!recheckRoute(e)||e.accountId!==row.account_id||!recheckActions.has(p.action)||![e.subjectId,e.eventId].every(id)||typeof p.message!=="string"||!p.message.trim()||p.message.length>1000||!Number.isSafeInteger(p.attemptStartedAt))return false;
  if(p.action.startsWith("comment-")&&(e.channel!=="comment"||!matchesCommentId(e.providerCommentId,e)))return false;
  if(p.action==="comment-private"&&(!meta.has(e.platform)||!id(p.recipientId)))return false;
  if(p.action==="conversation-reply"&&(e.channel!=="dm"||!meta.has(e.platform)||!id(p.recipientId)))return false;
  if(!id(p.receiptId)&&!(p.receiptId===undefined&&p.action==="comment-public"&&["tiktok","youtube"].includes(e.platform)))return false;
  return (await eventIdentity(e,p.action,env.SOCIAL_INBOX_EVENT_HMAC_SECRET)).id===row.id;
}
export async function scheduleReceiptRecheck(env,{event,action,receiptId,message,attemptStartedAt,id:actionId,attempt,recipientId,conversationId,now=Date.now()}={}){
  try{
    if(env.SOCIAL_INBOX_EXECUTION_ENABLED!=="true"||!Number.isSafeInteger(now)||now<attemptStartedAt||now-attemptStartedAt>=3600000)return false;
    const row={id:actionId,attempt,account_id:event?.accountId};
    const payload={event,action,receiptId,message,attemptStartedAt,recipientId:action==="comment-public"?undefined:recipientId,conversationId:action==="comment-private"?conversationId:undefined};
    if(!await validRecheck(env,row,payload))return false;
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const cipher="v1."+hex(iv)+"."+hex(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(row)},await recheckKey(env),encoder.encode(JSON.stringify(payload))));
    const result=await env.DB.prepare(`INSERT INTO social_inbox_receipt_recheck(id,attempt,account_id,due_at,expires_at,cipher)
      SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM social_inbox_events WHERE id=? AND attempt=? AND action=? AND reserved_at=? AND status='uncertain')
      ON CONFLICT(id) DO NOTHING`).bind(row.id,row.attempt,row.account_id,now+60000,attemptStartedAt+3600000,cipher,row.id,row.attempt,action,attemptStartedAt).run();
    return result?.success===true&&result.meta?.changes===1;
  }catch{return false;}
}
export async function runReceiptRechecks(env,{clock=Date.now,fetcher=fetch}={}){
  if(env?.SOCIAL_INBOX_EXECUTION_ENABLED!=="true"||env?.SOCIAL_INBOX_READ_ENABLED!=="true"||!env.DB?.prepare)return {checked:0,verified:0};
  const db=env.DB,now=clock(),out={checked:0,verified:0};
  try{
    await db.prepare("DELETE FROM social_inbox_receipt_recheck WHERE id IN (SELECT id FROM social_inbox_receipt_recheck WHERE expires_at<=? LIMIT 100)").bind(now).run();
    const result=await db.prepare(`SELECT q.*,e.action,e.reserved_at FROM social_inbox_receipt_recheck q JOIN social_inbox_events e ON e.id=q.id AND e.attempt=q.attempt
      JOIN social_inbox_account_control a ON a.account_id=q.account_id JOIN social_inbox_control g ON g.singleton=1
      WHERE q.due_at<=? AND q.expires_at>? AND e.status='uncertain' AND a.paused=0 AND g.paused=0 ORDER BY q.due_at,q.id LIMIT 8`).bind(now,now).all();
    if(result?.success!==true||!Array.isArray(result.results))return out;
    const groups=new Set(),work=[];
    for(const row of result.results){
      const route=ROUTES.find(r=>!r.blocked&&r.accountId===row.account_id);
      if(!route||groups.has(route.group)||!String(env.SOCIAL_INBOX_V2_READ_ACCOUNT_IDS??"").split(",").map(x=>x.trim()).includes(route.accountId))continue;
      groups.add(route.group);work.push({row,route});if(work.length>=2)break;
    }
    await Promise.all(work.map(async({row,route})=>{
      const keys=(ZERNIO_KEY_NAMES[route.group]??[]).map(n=>typeof env[n]==="string"?env[n].trim():"").filter(Boolean);
      if(new Set(keys).size!==1)return;
      const token=crypto.randomUUID(),start=clock();
      let lock;
      try{lock=await db.prepare("INSERT INTO social_inbox_read_guard VALUES(?,?,?) ON CONFLICT(credential_group) DO UPDATE SET lease_token=excluded.lease_token,until_at=excluded.until_at WHERE social_inbox_read_guard.until_at<=? RETURNING lease_token").bind(route.group,token,start+60000,start).all();}catch{return;}
      if(lock?.success!==true||lock.results?.length!==1||lock.results[0].lease_token!==token)return;
      let retryMs=0,done=false;
      try{
        out.checked++;
        if(!/^v1\.[a-f0-9]{24}\.[a-f0-9]{32,16000}$/.test(row.cipher??""))throw Error("invalid receipt work");
        const [,iv,cipher]=row.cipher.split(".");
        const p=JSON.parse(decoder.decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:unhex(iv),additionalData:aad(row)},await recheckKey(env),unhex(cipher))));
        if(!await validRecheck(env,row,p)||p.action!==row.action||p.attemptStartedAt!==row.reserved_at||row.expires_at!==p.attemptStartedAt+3600000)throw Error("receipt scope");
        const active=async()=>{
          const x=await db.prepare("SELECT 1 AS active FROM social_inbox_read_guard WHERE credential_group=? AND lease_token=? AND until_at>?").bind(route.group,token,clock()).first();
          return x?.active===1;
        };
        const tracked=async(u,o)=>{
          if(o?.method!=="GET"||!await active())throw Error("read lease unavailable");
          const response=await fetcher(u,o);
          if(response.status===429){
            const h=response.headers?.get?.("Retry-After"),n=h&&(/^\d+$/.test(h)?Number(h)*1000:Date.parse(h)-clock());
            retryMs=Math.max(retryMs,Number.isFinite(n)?Math.max(300000,Math.min(n,86400000)):300000);
          }
          return response;
        };
        let conversationId=p.conversationId;
        if(p.action==="comment-private"&&!conversationId)conversationId=await resolvePrivateConversation({event:p.event,recipientId:p.recipientId,key:keys[0],fetcher:tracked});
        const receipt=retryMs?null:await verifyV2Receipt({...p,key:keys[0],fetcher:tracked,conversationId,now:clock(),deferred:true});
        if(receipt?.verified===true&&receipt.status==="verified-sent"&&receipt.action===p.action&&receipt.event===p.event&&id(receipt.receiptId)&&(p.receiptId===undefined||p.receiptId===receipt.receiptId)&&await active()){
          const digest=await receiptDigestFor(p.event,p.action,receipt.receiptId,env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
          const settled=await createInboxStore(db).settle({id:row.id,attempt:row.attempt,status:"verified-sent",verified:true,receiptDigest:digest});
          if(settled.status==="verified-sent"){out.verified++;done=true;}
        }
      }catch{}
      finally{
        try{
          if(done)await db.prepare("DELETE FROM social_inbox_receipt_recheck WHERE id=? AND attempt=?").bind(row.id,row.attempt).run();
          else await db.prepare("UPDATE social_inbox_receipt_recheck SET due_at=? WHERE id=? AND attempt=?").bind(clock()+Math.max(300000,retryMs),row.id,row.attempt).run();
        }catch{}
        try{await db.prepare("UPDATE social_inbox_read_guard SET until_at=? WHERE credential_group=? AND lease_token=?").bind(clock()+retryMs,route.group,token).run();}catch{}
      }
    }));
  }catch{}
  return out;
}
