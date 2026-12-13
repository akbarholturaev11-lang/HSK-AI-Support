import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {prepareKnowledgeCorrection,correctionDigest} from "../scripts/prepare-knowledge-correction.mjs";
const old="a".repeat(40),main="b".repeat(40),file="android/README.md",now=Date.parse("2026-12-10T12:00:00Z");
function fixture(){
 const currentRaw=JSON.stringify({topic:"android",source_commit:old,source_files:[file],facts:["Old verified instruction.","Unchanged instruction."],updated_at:"2026-12-09T00:00:00.000Z"});
 const proposal={topic:"android",sourceCommit:main,baseDigest:createHash("sha256").update(currentRaw).digest("hex"),sourceFiles:[file],changes:[{before:"Old verified instruction.",after:"Corrected verified instruction.",sourceFiles:[file]}]};
 const approval={ownerVerified:true,digest:correctionDigest(proposal),reference:"owner-approved-test"};
 return {currentRaw,proposal,approval,verifiedMainCommit:main,verifiedFiles:[file],now};
}
test("approved correction preserves unchanged facts and creates exact backup plan",()=>{const f=fixture(),r=prepareKnowledgeCorrection(f),n=JSON.parse(r.nextRaw);assert.deepEqual(n.facts,["Corrected verified instruction.","Unchanged instruction."]);assert.equal(n.source_commit,main);assert.equal(r.previousRaw,f.currentRaw);assert.equal(r.activeKey,"knowledge/android.json");assert.ok(r.backupKey.includes(f.proposal.baseDigest));});
test("no approval, edited proposal, stale R2 base or stale main is blocked",()=>{for(const modify of [f=>f.approval.ownerVerified=false,f=>f.proposal.changes[0].after="Edited after approval.",f=>f.currentRaw+=" ",f=>f.verifiedMainCommit=old,f=>f.verifiedFiles=[]]){const f=fixture();modify(f);assert.throws(()=>prepareKnowledgeCorrection(f));}});
test("new fact append preserves previous record, missing source and deletion blocked",()=>{const f=fixture();f.proposal.changes=[{before:null,after:"Additional verified instruction.",sourceFiles:[file]}];f.approval.digest=correctionDigest(f.proposal);assert.equal(JSON.parse(prepareKnowledgeCorrection(f).nextRaw).facts.length,3);for(const change of [{before:"Old verified instruction.",after:"",sourceFiles:[file]},{before:"Never present.",after:"Replacement.",sourceFiles:[file]},{before:null,after:"Unverified.",sourceFiles:["fake.md"]},{before:null,after:"Unchanged instruction.",sourceFiles:[file]}]){const g=fixture();g.proposal.changes=[change];g.approval.digest=correctionDigest(g.proposal);assert.throws(()=>prepareKnowledgeCorrection(g));}});
test("reserved namespaces and unverified customer text cannot be a correction source",()=>{for(const topic of ["sync_state","private-social-feedback","../../general"]){const f=fixture();f.proposal.topic=topic;f.approval.digest=correctionDigest(f.proposal);assert.throws(()=>prepareKnowledgeCorrection(f));}const f=fixture();f.proposal.sourceFiles=[".env"];f.verifiedFiles=[".env"];f.approval.digest=correctionDigest(f.proposal);assert.throws(()=>prepareKnowledgeCorrection(f));});
