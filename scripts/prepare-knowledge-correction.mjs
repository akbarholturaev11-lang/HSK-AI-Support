// Offline helper for the existing KB Sync operator, never imported by the Worker.
// Caller independently verifies source files at main, current R2 bytes and explicit owner approval.
// No network, R2 write, new agent, inferred facts or approval based on customer text.
import {createHash} from "node:crypto";
import {KNOWLEDGE_TOPICS} from "../src/knowledge.js";
const sha=x=>typeof x==="string"&&/^[a-f0-9]{40}$/.test(x);
const digest=x=>createHash("sha256").update(x).digest("hex");
const fact=x=>typeof x==="string"&&x===x.trim()&&x.length>=1&&x.length<=450&&!/[\x00-\x1f\x7f]/.test(x);
const path=x=>typeof x==="string"&&x.length<=300&&/^[a-zA-Z0-9_.\/-]+$/.test(x)&&!x.startsWith("/")&&!x.split("/").some(v=>!v||v==="."||v==="..")&&!/(?:^|\/)(?:\.env[^/]*|secrets?|credentials?)(?:\/|$)/i.test(x);
const validFacts=a=>Array.isArray(a)&&a.length>=1&&a.length<=24&&a.every(fact)&&new Set(a).size===a.length;
const validPaths=a=>Array.isArray(a)&&a.length>=1&&a.length<=40&&a.every(path)&&new Set(a).size===a.length;
export function correctionDigest(proposal){
 return digest(JSON.stringify([proposal.topic,proposal.sourceCommit,proposal.baseDigest,proposal.changes,proposal.sourceFiles]));
}
export function prepareKnowledgeCorrection({currentRaw,proposal,approval,verifiedMainCommit,verifiedFiles,now=Date.now()}={}){
 if(typeof currentRaw!=="string"||currentRaw.length>64000||!proposal||!KNOWLEDGE_TOPICS.includes(proposal.topic)||!sha(verifiedMainCommit)||proposal.sourceCommit!==verifiedMainCommit||!validPaths(proposal.sourceFiles)||!Array.isArray(verifiedFiles)||!proposal.sourceFiles.every(x=>verifiedFiles.includes(x))||!Number.isSafeInteger(now))throw Error("verified current main source required");
 if(digest(currentRaw)!==proposal.baseDigest)throw Error("stale R2 base; re-review");
 if(approval?.ownerVerified!==true||approval.digest!==correctionDigest(proposal)||typeof approval.reference!=="string"||!approval.reference.trim()||approval.reference.length>300)throw Error("exact owner approval required");
 const previous=JSON.parse(currentRaw),topic=proposal.topic;
 if(previous.topic!==topic||!sha(previous.source_commit)||!validFacts(previous.facts)||!validPaths(previous.source_files))throw Error("invalid current knowledge record");
 if(!Array.isArray(proposal.changes)||proposal.changes.length<1||proposal.changes.length>8)throw Error("invalid correction changes");
 const next=previous.facts.slice(),touched=new Set();
 for(const change of proposal.changes){
   if(!change||!fact(change.after)||!validPaths(change.sourceFiles)||!change.sourceFiles.every(x=>proposal.sourceFiles.includes(x)))throw Error("unsupported change");
   if(change.before===null){if(next.includes(change.after))throw Error("duplicate fact");next.push(change.after);continue;}
   if(!fact(change.before)||touched.has(change.before)||!previous.facts.includes(change.before)||change.before===change.after)throw Error("invalid old fact");
   const index=next.indexOf(change.before);
   if(index<0||next.includes(change.after))throw Error("conflicting change");
   touched.add(change.before);next[index]=change.after;
 }
 if(!validFacts(next)||next.length<previous.facts.length)throw Error("knowledge regression");
 // Preserve existing record metadata and all unchanged facts. Never alter sync_state.json.
 const record={...previous,topic,facts:next,source_commit:verifiedMainCommit,source_files:[...new Set([...previous.source_files,...proposal.sourceFiles])],updated_at:new Date(now).toISOString()};
 if(!validPaths(record.source_files))throw Error("source list requires review");
 return {topic,activeKey:"knowledge/"+topic+".json",backupKey:"knowledge/backup/"+topic+"-"+proposal.baseDigest+".json",previousRaw:currentRaw,nextRaw:JSON.stringify(record,null,2)+"\n",baseDigest:proposal.baseDigest,approvalDigest:approval.digest,sourceCommit:verifiedMainCommit};
}
