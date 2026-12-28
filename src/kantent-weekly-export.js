// One read-only fixed export; existing Support cron produces it. No public KB reader.
import {validateSocialFeedback} from './kantent-weekly-schema.js';
const DAY=86400000,MAX=200000,PATH='/internal/kantent/feedback/weekly';
const response=(status,value)=>Response.json(value,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const hex=ab=>Array.from(new Uint8Array(ab),n=>n.toString(16).padStart(2,'0')).join('');
export async function kantentWeekly(request,env,now=Date.now()){
 const u=new URL(request.url);
 if(u.pathname!==PATH)return null;
 // The fixed route remains unavailable until the producer and its single export token are configured.
 const expected=env.KANTENT_WEEKLY_TOKEN_SHA256;
 if(env.SOCIAL_INBOX_FEEDBACK_ENABLED!=='true'||!env.KB?.get||typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected))return response(404,{error:'unavailable'});
 if(request.method!=='GET'||u.search)return response(400,{error:'invalid_request'});
 const auth=request.headers.get('authorization')||'';
 if(!/^Bearer [A-Za-z0-9_-]{43}$/.test(auth))return response(401,{error:'unauthorized'});
 const actual=hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(auth.slice(7))));
 if(actual!==expected)return response(401,{error:'unauthorized'});
 const end=Math.floor((now-3*3600000)/DAY)*DAY,expectedEnd=new Date(end).toISOString(),key='private-social-feedback/v1/weekly/'+new Date(end-DAY).toISOString().slice(0,10)+'.json';
 try{
  const obj=await env.KB.get(key);if(!obj||!Number.isSafeInteger(obj.size)||obj.size<1||obj.size>MAX)return response(503,{error:'fresh_aggregate_unavailable'});
  const bytes=await obj.arrayBuffer();if(bytes.byteLength!==obj.size)return response(503,{error:'fresh_aggregate_unavailable'});
  const v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  validateSocialFeedback(v,{authenticated:true,expectedEnd,days:7,now});
  return response(200,v);
 }catch{return response(503,{error:'fresh_aggregate_unavailable'})}
}
