import {test} from "node:test";
import assert from "node:assert/strict";
import {inspectReleaseSource} from "./source-evidence.mjs";
import {CONFIG} from "./opentamin.mjs";
import {admitRequestedBuild} from "./release-run.mjs";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
const C=CONFIG.release_execution.source_evidence,repo=CONFIG.source,p="/repos/"+repo,sha="a".repeat(40),now=()=>1797500000000;
// Observed actual run 50928977914 uses the exact reviewed workflow blob, despite controller main advancing.
// Keep the real independent fixture separate from the configured policy so a stale pin cannot silently pass its own test.
const ownerPath="/repos/"+CONFIG.owner,attestor="c0c3c755797228df62396510455e36ee9340533e",controllerMain="1562ce5f8891ce0b3a35ca5097df6d0d57b7cda7",workflowBlob="95cdd81d2895df62ba2ebdd19a40bff492cfe952",workflowPath=".github/workflows/release-handoff.yml";
const deployTree="e".repeat(40),rootAt=ref=>ownerPath+"/contents?ref="+ref;
const ancestryPath=ownerPath+"/compare/"+attestor+"..."+controllerMain;
const fileAt=ref=>ownerPath+"/contents/"+workflowPath+"?ref="+ref;
function fixture(change=()=>{}){
 const base={head_sha:sha,head_branch:"main",event:"push",run_attempt:1,repository:{full_name:repo,id:10},head_repository:{full_name:repo,id:10},status:"completed"};
 const ci={...base,id:1,path:C.test_workflow,conclusion:"success"},h={...base,id:2,path:C.handoff_workflow,event:"workflow_dispatch",conclusion:"failure",referenced_workflows:[{path:C.attestor_path+"@"+attestor,sha:attestor}]};
 const jobs=names=>({total_count:names.length,jobs:names.map(name=>({name,status:"completed",conclusion:"success"}))});
 const d={[p+"/branches/main"]:{commit:{sha}},[p+"/pulls/3"]:{number:3,merged:true,merge_commit_sha:sha,base:{ref:"main",repo:{full_name:repo}},head:{sha:"b".repeat(40)},merged_by:{type:"User"}},[p+"/actions/runs/1"]:ci,[p+"/actions/runs/2"]:h,[p+"/actions/runs/1/attempts/1/jobs?per_page=100"]:jobs(C.required_ci_jobs),[p+"/actions/runs/2/attempts/1/jobs?per_page=100"]:jobs(C.required_handoff_jobs),[p+"/actions/runs/2/artifacts?per_page=100"]:{total_count:1,artifacts:[{id:4,name:C.artifact_name,expired:false,digest:"sha256:"+"c".repeat(64),expires_at:new Date(now()+60000).toISOString(),workflow_run:{id:2,head_sha:sha,head_branch:"main",repository_id:10,head_repository_id:10}}]}};
 Object.assign(d,{[ownerPath+"/branches/main"]:{commit:{sha:controllerMain}},[ancestryPath]:{status:"ahead",behind_by:0,base_commit:{sha:attestor},merge_base_commit:{sha:attestor}},[fileAt(attestor)]:{type:"file",path:workflowPath,sha:workflowBlob},[fileAt(controllerMain)]:{type:"file",path:workflowPath,sha:workflowBlob}});
 for(const ref of [attestor,controllerMain])d[rootAt(ref)]=[{type:"dir",name:"deploy",path:"deploy",sha:deployTree},{type:"file",name:"README.md",path:"README.md",sha:"f".repeat(40)}];
 change(d);return {ciRunId:1,handoffRunId:2,mergedPr:3,now,get:async k=>{if(!Object.hasOwn(d,k))throw Error("private error");return structuredClone(d[k]);}};
}
test("exact current source evidence survives a failed attestation but never grants admission",async()=>{
 const r=await inspectReleaseSource(fixture());assert.equal(r.sourceEvidenceOk,true);assert.equal(r.admissionAllowed,false);assert.equal(r.deploymentAllowed,false);assert.equal(r.artifact.id,4);assert.equal(r.attestorSha,attestor);assert.equal(r.controllerSha,controllerMain);assert.equal(r.workflowBlobSha,workflowBlob);
});
test("deny stale source, foreign repository, failed CI, unpinned workflow, ambiguous jobs and expired artifacts",async()=>{
 const cases=[
 [d=>d[p+"/pulls/3"].merge_commit_sha="d".repeat(40),"MERGE_UNVERIFIED"],
 [d=>d[p+"/actions/runs/1"].head_repository={full_name:"other/repo"},"CI_UNVERIFIED"],
 [d=>d[p+"/actions/runs/1"].conclusion="failure","CI_UNVERIFIED"],
 [d=>d[p+"/actions/runs/2"].referenced_workflows[0].sha="d".repeat(40),"ATTESTOR_UNVERIFIED"],
 [d=>d[ancestryPath].behind_by=1,"ATTESTOR_UNVERIFIED"],
 [d=>d[fileAt(attestor)].sha="d".repeat(40),"ATTESTOR_UNVERIFIED"],
 [d=>d[fileAt(controllerMain)].sha="d".repeat(40),"ATTESTOR_UNVERIFIED"],
 [d=>d[p+"/actions/runs/1/attempts/1/jobs?per_page=100"].jobs[0].conclusion="failure","CI_JOBS_UNVERIFIED"],
 [d=>d[p+"/actions/runs/2/artifacts?per_page=100"].artifacts[0].expired=true,"ARTIFACT_UNVERIFIED"]
 ];for(const [mutate,blocker] of cases){const r=await inspectReleaseSource(fixture(mutate));assert.equal(r.sourceEvidenceOk,false);assert.equal(r.blocker,blocker);assert.equal(r.admissionAllowed,false);}
});
test("a release build is started by a request; main CI only by the merge itself",async()=>{
 assert.equal(C.handoff_event,"workflow_dispatch");
 assert.equal((await inspectReleaseSource(fixture())).sourceEvidenceOk,true);
 for(const event of ["push","schedule","repository_dispatch",undefined])
  assert.equal((await inspectReleaseSource(fixture(d=>d[p+"/actions/runs/2"].event=event))).blocker,"HANDOFF_UNVERIFIED",String(event));
 assert.equal((await inspectReleaseSource(fixture(d=>d[p+"/actions/runs/1"].event="workflow_dispatch"))).blocker,"CI_UNVERIFIED");
});
test("the controller code at the pinned commit must be the one on controller main",async()=>{
 assert.equal((await inspectReleaseSource(fixture())).controllerTreeSha,deployTree);
 const moved=fixture(d=>{d[rootAt(controllerMain)][1].sha="1".repeat(40);});
 assert.equal((await inspectReleaseSource(moved)).sourceEvidenceOk,true,"a change outside deploy/ does not force the pin");
 // any script under deploy/ changes the tree hash
 for(const mutate of [d=>d[rootAt(attestor)][0].sha="d".repeat(40),d=>d[rootAt(controllerMain)][0].sha="d".repeat(40),d=>d[rootAt(attestor)].shift(),d=>d[rootAt(controllerMain)][0].type="file"]){
  const r=await inspectReleaseSource(fixture(mutate));
  assert.equal(r.sourceEvidenceOk,false);assert.equal(r.blocker,"ATTESTOR_UNVERIFIED");
 }
});
test("recheck main and attempt after reading evidence; redact transport errors",async()=>{
 const f=fixture(),get=f.get;let count=0;f.get=async k=>k===p+"/branches/main"&&++count===2?{commit:{sha:"d".repeat(40)}}:get(k);
 assert.equal((await inspectReleaseSource(f)).blocker,"SOURCE_MOVED");
 const err=await inspectReleaseSource({...fixture(),get:async()=>{throw Error("private credential");}});assert.equal(err.blocker,"SOURCE_EVIDENCE_UNAVAILABLE");assert.ok(!JSON.stringify(err).includes("private credential"));
});

