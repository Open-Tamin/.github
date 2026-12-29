// Independent read-only source evidence. The existing installed App's reader is
// supplied by its custodian; this module never acquires credentials or grants admission.
import {CONFIG} from "./opentamin.mjs";
const C=CONFIG.release_execution.source_evidence,repo=CONFIG.source;
const hex=/^[a-f0-9]{40}$/,digest=/^sha256:[a-f0-9]{64}$/;
const id=v=>Number.isSafeInteger(v)&&v>0;
const sha=v=>typeof v==="string"&&hex.test(v);
const path="/repos/"+repo,controllerPath="/repos/"+CONFIG.owner;
const workflowPath=C.attestor_path.slice(CONFIG.owner.length+1);
// Every controller script the pinned workflow runs lives under this directory: its Git tree hash covers all of them.
const codeDir="deploy";
const ok=(x,test)=>{if(!test)throw Error(x);};
const jobsOk=(rows,names)=>Array.isArray(rows)&&names.every(name=>{
 const found=rows.filter(j=>j.name===name);
 return found.length===1&&found[0].status==="completed"&&found[0].conclusion==="success";
});
function exactRun(run,runId,commit,workflow,event){
 return run?.id===runId&&run.head_sha===commit&&run.head_branch==="main"&&run.event===event&&run.path===workflow&&run.repository?.full_name===repo&&run.head_repository?.full_name===repo&&id(run.run_attempt);
}
export async function inspectReleaseSource({get,ciRunId,handoffRunId,mergedPr,now=()=>Date.now(),requireActive=false}={}){
 const report={schema:C.schema,source:repo,sourceSha:null,attestorSha:null,controllerSha:null,workflowBlobSha:null,controllerTreeSha:null,ciRunId:null,handoffRunId:null,runAttempt:null,artifact:null,checks:[],sourceEvidenceOk:false,admissionAllowed:false,deploymentAllowed:false};
 try{
  ok("INPUT_INVALID",typeof get==="function"&&id(ciRunId)&&id(handoffRunId)&&id(mergedPr));
  const main=await get(path+"/branches/main"),commit=main?.commit?.sha;
  ok("MAIN_UNVERIFIED",sha(commit));report.sourceSha=commit;
  const [pr,ci,handoff]=await Promise.all([get(path+"/pulls/"+mergedPr),get(path+"/actions/runs/"+ciRunId),get(path+"/actions/runs/"+handoffRunId)]);
  ok("MERGE_UNVERIFIED",pr?.number===mergedPr&&pr.merged===true&&pr.merge_commit_sha===commit&&pr.base?.ref==="main"&&pr.base?.repo?.full_name===repo&&sha(pr.head?.sha)&&pr.merged_by?.type==="User");report.checks.push("merged-main");
  ok("CI_UNVERIFIED",exactRun(ci,ciRunId,commit,C.test_workflow,"push")&&ci.status==="completed"&&ci.conclusion==="success");report.ciRunId=ciRunId;
  ok("HANDOFF_UNVERIFIED",exactRun(handoff,handoffRunId,commit,C.handoff_workflow,C.handoff_event));
  const refs=handoff.referenced_workflows;
  // A duplicate fixed SHA in the reader drifts whenever the reviewed reusable workflow is repinned.
  // Trust only the exact immutable referenced commit, proven to be on independent controller main,
  // running the same code as reviewed controller main: the workflow Git blob and the tree hash of deploy/, which holds every
  // controller script the workflow runs from that commit. Any change to either on main forces the platform's pin to move.
  ok("ATTESTOR_UNVERIFIED",C.attestor_policy==="controller-main-ancestor-identical-workflow"&&C.attestor_path===CONFIG.owner+"/.github/workflows/release-handoff.yml");
  ok("ATTESTOR_UNVERIFIED",Array.isArray(refs)&&refs.length===1&&sha(refs[0]?.sha)&&refs[0].path===C.attestor_path+"@"+refs[0].sha);
  const attestor=refs[0].sha,controller=await get(controllerPath+"/branches/main"),controllerSha=controller?.commit?.sha;
  ok("ATTESTOR_UNVERIFIED",sha(controllerSha));
  const [ancestry,pinnedFile,reviewedFile,pinnedRoot,reviewedRoot]=await Promise.all([
   get(controllerPath+"/compare/"+attestor+"..."+controllerSha),
   get(controllerPath+"/contents/"+workflowPath+"?ref="+attestor),
   get(controllerPath+"/contents/"+workflowPath+"?ref="+controllerSha),
   get(controllerPath+"/contents?ref="+attestor),
   get(controllerPath+"/contents?ref="+controllerSha)
  ]);
  ok("ATTESTOR_UNVERIFIED",["ahead","identical"].includes(ancestry?.status)&&ancestry.behind_by===0&&ancestry.base_commit?.sha===attestor&&ancestry.merge_base_commit?.sha===attestor);
  const exactFile=f=>f?.type==="file"&&f.path===workflowPath&&sha(f.sha);
  const tree=root=>{const found=Array.isArray(root)?root.filter(e=>e.name===codeDir):[];return found.length===1&&found[0].type==="dir"&&sha(found[0].sha)?found[0].sha:null;};
  const code=(file,root)=>exactFile(file)&&tree(root)?file.sha+":"+tree(root):null;
  const pinned=code(pinnedFile,pinnedRoot);
  ok("ATTESTOR_UNVERIFIED",pinned!==null&&pinned===code(reviewedFile,reviewedRoot));
  report.controllerTreeSha=tree(pinnedRoot);
  report.attestorSha=attestor;report.controllerSha=controllerSha;report.workflowBlobSha=pinnedFile.sha;report.checks.push("reviewed-immutable-attestor");
  report.handoffRunId=handoffRunId;report.runAttempt=handoff.run_attempt;
  const [cj,hj,ar]=await Promise.all([get(path+"/actions/runs/"+ciRunId+"/attempts/"+ci.run_attempt+"/jobs?per_page=100"),get(path+"/actions/runs/"+handoffRunId+"/attempts/"+handoff.run_attempt+"/jobs?per_page=100"),get(path+"/actions/runs/"+handoffRunId+"/artifacts?per_page=100")]);
  ok("CI_JOBS_UNVERIFIED",cj?.total_count===cj?.jobs?.length&&jobsOk(cj.jobs,C.required_ci_jobs));report.checks.push("exact-main-ci");
  ok("HANDOFF_JOBS_UNVERIFIED",hj?.total_count===hj?.jobs?.length&&jobsOk(hj.jobs,C.required_handoff_jobs));report.checks.push("exact-handoff-build");
  const items=ar?.artifacts?.filter(a=>a.name===C.artifact_name);
  ok("ARTIFACT_UNVERIFIED",ar?.total_count===ar?.artifacts?.length&&items?.length===1);
  const a=items[0],w=a.workflow_run,at=now(),expiry=Date.parse(a.expires_at);
  ok("ARTIFACT_UNVERIFIED",id(a.id)&&a.expired===false&&typeof a.digest==="string"&&digest.test(a.digest)&&Number.isSafeInteger(at)&&Number.isSafeInteger(expiry)&&expiry>at&&w?.id===handoffRunId&&w.head_sha===commit&&w.head_branch==="main"&&w.repository_id===handoff.repository.id&&w.head_repository_id===handoff.repository.id);
  report.artifact={id:a.id,archiveDigest:a.digest,expiresAt:a.expires_at};report.checks.push("private-archive");
  if(requireActive){
   // Historical evidence remains readable after completion. New admission only covers the
   // current attempt while its attestor is waiting for this exact release build.
   const active=hj.jobs.filter(j=>j.name==="handoff / attest");
   const start=Date.parse(handoff.run_started_at),created=Date.parse(a.created_at);
   ok("HANDOFF_UNVERIFIED",handoff.status==="in_progress"&&handoff.conclusion===null&&
    active.length===1&&active[0].status==="in_progress"&&active[0].conclusion===null&&
    start<=created&&created<=at);
   const page=await get(path+"/actions/workflows/"+C.test_workflow.split("/").at(-1)+"/runs?event=push&branch=main&head_sha="+commit+"&per_page=100");
   const runs=page?.workflow_runs;
   ok("CI_UNVERIFIED",Array.isArray(runs)&&page.total_count===runs.length&&runs.length>0&&
    runs.every(r=>id(r.id)&&r.id<=ciRunId)&&runs.filter(r=>r.id===ciRunId).length===1&&
    runs.some(r=>exactRun(r,ciRunId,commit,C.test_workflow,"push")&&r.run_attempt===ci.run_attempt&&r.status==="completed"&&r.conclusion==="success"));
  }
  const [again,runAgain,controllerAgain]=await Promise.all([get(path+"/branches/main"),get(path+"/actions/runs/"+handoffRunId),get(controllerPath+"/branches/main")]);
  ok("SOURCE_MOVED",again?.commit?.sha===commit&&exactRun(runAgain,handoffRunId,commit,C.handoff_workflow,C.handoff_event)&&runAgain.run_attempt===handoff.run_attempt&&controllerAgain?.commit?.sha===controllerSha&&runAgain.referenced_workflows?.length===1&&runAgain.referenced_workflows[0].sha===attestor&&runAgain.referenced_workflows[0].path===C.attestor_path+"@"+attestor);
  if(requireActive)ok("HANDOFF_UNVERIFIED",runAgain.status==="in_progress"&&runAgain.conclusion===null&&runAgain.run_started_at===handoff.run_started_at);
  report.checks.push("stable-source-and-attempt");report.sourceEvidenceOk=true;
 }catch(e){
  const known=["INPUT_INVALID","MAIN_UNVERIFIED","MERGE_UNVERIFIED","CI_UNVERIFIED","HANDOFF_UNVERIFIED","ATTESTOR_UNVERIFIED","CI_JOBS_UNVERIFIED","HANDOFF_JOBS_UNVERIFIED","ARTIFACT_UNVERIFIED","SOURCE_MOVED"];
  report.blocker=known.includes(e?.message)?e.message:"SOURCE_EVIDENCE_UNAVAILABLE";
 }
 return report;
}
