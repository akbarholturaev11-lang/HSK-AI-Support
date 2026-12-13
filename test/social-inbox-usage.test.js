import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {currentCycleCount,refreshSocialUsage} from "../src/social-inbox-usage.js";
import {ROUTES,ZERNIO_KEY_NAMES} from "../src/social-inbox-routes.js";
const now=Date.parse("2026-12-11T03:30:00Z"),groups=Object.keys(ZERNIO_KEY_NAMES);
const u=n=>({usageBased:true,currentPeriod:{messages:n}});
const b=(start="2026-12-01T00:00:00Z",end="2027-01-01T00:00:00Z")=>({billingSystem:"metronome",plan:{usageBased:true},status:{hasAccess:true,suspended:false},period:{start,end}});
function fixture(){
 const db=new DatabaseSync(":memory:");for(const p of ["005_social_inbox_read_health.sql","014_social_inbox_policy.sql"])db.exec(readFileSync(new URL("../migrations/"+p,import.meta.url),"utf8"));
 const DB={prepare(sql){return {bind(...args){const s=db.prepare(sql);return {async all(){return {success:true,results:s.all(...args)}},async run(){return {success:true,meta:{changes:Number(s.run(...args).changes)}}}}}}}};
 const env={DB,SOCIAL_INBOX_USAGE_REFRESH_ENABLED:"true"};for(const [i,g] of groups.entries())env[ZERNIO_KEY_NAMES[g][0]]="key-"+i;
 const calls=[];let failure,amount=1;const inactive=new Set(),foreign=new Set();
 const fetcher=async(url,opt)=>{const x=new URL(url),i=Number(opt.headers.Authorization.split("key-")[1]);calls.push({path:x.pathname,i,method:opt.method});if(failure&&failure.i===i&&failure.path===x.pathname)return {ok:false,status:failure.code,headers:new Headers({"Retry-After":"600"})};let data;
 if(x.pathname.startsWith("/v2/accounts/")){const r=ROUTES.find(r=>r.group===groups[i]&&!r.blocked&&x.pathname.endsWith("/"+r.accountId));if(!r)throw Error("wrong group");data={id:foreign.has(r.accountId)?"foreign":r.accountId,platform:r.platform,status:inactive.has(r.accountId)?"disconnected":"connected",platformStatus:inactive.has(r.accountId)?"inactive":"active"};}
 else if(x.pathname==="/v2/usage")data=u(amount);
 else if(x.pathname==="/v2/billing")data=b(i>4?"2026-12-07T07:00:00Z":undefined);
 else throw Error("unexpected request");
 return {ok:true,status:200,json:async()=>data};};
 return {db,env,calls,run:(at=now)=>refreshSocialUsage(env,{clock:()=>at,fetcher}),fail:(x)=>failure=x,amount:(n)=>amount=n,inactive,foreign};
}
test("actual partial initial billing cycle shares month reset; reject wrong end, inaccessible or noninteger",()=>{
 assert.equal(currentCycleCount(u(0),b("2026-12-07T07:00:00Z"),now),0);
 for(const q of [b("2026-12-12T00:00:00Z"),b("2026-11-30T00:00:00Z"),b(undefined,"2027-01-02T00:00:00Z"),{...b(),status:{hasAccess:true,suspended:true}},{...b(),billingSystem:"stripe"}])assert.equal(currentCycleCount(u(1),q,now),null);
 assert.equal(currentCycleCount(u("1"),b(),now),null);
});
test("all seven scoped team meters populate one monotonic monthly evidence row; GET only",async()=>{
 const f=fixture();assert.equal((await f.run()).status,"verified");assert.equal(f.calls.length,21);assert.ok(f.calls.every(c=>c.method==="GET"));
 assert.deepEqual({...f.db.prepare("SELECT month,sent,complete FROM social_inbox_usage_evidence").get()},{month:"2026-12",sent:7,complete:1});
 f.amount(0);assert.equal((await f.run(now+1000)).status,"verified");assert.equal(f.db.prepare("SELECT sent FROM social_inbox_usage_evidence").get().sent,7);
});
test("partial meter fails closed and respects shared rate limit; no requests while another lease is held",async()=>{
 const f=fixture();assert.equal((await f.run()).status,"verified");
 f.fail({i:0,path:"/v2/usage",code:429});assert.equal((await f.run(now+1000)).status,"incomplete");
 assert.equal(f.db.prepare("SELECT complete FROM social_inbox_usage_evidence").get().complete,0);
 assert.equal(f.db.prepare("SELECT until_at FROM social_inbox_read_guard WHERE credential_group=?").get(groups[0]).until_at,now+1000+600000);
 const calls=f.calls.length;assert.equal((await f.run(now+2000)).status,"busy");assert.equal(f.calls.length,calls);
});
test("default off and duplicate/missing credentials issue no requests",async()=>{
 const f=fixture();delete f.env.SOCIAL_INBOX_USAGE_REFRESH_ENABLED;assert.equal((await f.run()).status,"disabled");
 f.env.SOCIAL_INBOX_USAGE_REFRESH_ENABLED="true";f.env[ZERNIO_KEY_NAMES[groups[1]][0]]=f.env[ZERNIO_KEY_NAMES[groups[0]][0]];assert.equal((await f.run()).status,"keys-unverified");assert.equal(f.calls.length,0);
});

test("inactive representative does not block other healthy accounts: exact alternate in same team verifies full meter",async()=>{
 const f=fixture();
 for(const group of ["ru-primary","ru-expert"])f.inactive.add(ROUTES.find(r=>r.group===group).accountId);
 assert.equal((await f.run()).status,"verified");
 assert.equal(f.calls.length,23);
 assert.equal(f.calls.filter(x=>x.path==="/v2/usage").length,7);
 assert.deepEqual({...f.db.prepare("SELECT sent,complete FROM social_inbox_usage_evidence").get()},{sent:7,complete:1});
});
test("foreign representative, inactive entire group or permission failure still fails closed",async()=>{
 for(const kind of ["foreign","inactive","forbidden","rate"]){
  const f=fixture(),routes=ROUTES.filter(r=>r.group==="ru-primary");
  assert.equal((await f.run()).status,"verified");f.calls.length=0;
  if(kind==="foreign")f.foreign.add(routes[0].accountId);
  if(kind==="inactive")routes.forEach(r=>f.inactive.add(r.accountId));
  if(kind==="forbidden"||kind==="rate")f.fail({i:groups.indexOf("ru-primary"),path:"/v2/accounts/"+routes[0].accountId,code:kind==="rate"?429:403});
  assert.equal((await f.run(now+1000)).status,"incomplete");
  assert.equal(f.db.prepare("SELECT complete FROM social_inbox_usage_evidence").get().complete,0);
  assert.equal(f.calls.filter(x=>x.i===groups.indexOf("ru-primary")&&x.path==="/v2/usage").length,0);
  assert.equal(f.calls.filter(x=>x.i===groups.indexOf("ru-primary")&&x.path.startsWith("/v2/accounts/")).length,kind==="inactive"?2:1);
 }
});
