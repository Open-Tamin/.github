// Independent read-only source evidence. The existing installed App's reader is
// supplied by its custodian; this module never acquires credentials or grants admission.
import {CONFIG} from "./opentamin.mjs";
const C=CONFIG.release_execution.source_evidence,repo=CONFIG.source;
const hex=/^[a-f0-9]{40}$/,digest=/^sha256:[a-f0-9]{64}$/;
const id=v=>Number.isSafeInteger(v)&&v>0;
const sha=v=>typeof v==="string"&&hex.test(v);
const path="/repos/"+repo;
const ok=(x,test)=>{if(!test)throw Error(x);};
const jobsOk=(rows,names)=>Array.isArray(rows)&&names.every(name=>{
 const found=rows.filter(j=>j.name===name);
 return found.length===1&&found[0].status==="completed"&&found[0].conclusion==="success";
});
function exactRun(run,runId,commit,workflow,event){
 return run?.id===runId&&run.head_sha===commit&&run.head_branch==="main"&&run.event===event&&run.path===workflow&&run.repository?.full_name===repo&&run.head_repository?.full_name===repo&&id(run.run_attempt);
}
export async function inspectReleaseSource({get,ciRunId,handoffRunId,mergedPr,now=()=>Date.now()}={}){
 const report={schema:C.schema,source:repo,sourceSha:null,ciRunId:null,handoffRunId:null,runAttempt:null,artifact:null,checks:[],sourceEvidenceOk:false,admissionAllowed:false,deploymentAllowed:false};
 try{
  ok("INPUT_INVALID",typeof get==="function"&&id(ciRunId)&&id(handoffRunId)&&id(mergedPr));
  const main=await get(path+"/branches/main"),commit=main?.commit?.sha;
  ok("MAIN_UNVERIFIED",sha(commit));report.sourceSha=commit;
  const [pr,ci,handoff]=await Promise.all([get(path+"/pulls/"+mergedPr),get(path+"/actions/runs/"+ciRunId),get(path+"/actions/runs/"+handoffRunId)]);
  ok("MERGE_UNVERIFIED",pr?.number===mergedPr&&pr.merged===true&&pr.merge_commit_sha===commit&&pr.base?.ref==="main"&&pr.base?.repo?.full_name===repo&&sha(pr.head?.sha)&&pr.merged_by?.type==="User");report.checks.push("merged-main");
  ok("CI_UNVERIFIED",exactRun(ci,ciRunId,commit,C.test_workflow,"push")&&ci.status==="completed"&&ci.conclusion==="success");report.ciRunId=ciRunId;
  ok("HANDOFF_UNVERIFIED",exactRun(handoff,handoffRunId,commit,C.handoff_workflow,"push"));
  const refs=handoff.referenced_workflows;
  ok("ATTESTOR_UNVERIFIED",Array.isArray(refs)&&refs.length===1&&refs[0].sha===C.attestor_sha&&refs[0].path===C.attestor_path+"@"+C.attestor_sha);
  report.handoffRunId=handoffRunId;report.runAttempt=handoff.run_attempt;
  const [cj,hj,ar]=await Promise.all([get(path+"/actions/runs/"+ciRunId+"/attempts/"+ci.run_attempt+"/jobs?per_page=100"),get(path+"/actions/runs/"+handoffRunId+"/attempts/"+handoff.run_attempt+"/jobs?per_page=100"),get(path+"/actions/runs/"+handoffRunId+"/artifacts?per_page=100")]);
  ok("CI_JOBS_UNVERIFIED",cj?.total_count===cj?.jobs?.length&&jobsOk(cj.jobs,C.required_ci_jobs));report.checks.push("exact-main-ci");
  ok("HANDOFF_JOBS_UNVERIFIED",hj?.total_count===hj?.jobs?.length&&jobsOk(hj.jobs,C.required_handoff_jobs));report.checks.push("exact-handoff-build");
  const items=ar?.artifacts?.filter(a=>a.name===C.artifact_name);
  ok("ARTIFACT_UNVERIFIED",ar?.total_count===ar?.artifacts?.length&&items?.length===1);
  const a=items[0],w=a.workflow_run,at=now(),expiry=Date.parse(a.expires_at);
  ok("ARTIFACT_UNVERIFIED",id(a.id)&&a.expired===false&&typeof a.digest==="string"&&digest.test(a.digest)&&Number.isSafeInteger(at)&&Number.isSafeInteger(expiry)&&expiry>at&&w?.id===handoffRunId&&w.head_sha===commit&&w.head_branch==="main"&&w.repository_id===handoff.repository.id&&w.head_repository_id===handoff.repository.id);
  report.artifact={id:a.id,archiveDigest:a.digest,expiresAt:a.expires_at};report.checks.push("private-archive");
  const [again,runAgain]=await Promise.all([get(path+"/branches/main"),get(path+"/actions/runs/"+handoffRunId)]);
  ok("SOURCE_MOVED",again?.commit?.sha===commit&&exactRun(runAgain,handoffRunId,commit,C.handoff_workflow,"push")&&runAgain.run_attempt===handoff.run_attempt);
  report.checks.push("stable-source-and-attempt");report.sourceEvidenceOk=true;
 }catch(e){
  const known=["INPUT_INVALID","MAIN_UNVERIFIED","MERGE_UNVERIFIED","CI_UNVERIFIED","HANDOFF_UNVERIFIED","ATTESTOR_UNVERIFIED","CI_JOBS_UNVERIFIED","HANDOFF_JOBS_UNVERIFIED","ARTIFACT_UNVERIFIED","SOURCE_MOVED"];
  report.blocker=known.includes(e?.message)?e.message:"SOURCE_EVIDENCE_UNAVAILABLE";
 }
 return report;
}
