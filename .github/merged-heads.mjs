// A narrow profile of the existing Kit branch sweep. Only the original PR head
// at the exact merged SHA is in scope. No age, ancestry or alias-based removal.
import {appendFileSync,writeFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {githubClient,pruneBranches,planPrune,DEFAULT_MAX} from "../kit/packages/cli/src/branches.js";

function complete(page){
 if(page?.truncated!==false||!Array.isArray(page.rows))throw Error("Incomplete GitHub listing");
 return page.rows;
}
function inUse(pulls,repo,name){
 return pulls.some(p=>p.base?.ref===name||p.head?.repo?.full_name?.toLowerCase()===repo.toLowerCase()&&p.head?.ref===name);
}
export async function sweep({repo,ref,event,client,apply=false,pause=delay}){
 if(!["Open-Tamin/.github","Open-Tamin/platform"].includes(repo)||ref!=="refs/heads/main"||
    !["push","schedule","workflow_dispatch"].includes(event)||await client.defaultBranch()!=="main")throw Error("Expected the reviewed owner main");
 const [branches,closedPulls,openPulls]=await Promise.all([client.branches(),client.closedPulls(),client.openPulls()].map(p=>p.then(complete)));
 const merged=closedPulls.filter(p=>p?.base?.repo?.full_name===repo&&p.base.ref==="main"&&p.merged_at&&Number.isSafeInteger(p.number)&&p.number>0);
 const scope=branches.filter(b=>b.protected===false&&b.name.includes("/")&&!b.name.startsWith("resilience-records/"));
 const plan=planPrune({repo,defaultBranch:"main",branches:scope,closedPulls:merged,openPulls,max:scope.length});
 const allowed=new Set(plan.delete.filter(d=>d.pull_request&&!d.held_by).map(d=>d.branch));
 const onlyMerged={
  ...client,defaultBranch:async()=>"main",
  branches:async()=>({truncated:false,rows:branches.filter(b=>allowed.has(b.name))}),
  closedPulls:async()=>({truncated:false,rows:merged}),
  openPulls:async()=>({truncated:false,rows:openPulls}),containedSince:async()=>null,
  tip:async name=>{
   if(!allowed.has(name))throw Error("Out of scope");
   await pause(1050);
   if(inUse(complete(await client.openPulls()),repo,name))return {sha:null};
   return client.tip(name);
  }
 };
 const verdict=await pruneBranches(onlyMerged,{repo,apply,max:DEFAULT_MAX});
 const reasons=new Map(plan.kept.map(k=>[k.branch,k.reason]));
 for(const b of branches)if(!allowed.has(b.name))verdict.kept.push({
  branch:b.name,reason:reasons.get(b.name)??(b.name==="main"?"default_branch":b.protected!==false?"protected":"kept_by_pattern")
 });
 return verdict;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const {GITHUB_REPOSITORY:repo,GITHUB_EVENT_NAME:event,GITHUB_REF:ref,GITHUB_STEP_SUMMARY:summary}=process.env;
 const client=githubClient({repo,token:process.env.GITHUB_TOKEN});
 const reports=[];
 // Bound the initial backlog to three normal Kit batches. Reconcile each from
 // fresh listings and retain the previous verdict if a later read fails.
 for(let batch=0;batch<3;batch++){
  const v=await sweep({repo,ref,event,client,apply:true});
  reports.push(v);
  writeFileSync("branches-prune.json",JSON.stringify(reports,null,2)+"\n");
  const counts={batch:batch+1,deleted:v.deleted.length,kept:v.kept.length,failed:v.failed.length};
  console.log(counts);
  appendFileSync(summary,JSON.stringify(counts)+"\n\n");
  if(v.failed.length)throw Error("GitHub refused a branch operation. Reconcile the recorded results.");
  if(!v.kept.some(k=>k.reason==="over_limit"))break;
 }
}
