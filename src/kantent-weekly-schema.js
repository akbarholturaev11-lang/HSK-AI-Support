// Mirrored pure Kantent aggregate contract from 1cd60f3f. No provider or filesystem calls.
// Offline consumer of authenticated Support R2 aggregate reports, not a sender.
const day=86400000;
const metrics=["observed_events","exact_candidates","previously_answered","review_or_blocked","verified_public","verified_dm","unresolved_actions"];
const unknowns=["totalProviderInbound","uniquePeople","manualReplies","responseLatency","individualClicks","reminderOutcomes","signups","firstLessons","proPurchases"];
const topics=new Set(["unknown","download","install","pricing","product","positive","education-review","price-objection","technical-issue","private-payment-account","payments","subscriptions","accounts","android","pwa","telegram","general"]);
const platforms=new Set(["instagram","facebook","tiktok","threads","youtube"]);
const languages=new Set(["ru","tg","uz"]);
const count=n=>Number.isSafeInteger(n)&&n>=0;
const exactKeys=(v,keys)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const iso=s=>typeof s==="string"&&Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s;
export function validateSocialFeedback(report,{authenticated=false,expectedEnd,days=1,now=Date.now()}={}){
 if(authenticated!==true||![1,7].includes(days)||!iso(expectedEnd)||!Number.isSafeInteger(now))throw Error("authenticated expected report window required");
 if(!exactKeys(report,["schemaVersion","source","window","coverage","counts","groups","ai","unknown","generatedAt"])||report.schemaVersion!==1||report.source!=="support-d1-observed-inbox"||report.coverage!=="observed-only-not-provider-complete")throw Error("invalid report provenance/schema");
 const w=report.window,end=Date.parse(expectedEnd);
 if(!exactKeys(w,["start","endExclusive","basis"])||w.basis!=="local-received-cohort-UTC"||w.endExclusive!==expectedEnd||end%day!==0||!iso(w.start)||Date.parse(w.start)!==end-days*day||!iso(report.generatedAt)||Date.parse(report.generatedAt)<end||Date.parse(report.generatedAt)>now||now-Date.parse(report.generatedAt)>48*3600000)throw Error("invalid or stale report window");
 if(!exactKeys(report.counts,metrics)||!metrics.every(k=>count(report.counts[k]))||!exactKeys(report.ai,["reservedCalls","reservedNeurons"])||!Object.values(report.ai).every(count)||!exactKeys(report.unknown,unknowns)||!unknowns.every(k=>report.unknown[k]===null))throw Error("invalid aggregate metrics");
 if(!Array.isArray(report.groups)||report.groups.length>5*3*2*topics.size)throw Error("invalid groups");
 const seen=new Set(),sums=Object.fromEntries(metrics.map(k=>[k,0]));
 for(const r of report.groups){
  if(!exactKeys(r,["platform","language","channel","topic",...metrics])||!platforms.has(r.platform)||!languages.has(r.language)||!["comment","dm"].includes(r.channel)||!topics.has(r.topic)||!metrics.every(k=>count(r[k]))||r.observed_events===0||["exact_candidates","previously_answered","review_or_blocked","verified_public","verified_dm"].some(k=>r[k]>r.observed_events)||r.unresolved_actions>2*r.observed_events)throw Error("invalid aggregate row");
  const key=[r.platform,r.language,r.channel,r.topic].join("/");
  if(seen.has(key))throw Error("duplicate aggregate row");
  seen.add(key);
  for(const k of metrics){sums[k]+=r[k];if(!count(sums[k]))throw Error("aggregate overflow");}
 }
 if(metrics.some(k=>sums[k]!==report.counts[k]))throw Error("aggregate totals mismatch");
 return report;
}
