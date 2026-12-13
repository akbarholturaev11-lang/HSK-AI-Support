import {exactPendingKey} from "./social-inbox-recovery.js";
import {locatorFromWebhook,sealLocator} from "./social-inbox-locator.js";
// Staged ingress only: no AI, no external fetch, no send, no Telegram tables.
import {routeFor,ROUTES} from "./social-inbox-routes.js";
import {SOCIAL_DM_QUIET_MS} from "./social-inbox-pending.js";
const encoder=new TextEncoder();
const MAX_BYTES=65536, MAX_AGE=72*3600000, FUTURE=5*60000;
const types=new Set(["comment.received","message.received","message.sent"]);
const meta=new Set(["instagram","facebook"]);
const groups=new Set(ROUTES.map(r=>r.group));
const validId=x=>typeof x==="string"&&x.length>0&&x.length<=128&&/^[A-Za-z0-9_.:-]+$/.test(x);
const respond=(status)=>new Response(null,{status,headers:{"cache-control":"no-store"}});
const secretName=group=>"SOCIAL_INBOX_WEBHOOK_SECRET_"+group.toUpperCase().replaceAll("-","_");
function keyValid(x){return typeof x==="string"&&encoder.encode(x).length>=32;}
async function key(secret){return crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);}
async function eventKey(secret,group,id){
  const bytes=await crypto.subtle.sign("HMAC",await key(secret),encoder.encode(JSON.stringify(["webhook",group,id])));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
}
async function boundedBody(req){
  if(req.headers.has("content-length")){
    const len=Number(req.headers.get("content-length"));
    if(!Number.isSafeInteger(len)||len<0||len>MAX_BYTES)throw Error("size");
  }
  if(!req.body)throw Error("body");
  const reader=req.body.getReader(),chunks=[];let n=0;
  try{
    while(true){const r=await reader.read();if(r.done)break;n+=r.value.byteLength;if(n>MAX_BYTES){await reader.cancel();throw Error("size");}chunks.push(r.value);}
  }finally{reader.releaseLock();}
  const all=new Uint8Array(n);let pos=0;for(const c of chunks){all.set(c,pos);pos+=c.length;}return all;
}
export async function handleSocialWebhook(req,env,group,{now=Date.now(),onAccepted}={}){
  if(req.method!=="POST"||!groups.has(group)||env.SOCIAL_INBOX_INGRESS_ENABLED!=="true")return respond(404);
  const secret=env[secretName(group)],dedupe=env.SOCIAL_INBOX_EVENT_HMAC_SECRET;
  if(!keyValid(secret)||!keyValid(dedupe)||secret===dedupe||!env.DB?.prepare)return respond(503);
  const sig=req.headers.get("X-Zernio-Signature");
  if(!/^[a-f0-9]{64}$/.test(sig??""))return respond(401);
  let raw;
  try{raw=await boundedBody(req);}catch{return respond(413);}
  try{
    const signature=Uint8Array.from(sig.match(/../g),v=>parseInt(v,16));
    if(!await crypto.subtle.verify("HMAC",await key(secret),signature,raw))return respond(403);
  }catch{return respond(403);}
  let p;
  try{p=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw));}catch{return respond(400);}
  if(!p||typeof p!=="object"||!validId(p.id)||p.id!==req.headers.get("X-Zernio-Event-Id")||p.event!==req.headers.get("X-Zernio-Event"))return respond(400);
  // Signed sample events never reach D1 or a sender.
  if(p.test===true||p.event==="webhook.test")return respond(204);
  if(!types.has(p.event))return respond(422);
  if(!validId(p.account?.id)||typeof p.account?.platform!=="string"||
    (p.account.accountId!==undefined&&p.account.accountId!==p.account.id))return respond(400);
  const route=routeFor(group,p.account.id,p.account.platform);
  if(!route)return respond(403);
  if(p.event!=="comment.received"&&!meta.has(route.platform))return respond(422); // TikTok DM not verified
  if(p.event==="comment.received"&&(!p.comment||!p.post))return respond(400);
  if(p.event!=="comment.received"&&(!p.message||!p.conversation))return respond(400);
  const at=typeof p.timestamp==="string"?Date.parse(p.timestamp):NaN;
  if(!Number.isSafeInteger(now)||!Number.isFinite(at)||at>now+FUTURE)return respond(400);
  // Provider retry ladder is about 51h. Ignore authenticated events older than 72h, no historic replies.
  if(now-at>MAX_AGE)return respond(204);
  try{
    // Account-level notification only: no payload content or user-level identifier persisted.
    // The worker must fetch fresh scoped candidate/history before a future send.
    let id=await eventKey(dedupe,group,p.id);
    let r;
    const delay=env.SOCIAL_INBOX_EXACT_READ_ENABLED==="true"&&env.SOCIAL_INBOX_DEBOUNCE_ENABLED==="true"&&p.event==="message.received"?SOCIAL_DM_QUIET_MS:0;
    if(env.SOCIAL_INBOX_EXACT_READ_ENABLED==="true"){
      const loc=locatorFromWebhook(p,route);
      if(!loc)return respond(422);
      if(loc.kind!=="skip")id=await exactPendingKey(route,loc,dedupe);
      const row={event_key:id,account_id:route.accountId,event_type:p.event,occurred_at:at};
      const cipher=await sealLocator(loc,row,env.SOCIAL_INBOX_LOCATOR_KEY);
      r=await env.DB.prepare("INSERT OR IGNORE INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at,locator_cipher) VALUES(?,?,?,?,?,?,?)").bind(id,route.accountId,p.event,at,now,now+delay,cipher).run();
    }else{
      r=await env.DB.prepare("INSERT OR IGNORE INTO social_inbox_pending(event_key,account_id,event_type,occurred_at,received_at,available_at) VALUES(?,?,?,?,?,?)").bind(id,route.accountId,p.event,at,now,now).run();
    }
    if(r?.success!==true||![0,1].includes(r.meta?.changes))return respond(503);
    if(r.meta.changes===1&&typeof onAccepted==="function"){try{onAccepted(delay);}catch{ /* cron recovery */ }}
    return respond(204); // acknowledged only after durable insert/dedup
  }catch{return respond(503);}
}
