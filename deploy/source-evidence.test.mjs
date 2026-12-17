import {test} from "node:test";
import assert from "node:assert/strict";
import {inspectReleaseSource} from "./source-evidence.mjs";
import {CONFIG} from "./opentamin.mjs";
const C=CONFIG.release_execution.source_evidence,repo=CONFIG.source,p="/repos/"+repo,sha="a".repeat(40),now=()=>1797500000000;
function fixture(change=()=>{}){
 const base={head_sha:sha,head_branch:"main",event:"push",run_attempt:1,repository:{full_name:repo,id:10},head_repository:{full_name:repo,id:10},status:"completed"};
 const ci={...base,id:1,path:C.test_workflow,conclusion:"success"},h={...base,id:2,path:C.handoff_workflow,conclusion:"failure",referenced_workflows:[{path:C.attestor_path+"@"+C.attestor_sha,sha:C.attestor_sha}]};
 const jobs=names=>({total_count:names.length,jobs:names.map(name=>({name,status:"completed",conclusion:"success"}))});
 const d={[p+"/branches/main"]:{commit:{sha}},[p+"/pulls/3"]:{number:3,merged:true,merge_commit_sha:sha,base:{ref:"main",repo:{full_name:repo}},head:{sha:"b".repeat(40)},merged_by:{type:"User"}},[p+"/actions/runs/1"]:ci,[p+"/actions/runs/2"]:h,[p+"/actions/runs/1/attempts/1/jobs?per_page=100"]:jobs(C.required_ci_jobs),[p+"/actions/runs/2/attempts/1/jobs?per_page=100"]:jobs(C.required_handoff_jobs),[p+"/actions/runs/2/artifacts?per_page=100"]:{total_count:1,artifacts:[{id:4,name:C.artifact_name,expired:false,digest:"sha256:"+"c".repeat(64),expires_at:new Date(now()+60000).toISOString(),workflow_run:{id:2,head_sha:sha,head_branch:"main",repository_id:10,head_repository_id:10}}]}};
 change(d);return {ciRunId:1,handoffRunId:2,mergedPr:3,now,get:async k=>{if(!Object.hasOwn(d,k))throw Error("private error");return structuredClone(d[k]);}};
}
test("exact current source evidence survives a failed attestation but never grants admission",async()=>{
 const r=await inspectReleaseSource(fixture());assert.equal(r.sourceEvidenceOk,true);assert.equal(r.admissionAllowed,false);assert.equal(r.deploymentAllowed,false);assert.equal(r.artifact.id,4);
});
test("deny stale source, foreign repository, failed CI, unpinned workflow, ambiguous jobs and expired artifacts",async()=>{
 const cases=[
 [d=>d[p+"/pulls/3"].merge_commit_sha="d".repeat(40),"MERGE_UNVERIFIED"],
 [d=>d[p+"/actions/runs/1"].head_repository={full_name:"other/repo"},"CI_UNVERIFIED"],
 [d=>d[p+"/actions/runs/1"].conclusion="failure","CI_UNVERIFIED"],
 [d=>d[p+"/actions/runs/2"].referenced_workflows[0].sha="d".repeat(40),"ATTESTOR_UNVERIFIED"],
 [d=>d[p+"/actions/runs/1/attempts/1/jobs?per_page=100"].jobs[0].conclusion="failure","CI_JOBS_UNVERIFIED"],
 [d=>d[p+"/actions/runs/2/artifacts?per_page=100"].artifacts[0].expired=true,"ARTIFACT_UNVERIFIED"]
 ];for(const [mutate,blocker] of cases){const r=await inspectReleaseSource(fixture(mutate));assert.equal(r.sourceEvidenceOk,false);assert.equal(r.blocker,blocker);assert.equal(r.admissionAllowed,false);}
});
test("recheck main and attempt after reading evidence; redact transport errors",async()=>{
 const f=fixture(),get=f.get;let count=0;f.get=async k=>k===p+"/branches/main"&&++count===2?{commit:{sha:"d".repeat(40)}}:get(k);
 assert.equal((await inspectReleaseSource(f)).blocker,"SOURCE_MOVED");
 const err=await inspectReleaseSource({...fixture(),get:async()=>{throw Error("private credential");}});assert.equal(err.blocker,"SOURCE_EVIDENCE_UNAVAILABLE");assert.ok(!JSON.stringify(err).includes("private credential"));
});
