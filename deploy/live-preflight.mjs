// One read-only pre-build admission for the protected production and independent audit workflows.
// Never persist credential values, private source, raw HTTP bodies or remote error text.
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {inspectCloudflare,inspectRollback} from "./inventory.mjs";
import {inspectLive,admission,estateProblems,rollbackProblems,CONFIG} from "./opentamin.mjs";
import {reviewedSource,readReviewedRelease} from "./checkout-source.mjs";
import {resolveRequest} from "./release-request.mjs";
const CORE=["GH_PAT","CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID","OPS_NOTIFY_TO"];
const OBSERVED=[...CORE,"KISH_ACCESS_PASSWORD","KISH_SESSION_SECRET","KISH_VIDEO_PASSWORD"];
const HEX=/^[a-f0-9]{40}$/;
const present=x=>typeof x==="string"&&x.trim().length>0;
const probe=async(fn)=>{try{return {status:"read",value:await fn()};}catch{return {status:"unavailable"};}};
function liveSummary(live){
 return {build:{status:live?.build?.status??null,commit:HEX.test(live?.build?.json?.commit||"")?live.build.json.commit:null},
 health:{status:live?.health?.status??null,ok:typeof live?.health?.json?.ok==="boolean"?live.health.json.ok:null},
 protected:Object.fromEntries((CONFIG.protectedSurfaces||[]).map(s=>{const e=live?.protected?.[s.id];return [s.id,{entryStatus:e?.entry?.status??null,hasPasswordInput:e?.entry?.hasPasswordInput===true,assets:Object.fromEntries(s.protectedAssets.map(a=>[a.id,e?.assets?.[a.id]?.status??null]))}];}))};
}
export async function workerSecretNames(env,fetcher=fetch){
 const account=env.CLOUDFLARE_ACCOUNT_ID;
 if(!/^[a-fA-F0-9]{32}$/.test(account||"")||!present(env.CLOUDFLARE_API_TOKEN))throw Error("Cloudflare credential missing");
 const values=await Promise.all(CONFIG.workers.map(async worker=>{
  const response=await fetcher("https://api.cloudflare.com/client/v4/accounts/"+account+"/workers/scripts/"+worker+"/secrets",{method:"GET",redirect:"error",headers:{authorization:"Bearer "+env.CLOUDFLARE_API_TOKEN,accept:"application/json"},signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw Error("Worker secret inventory unavailable");
  const body=await response.json();
  if(body?.success!==true||!Array.isArray(body.result))throw Error("Worker secret inventory rejected");
  return [worker,new Set(body.result.filter(x=>typeof x.name==="string").map(x=>x.name))];
 }));
 return Object.fromEntries(values);
}
export function requiredSecretVerdict(source,env,bindings){
 if(!Array.isArray(source?.secrets))return {status:"unavailable",missing:[]};
 const rows=[];
 for(const spec of source.secrets){
  const idx=CONFIG.wranglers.indexOf(spec?.wrangler);
  if(idx<0||!OBSERVED.includes(spec?.name))return {status:"invalid-contract",missing:[]};
  const worker=CONFIG.workers[idx];
  const supplied=present(env[spec.name]);
  const live=bindings?.[worker]?.has(spec.name)===true;
  rows.push({name:spec.name,worker,supplied,live,available:supplied||live});
 }
 return {status:"read",rows,missing:rows.filter(x=>!x.available).map(x=>x.name)};
}
export async function inspectPrerequisites({env=process.env,requested,event="push",fetcher=fetch,now=()=>new Date().toISOString()}={}){
 const report={schema:"opentamin.live-admission.v2",at:now(),owner:CONFIG.owner,origin:CONFIG.origin,stage:"pre-build-only",allowed:false,reasons:[],checks:{}};
 if(env.GITHUB_REPOSITORY!==CONFIG.owner||env.GITHUB_REF!=="refs/heads/main"){
  report.reasons.push("owner main required");return report;
 }
 report.checks.capabilities=Object.fromEntries(OBSERVED.map(k=>[k,present(env[k])]));
 for(const k of CORE)if(!report.checks.capabilities[k])report.reasons.push("missing protected release capability "+k);
 const cf=CORE.slice(1,3).every(k=>report.checks.capabilities[k]);
 const skip={status:"not-authorised"};
 const [source,inventory,rollback,live,bindings]=await Promise.all([
  report.checks.capabilities.GH_PAT?probe(async()=>{
   const proof=await reviewedSource(env.GH_PAT,{fetcher});
   return proof;
  }):skip,
  cf?probe(()=>inspectCloudflare(env,fetcher)):skip,
  cf?probe(()=>inspectRollback(env,fetcher)):skip,
  probe(()=>inspectLive(fetcher)),
  cf?probe(()=>workerSecretNames(env,fetcher)):skip
 ]);
 for(const [key,item] of Object.entries({source,inventory,rollback,live,bindings})){
  report.checks[key]={status:item.status};
  if(item.status!=="read")report.reasons.push(key+" proof unavailable");
 }
 const [contract,intent]=source.status==="read"?await Promise.all([
  probe(()=>readReviewedRelease(env.GH_PAT,source.value.sha,{fetcher})),
  probe(()=>resolveRequest({event,sourceSha:source.value.sha,requested,operation:env.REQUEST_OPERATION,reason:env.REQUEST_REASON}))
 ]):[skip,skip];
 report.checks.contract={status:contract.status};
 report.checks.intent={status:intent.status};
 if(source.status==="read")report.checks.source={status:"read",sha:source.value.sha,pr:source.value.pr};
 if(contract.status!=="read")report.reasons.push("source release contract unavailable");
 if(intent.status!=="read")report.reasons.push("release intent unavailable or invalid");
 else report.checks.intent.operation=intent.value.operation;
 if(inventory.status==="read")report.checks.inventory={status:"read",ok:inventory.value.ok===true,accountVerified:inventory.value.accountVerified===true};
 if(rollback.status==="read")report.checks.rollback={status:"read",ok:rollback.value.ok===true};
 if(live.status==="read")report.checks.live={status:"read",...liveSummary(live.value)};
 if(bindings.status==="read")report.checks.bindings={status:"read",observed:Object.fromEntries(CONFIG.workers.map(w=>[w,OBSERVED.filter(k=>bindings.value[w]?.has(k))]))};
 report.reasons.push(...estateProblems({live:live.value,inventory:inventory.value}),...rollbackProblems(live.value,rollback.value));
 const secretVerdict=requiredSecretVerdict(contract.value,env,bindings.value);
 report.checks.requiredSecrets=secretVerdict;
 if(secretVerdict.status!=="read")report.reasons.push("required Worker secret contract not verified");
 for(const name of secretVerdict.missing)report.reasons.push("required Worker secret unavailable "+name);
 if(source.status==="read"&&contract.status==="read"&&intent.status==="read"){
  const proof=source.value,release=contract.value,request=intent.value;
  const decision=admission({sourceCommit:proof.sha,source:release,live:live.value,inventory:inventory.value,rollback:rollback.value,operation:request.operation,reason:request.reason,githubRepository:env.GITHUB_REPOSITORY,githubRef:env.GITHUB_REF,capabilities:{...env,SOURCE_PROVENANCE_SHA:proof.sha,SOURCE_REVIEWED_PR:proof.pr}});
  report.reasons.push(...decision.reasons);
 }
 report.reasons=[...new Set(report.reasons)];
 report.allowed=report.reasons.length===0;
 return report;
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 let report;
 try{
  const production=process.argv[2]==="--production";
  const event=production?process.env.GITHUB_EVENT_NAME:"push";
  const requested=event==="push"?JSON.parse(readFileSync(new URL("./release-request.json",import.meta.url),"utf8")):null;
  report=await inspectPrerequisites({requested,event});
 }catch{
  report={schema:"opentamin.live-admission.v2",stage:"pre-build-only",allowed:false,reasons:["preflight configuration or execution failed"],checks:{}};
 }
 mkdirSync("evidence",{recursive:true});
 writeFileSync("evidence/live-preflight.json",JSON.stringify(report,null,2)+"\n");
 console.log(JSON.stringify(report));
 if(!report.allowed)process.exitCode=1;
}
