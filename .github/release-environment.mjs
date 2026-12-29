// The existing environment's branch rule. Never a workflow trigger, admission or deployment.
import {execFileSync} from "node:child_process";
import {appendFileSync, mkdirSync, writeFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {CONFIG} from "../deploy/opentamin.mjs";

const pinnedId=27471011394;
const branch={name:CONFIG.branch,type:"branch"};
const resource="/repos/"+CONFIG.owner+"/environments/"+CONFIG.environment;
const rules=resource+"/deployment-branch-policies";
const target={protected_branches:false,custom_branch_policies:true};
function requireValue(value,message){if(!value)throw Error(message)}
function checkTarget(){
 requireValue(resource==="/repos/Open-Tamin/.github/environments/production-opentamin"&&branch.name==="main","Unexpected environment target");
}
async function snapshot(call){
 checkTarget();
 const env=await call("GET",resource);
 requireValue(env?.id===pinnedId&&env.name===CONFIG.environment&&env.url==="https://api.github.com"+resource&&
  Number.isFinite(Date.parse(env.updated_at))&&Array.isArray(env.protection_rules)&&Object.hasOwn(env,"deployment_branch_policy"),
  "Unexpected or incomplete GitHub environment");
 const policy=env.deployment_branch_policy;
 let state="different-policy";
 if(policy===null)state="unrestricted";
 else if(policy?.custom_branch_policies===true&&policy.protected_branches===false){
  const page=await call("GET",rules+"?per_page=100");
  const rows=page?.branch_policies;
  requireValue(Array.isArray(rows)&&page.total_count===rows.length&&rows.length<=100,"Incomplete policy listing");
  if(!rows.length)state="empty-selection";
  if(rows.length===1&&rows[0]?.type===branch.type&&rows[0]?.name===branch.name)state="main-only";
 }
 return {env,report:{repository:CONFIG.owner,environment:CONFIG.environment,environmentId:env.id,
  updatedAt:env.updated_at,state,mainOnly:state==="main-only",scope:"environment-policy"}};
}
export async function inspect(call){return (await snapshot(call)).report}

export async function reconcile(call){
 let current=await snapshot(call);
 if(current.report.mainOnly)return current.report;
 for(const [state,method,path,body,next] of [
   ["unrestricted","PUT",resource,{deployment_branch_policy:target},"empty-selection"],
   ["empty-selection","POST",rules,branch,"main-only"]
 ]){
  if(current.report.state!==state)continue;
  const fresh=await snapshot(call);
  if(fresh.report.mainOnly)return fresh.report;
  requireValue(fresh.report.state===state&&fresh.env.updated_at===current.env.updated_at,"Environment changed before update");
  // PUT is also a create endpoint and can change other settings. Never issue it
  // against an unknown environment or where another protection could be reset.
  if(method==="PUT")requireValue(fresh.env.protection_rules.length===0&&fresh.env.can_admins_bypass===true,
    "Existing controls need reconciliation");
  try{await call(method,path,body)}catch{ /* the readback decides even after a lost acknowledgement */ }
  try{current=await snapshot(call)}catch{throw Error(method+" unconfirmed. Re-read before resuming.")}
  if(current.report.mainOnly)return current.report;
  requireValue(current.report.state===next,method+" unconfirmed. Re-read before resuming.");
 }
 throw Error("Existing deployment policy differs. No rules removed.");
}

const exec=(cmd,args,input)=>execFileSync(cmd,args,{encoding:"utf8",stdio:["pipe","pipe","pipe"],input,timeout:25000,maxBuffer:1024*1024});
function publicRead(method,path){
 requireValue(method==="GET","Read only");
 return JSON.parse(exec("curl",["--disable","--fail","--silent","--max-time","20","--proto","=https",
  "--header","Accept: application/vnd.github+json","--header","Cache-Control: no-cache","https://api.github.com"+path]));
}
// gh uses the current context. No credential argument or login flow.
function githubApi(method,path,body){
 const output=exec("gh",["api","--hostname","github.com","--method",method,path,...(body?["--input","-"]:[])],
  body?JSON.stringify(body):undefined);
 return method==="GET"?JSON.parse(output):null;
}
export function jobRead(method,path,call=githubApi){
 requireValue(method==="GET"&&(path===resource||path===rules+"?per_page=100"),"Read only");
 return call("GET",path);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [option,...extra]=process.argv.slice(2);
 if(extra.length||!["--observe","--check","--apply"].includes(option))throw Error("Choose --observe, --check or --apply");
 const apply=option==="--apply";
 let report;
 try{
  if(apply)report=await reconcile(githubApi);
  else if(process.env.GITHUB_ACTIONS==="true"){
   try{report={...await inspect(jobRead),reader:"actions"}}
   catch{report={...await inspect(publicRead),reader:"public"}}
  }else report=await inspect(publicRead);
 }catch(e){
  // Do not print a transport response or make up a policy from a failed read.
  report={repository:CONFIG.owner,environment:CONFIG.environment,mainOnly:null,state:"unavailable",scope:"environment-policy"};
  if(apply){
   try{report=await inspect(publicRead)}catch{ /* no substitute for a failed read */ }
   console.error(/^(PUT|POST) unconfirmed/.test(e.message)?"Write unconfirmed. Read the environment again.":"No verified administrative change. Check identity, access and current protections.");
   process.exitCode=1;
  }
 }
 console.log(JSON.stringify(report));
 if(option==="--observe"){
  mkdirSync("evidence",{recursive:true});
  writeFileSync("evidence/deployment-policy.json",JSON.stringify(report,null,2)+"\n");
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,
   "\nDeployment branch policy for `"+CONFIG.environment+"` is **"+report.state+"**. This observation grants no authority.\n");
 }else if(!report.mainOnly)process.exitCode=1;
}
