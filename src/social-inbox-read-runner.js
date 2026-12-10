// Opt-in diagnostic only. No send, AI, new scheduler or public report endpoint.
import {ROUTES} from "./social-inbox-routes.js";
import {createPendingStore} from "./social-inbox-pending.js";
import {inspectV2} from "./social-inbox-v2-read.js";
const names={"ru-primary":["ZERNIO_RU_API_KEY","ZERNIO_API_KEY"],"tg-primary":["ZERNIO_TG_API_KEY"],"tiktok-telegram":["ZERNIO_TIKTOK_TELEGRAM_API_KEY"],"tiktok-facebook":["ZERNIO_TIKTOK_FACEBOOK_API_KEY"],"ru-facebook-threads":["ZERNIO_RU_FACEBOOK_THREADS_API_KEY"],"ru-expert":["ZERNIO_EXPERT_API_KEY"],"uz-instagram-tiktok":["ZERNIO_UZ_INSTAGRAM_TIKTOK_API_KEY"]};
const enabled=e=>e.SOCIAL_INBOX_READ_ENABLED==="true"&&e.SOCIAL_INBOX_INGRESS_ENABLED==="true"&&e.DB?.prepare;
const allowed=(e,r)=>r&&!r.blocked&&String(e.SOCIAL_INBOX_V2_READ_ACCOUNT_IDS??"").split(",").map(x=>x.trim()).includes(r.accountId);
async function readRoute(env,r,channel,{clock,fetcher}){
  if(!allowed(env,r))return {status:"disabled"};
  const keys=(names[r.group]??[]).map(n=>typeof env[n]==="string"?env[n].trim():"").filter(Boolean);
  if(new Set(keys).size!==1)return {status:"disabled"};
  const now=clock(),token=crypto.randomUUID(),db=env.DB;
  const lock=await db.prepare("INSERT INTO social_inbox_read_guard VALUES(?,?,?) ON CONFLICT(credential_group) DO UPDATE SET lease_token=excluded.lease_token,until_at=excluded.until_at WHERE social_inbox_read_guard.until_at<=? RETURNING lease_token").bind(r.group,token,now+60000,now).all();
  if(lock?.success!==true||!Array.isArray(lock.results))throw Error("read guard unavailable");
  if(lock.results.length!==1||lock.results[0].lease_token!==token)return {status:"cooldown"};
  let result;
  try{
    result=await inspectV2({route:r,key:keys[0],channel,fetcher,now});
    const q=await db.prepare("INSERT INTO social_inbox_read_health VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id,channel) DO UPDATE SET checked_at=excluded.checked_at,status=excluded.status,requests=excluded.requests,candidate=excluded.candidate,answered=excluded.answered,unknown_count=excluded.unknown_count WHERE social_inbox_read_health.checked_at<=excluded.checked_at").bind(r.accountId,channel,now,result.status,result.requests,result.candidate,result.answered,result.unknown).run();
    if(q?.success!==true)throw Error("read health unavailable");
    return result;
  }finally{
    const delay=result?.status==="rate-limited"?result.retryMs:result?.status==="permission"?300000:60000;
    const q=await db.prepare("UPDATE social_inbox_read_guard SET until_at=? WHERE credential_group=? AND lease_token=?").bind(clock()+delay,r.group,token).run();
    if(q?.success!==true)throw Error("read guard unavailable");
  }
}
export async function processPendingRead(env,{clock=Date.now,fetcher=fetch}={}){
  if(!enabled(env))return {status:"disabled"};
  const p=createPendingStore(env.DB),now=clock(),item=await p.claim(now);
  if(!item)return {status:"empty"};
  let result={status:"disabled"},outcome="review";
  try{
    const r=ROUTES.find(x=>x.accountId===item.account_id);
    if(allowed(env,r)&&now-item.occurred_at<=72*3600000){
      result=await readRoute(env,r,item.event_type==="comment.received"?"comments":"dm",{clock,fetcher});
      outcome=result.status==="sample-ok"?"done":["retry","rate-limited","cooldown"].includes(result.status)?"retry-read":"review";
    }
  }catch{result={status:"retry"};outcome="retry-read";}
  const ok=await p.finish({eventKey:item.event_key,token:item.lease_token,now:clock(),outcome});
  return {status:ok?result.status:"lease-expired"};
}
export function fallbackRoutes(now){
  const buckets=[[],[],[]],groups=[new Set(),new Set(),new Set()];
  for(const r of ROUTES.filter(x=>!x.blocked)){
    const i=[0,1,2].filter(n=>!groups[n].has(r.group)).sort((a,b)=>buckets[a].length-buckets[b].length||a-b)[0];
    if(i===undefined)throw Error("invalid fallback scope");
    buckets[i].push(r);groups[i].add(r.group);
  }
  return buckets[Math.floor(now/300000)%3];
}
export async function runSocialReadCron(env,{clock=Date.now,fetcher=fetch,scheduledTime=clock()}={}){
  if(!enabled(env))return {status:"disabled"};
  const start=clock();
  await createPendingStore(env.DB).sweep(start);
  await processPendingRead(env,{clock,fetcher});
  // Nominal account sample every 15 min; alternate Meta channels (30 min/channel).
  for(const r of fallbackRoutes(scheduledTime).slice(0,4)){
    if(clock()-start>=20000)break;
    const channel=["instagram","facebook"].includes(r.platform)&&Math.floor(scheduledTime/900000)%2===1?"dm":"comments";
    try{await readRoute(env,r,channel,{clock,fetcher});}catch{}
  }
  return {status:"sample-finished"};
}
