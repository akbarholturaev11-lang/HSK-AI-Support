// Read authoritative current-period team message meters using existing secret bindings.
// No write to the provider, new scheduler, AI, or release permission.
import {ROUTES,ZERNIO_KEY_NAMES} from "./social-inbox-routes.js";
const groups=Object.keys(ZERNIO_KEY_NAMES);
// Five-minute refresh cadence plus two missed intervals; local reservations remain atomic.
export const SOCIAL_USAGE_MAX_AGE=15*60000;
const monthOf=ms=>new Date(ms).toISOString().slice(0,7);
export function currentCycleCount(usage,billing,now){
  if(!Number.isSafeInteger(now)||usage?.usageBased!==true||billing?.billingSystem!=="metronome"||
     billing?.plan?.usageBased!==true||billing?.status?.hasAccess!==true||billing?.status?.suspended!==false)return null;
  const month=monthOf(now),start=Date.parse(month+"-01T00:00:00Z");
  const next=Date.UTC(new Date(now).getUTCFullYear(),new Date(now).getUTCMonth()+1,1);
  const a=Date.parse(billing.period?.start),b=Date.parse(billing.period?.end),n=usage.currentPeriod?.messages;
  // Actual current billing cycle may start mid-month (initial team period).
  // It must contain this observation and have the common UTC month-end reset.
  if(!Number.isFinite(a)||a<start||a>now||b!==next||!Number.isSafeInteger(n)||n<0)return null;
  return n;
}
export async function refreshSocialUsage(env,{clock=Date.now,fetcher=fetch}={}){
  if(env?.SOCIAL_INBOX_USAGE_REFRESH_ENABLED!=="true"||!env.DB?.prepare)return {status:"disabled"};
  const db=env.DB,now=clock(),month=monthOf(now),token=crypto.randomUUID();
  const keys=groups.map(g=>[...new Set(ZERNIO_KEY_NAMES[g].map(n=>typeof env[n]==="string"?env[n].trim():"").filter(Boolean))]);
  if(keys.some(k=>k.length!==1)||new Set(keys.map(k=>k[0])).size!==groups.length)return {status:"keys-unverified"};
  const marks=groups.map(()=>"?").join(",");
  // All-or-nothing group acquisition; don't race an existing pending/receipt
  // request or override a provider Retry-After. One short lease per group.
  const insert=groups.map(()=>"(?, ?, ?)").join(",");
  const lock=await db.prepare(`INSERT INTO social_inbox_read_guard(credential_group,lease_token,until_at)
    SELECT column1,column2,column3 FROM (VALUES ${insert})
    WHERE NOT EXISTS(SELECT 1 FROM social_inbox_read_guard WHERE credential_group IN (${marks}) AND until_at>?)
    ON CONFLICT(credential_group) DO UPDATE SET lease_token=excluded.lease_token,until_at=excluded.until_at
    RETURNING credential_group`).bind(...groups.flatMap(g=>[g,token,now+30000]),...groups,now).all();
  if(lock?.success!==true||!Array.isArray(lock.results)||lock.results.length!==groups.length)return {status:"busy"};
  const delays=new Map();
  let complete=false;
  try{
    async function get(group,key,path){
      try{
        const r=await fetcher("https://api.zernio.com/v2"+path,{method:"GET",headers:{Authorization:"Bearer "+key,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(4000)});
        if(r.status===429){
          const h=r.headers?.get?.("Retry-After"),n=h&&(/^\d+$/.test(h)?Number(h)*1000:Date.parse(h)-clock());
          delays.set(group,Number.isFinite(n)?Math.max(300000,Math.min(n,86400000)):300000);
          return null;
        }
        if(!r.ok){if([401,402,403,404].includes(r.status))delays.set(group,300000);return null;}
        return await r.json();
      }catch{return null;}
    }
    const counts=await Promise.all(groups.map(async(g,i)=>{
      const key=keys[i][0],routes=ROUTES.filter(r=>r.group===g&&!r.blocked);
      // A platform checkpoint can deactivate the first account without
      // invalidating its team's Zernio credential or billing meter.
      // Try another registered account in the SAME group only after an
      // authenticated exact inactive identity. Never bypass 401/403/429,
      // foreign IDs, transport failures, or missing group meter evidence.
      let verified=false;
      for(const route of routes){
        const account=await get(g,key,"/accounts/"+encodeURIComponent(route.accountId));
        if(account?.id!==route.accountId||account.platform!==route.platform||delays.has(g))return null;
        if(account.status==="connected"&&account.platformStatus==="active"){verified=true;break;}
      }
      if(!verified)return null;
      const u=await get(g,key,"/usage");if(!u)return null;
      const b=await get(g,key,"/billing");
      return currentCycleCount(u,b,now);
    }));
    const end=clock(),sum=counts.every(Number.isSafeInteger)?counts.reduce((a,b)=>a+b,0):null;
    if(!Number.isSafeInteger(sum)||sum<0||end<now||end-now>=25000||monthOf(end)!==month){
      // A newer failed refresh cannot leave an older snapshot authorized.
      await db.prepare("UPDATE social_inbox_usage_evidence SET complete=0 WHERE singleton=1 AND checked_at<=?").bind(now).run();
      return {status:"incomplete",verifiedGroups:counts.filter(Number.isSafeInteger).length};
    }
    const r=await db.prepare(`INSERT INTO social_inbox_usage_evidence(singleton,month,sent,checked_at,complete,evidence_ref)
      SELECT 1,?,?,?,1,? WHERE (SELECT count(*) FROM social_inbox_read_guard WHERE credential_group IN (${marks}) AND lease_token=? AND until_at>?)=?
      ON CONFLICT(singleton) DO UPDATE SET month=excluded.month,sent=CASE WHEN social_inbox_usage_evidence.month=excluded.month THEN MAX(social_inbox_usage_evidence.sent,excluded.sent) ELSE excluded.sent END,checked_at=excluded.checked_at,complete=1,evidence_ref=excluded.evidence_ref WHERE social_inbox_usage_evidence.checked_at<=excluded.checked_at`)
      .bind(month,sum,now,"zernio-v2-current-period:7-groups:"+new Date(now).toISOString(),...groups,token,end,groups.length).run();
    complete=r?.success===true&&r.meta?.changes===1;
    return {status:complete?"verified":"unverified",verifiedGroups:groups.length,...(complete?{observedSent:sum}:{})};
  }finally{
    // Release only our own leases, preserving provider cooldown on 429.
    const until=groups.map(g=>[g,clock()+(delays.get(g)??0)]);
    await db.prepare(`UPDATE social_inbox_read_guard SET until_at=CASE credential_group ${groups.map(()=>"WHEN ? THEN ?").join(" ")} ELSE until_at END WHERE lease_token=? AND credential_group IN (${marks})`).bind(...until.flat(),token,...groups).run();
  }
}
