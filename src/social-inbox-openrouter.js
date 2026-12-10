// Fixed zero-price OpenRouter router. No paid fallback, no configurable endpoint/model.
const hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
export const openRouterReady=e=>e?.SOCIAL_INBOX_OPENROUTER_ENABLED==="true"&&typeof e.SOCIAL_INBOX_OPENROUTER_API_KEY==="string"&&e.SOCIAL_INBOX_OPENROUTER_API_KEY.trim().length>0;
export async function reserveOpenRouterFree(db,{id,now,primaryFailed=false}={}){
  if(!db?.batch||!hash(id)||!Number.isSafeInteger(now))return false;
  const day=new Date(now).toISOString().slice(0,10);
  try{
    // At most one fallback per event. Direct fallback claims the shared primary attempt ID too.
    // 40/day and 10/rolling minute are local ceilings, not account-wide remaining quota.
    const r=await db.batch([
      db.prepare(`INSERT INTO social_inbox_openrouter_attempts(id,day,created_at)
        SELECT ?,?,? WHERE (SELECT count(*) FROM social_inbox_openrouter_attempts WHERE day=?)<40
        AND (SELECT count(*) FROM social_inbox_openrouter_attempts WHERE created_at>?)<10
        AND ((?=1 AND EXISTS(SELECT 1 FROM social_inbox_ai_attempts WHERE id=?))
        OR (?=0 AND NOT EXISTS(SELECT 1 FROM social_inbox_ai_attempts WHERE id=?)))
        ON CONFLICT DO NOTHING`).bind(id,day,now,day,now-60000,primaryFailed?1:0,id,primaryFailed?1:0,id),
      db.prepare("INSERT OR IGNORE INTO social_inbox_ai_attempts(id,day,created_at) SELECT ?,?,? WHERE changes()=1").bind(id,day,now)
    ]);
    return r?.length===2&&r.every(x=>x.success===true)&&r[0].meta?.changes===1;
  }catch{return false;}
}
export async function callOpenRouterFree(env,{system,input,fetcher=fetch}={}){
  if(!openRouterReady(env)||typeof system!=="string"||typeof input!=="string"||!input.trim()||input.length>600)return null;
  try{
    const r=await fetcher("https://openrouter.ai/api/v1/chat/completions",{method:"POST",redirect:"error",signal:AbortSignal.timeout(6500),
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+env.SOCIAL_INBOX_OPENROUTER_API_KEY.trim()},
      body:JSON.stringify({model:"openrouter/free",messages:[{role:"system",content:system},{role:"user",content:input}],max_tokens:450,temperature:0.2,stream:false,response_format:{type:"json_object"},provider:{max_price:{prompt:0,completion:0,request:0,image:0},data_collection:"deny",zdr:true,require_parameters:true}})});
    if(!r.ok)return null;
    const d=await r.json();
    if(typeof d?.model!=="string"||!(d.model==="openrouter/free"||d.model.endsWith(":free"))||d.error||d.usage?.cost!=null&&Number(d.usage.cost)!==0||d.choices?.length!==1||d.choices[0].finish_reason!=="stop")return null;
    return d;
  }catch{return null;}
}