test("controller workflow main must remain stable through independent evidence read",async()=>{
 const f=fixture(),get=f.get;let count=0;f.get=async k=>k===ownerPath+"/branches/main"&&++count===2?{commit:{sha:"d".repeat(40)}}:get(k);
 const r=await inspectReleaseSource(f);assert.equal(r.sourceEvidenceOk,false);assert.equal(r.blocker,"SOURCE_MOVED");assert.equal(r.admissionAllowed,false);
});

// Only the protected operator supplies the request, installed App reader and staging ledger.
function running(change=()=>{}){
 const f=fixture(d=>{
  const run=d[p+"/actions/runs/2"];
  Object.assign(run,{status:"in_progress",conclusion:null,run_started_at:new Date(now()-30_000).toISOString()});
  const j=d[p+"/actions/runs/2/attempts/1/jobs?per_page=100"];
  j.jobs.push({name:"handoff / attest",status:"in_progress",conclusion:null});j.total_count++;
  Object.assign(d[p+"/actions/runs/2/artifacts?per_page=100"].artifacts[0],{
   created_at:new Date(now()-5000).toISOString(),expires_at:new Date(now()+86400_000).toISOString()
  });
  d[p+"/actions/workflows/test.yml/runs?event=push&branch=main&head_sha="+sha+"&per_page=100"]={total_count:1,workflow_runs:[d[p+"/actions/runs/1"]]};
  change(d);
 });
 return {request:{sha,controller:controllerMain,ciRunId:1,handoffRunId:2,attempt:1,mergedPr:3},get:f.get,now};
}
function ledger(t){
 const db=new DatabaseSync(":memory:");t.after(()=>db.close());
 for(const name of ["0001_handoff","0002_handoff_worm","0003_handoff_artifact_kind","0004_canonical_run_identity"])
  db.exec(readFileSync(new URL("./migrations/"+name+".sql",import.meta.url),"utf8"));
 return {db,query:async(sql,params)=>db.prepare(sql).all(...params)};
}
test("delegated build admission is replay-safe, bounded and never permits deployment",async t=>{
 const {db,query}=ledger(t),f=running();
 const first=await admitRequestedBuild({...f,query});
 assert.equal(first.deploymentAllowed,false);
 assert.equal(first.expiresAt,now()/1000+600);
 assert.deepEqual(await admitRequestedBuild({...f,query,now:()=>now()+1000}),first);
 const [row]=db.prepare("SELECT * FROM handoff_approvals").all();
 assert.deepEqual({...row},{source_sha:sha,workflow_sha:attestor,run_id:"2",run_attempt:"1",
  artifact_kind:"release-build",evidence_ref:"https://github.com/"+repo+"/pull/3",expires_at:first.expiresAt});
 assert.equal(db.prepare("SELECT count(*) AS n FROM handoff_receipts").get().n,0);
 await assert.rejects(admitRequestedBuild({...f,query,now:()=>now()+601_000}),/admission/);
 assert.equal(db.prepare("SELECT expires_at FROM handoff_approvals").get().expires_at,first.expiresAt);
});
test("an owner request cannot substitute for a fresh, passing and active run",async()=>{
 const mutations=[
  d=>d[p+"/actions/runs/2"].status="completed",
  d=>d[p+"/actions/runs/2/attempts/1/jobs?per_page=100"].jobs[2].status="completed",
  d=>d[p+"/actions/runs/1"].conclusion="failure",
  d=>d[p+"/actions/runs/2"].event="push",
  d=>d[p+"/actions/runs/2/artifacts?per_page=100"].artifacts[0].created_at=new Date(now()-60_000).toISOString(),
  d=>d[rootAt(controllerMain)][0].sha="d".repeat(40),
  d=>{const page=d[p+"/actions/workflows/test.yml/runs?event=push&branch=main&head_sha="+sha+"&per_page=100"];
   page.total_count++;page.workflow_runs.push({...page.workflow_runs[0],id:4,conclusion:"failure"});}
 ];
 let calls=0;const query=async()=>{calls++;return [];};
 for(const change of mutations)await assert.rejects(admitRequestedBuild({...running(change),query}),/DENIED/);
 for(const wrong of [{attempt:2},{controller:"4".repeat(40)},{sha:"3".repeat(40)},{controller:undefined},{handoffRunId:1}]){
  const f=running();await assert.rejects(admitRequestedBuild({...f,query,request:{...f.request,...wrong}}),/DENIED/);
 }
 assert.equal(calls,0);
});
test("a competing admission or existing receipt cannot be overwritten or extended",async t=>{
 const {db,query}=ledger(t),f=running();
 db.prepare("INSERT INTO handoff_approvals VALUES(?,?,?,?,?,?,?)").run(sha,attestor,"9","1",now()/1000+300,"prior","release-build");
 await assert.rejects(admitRequestedBuild({...f,query}),/admission/);
 db.prepare("INSERT INTO handoff_receipts VALUES(?,?,?,?,?,?,?)").run("9","1",sha,attestor,"f".repeat(64),"prior",now()/1000);
 await assert.rejects(admitRequestedBuild({...f,query,now:()=>now()+310_000}),/admission/);
 assert.equal(db.prepare("SELECT count(*) AS n FROM handoff_approvals").get().n,1);
});
test("a lost acknowledgement resumes the same ledger row without leaking transport errors",async t=>{
 const {db,query}=ledger(t),f=running();
 const lost=async(...args)=>{await query(...args);throw Error("private transport details");};
 await assert.rejects(admitRequestedBuild({...f,query:lost}),e=>/ledger unavailable/.test(e.message)&&!e.message.includes("private transport"));
 const resumed=await admitRequestedBuild({...f,query,now:()=>now()+90_000});
 assert.equal(resumed.expiresAt,now()/1000+600);
 assert.equal(db.prepare("SELECT count(*) AS n FROM handoff_approvals").get().n,1);
});
