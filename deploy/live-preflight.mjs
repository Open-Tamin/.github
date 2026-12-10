// Public owner repository: independent read-only estate audit, never source admission or deployment.
// Source authority belongs to the installed App, not this repository's Actions token.
// Diagnostics are deliberately separate from release permission.
import {mkdirSync,writeFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {inspectCloudflare,inspectRollback} from "./inventory.mjs";
import {inspectLive,estateProblems,rollbackProblems,CONFIG} from "./opentamin.mjs";
const CORE=["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID","OPS_NOTIFY_TO"];
const OBSERVED=CONFIG.audit_secret_names;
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
 const results=await Promise.all(CONFIG.workers.map(async worker=>{
  const observation=await probe(async()=>{
   const response=await fetcher("https://api.cloudflare.com/client/v4/accounts/"+account+"/workers/scripts/"+worker+"/secrets",{method:"GET",redirect:"error",headers:{authorization:"Bearer "+env.CLOUDFLARE_API_TOKEN,accept:"application/json"},signal:AbortSignal.timeout(12000)});
   if(!response.ok)throw Error("Worker secret inventory unavailable");
   const body=await response.json();
   if(body?.success!==true||!Array.isArray(body.result))throw Error("Worker secret inventory rejected");
   return new Set(body.result.filter(x=>typeof x.name==="string").map(x=>x.name));
  });
  return [worker,observation];
 }));
 return Object.fromEntries(results);
}
export function observedSecrets(env,bindings){
 const projection=CONFIG.runtime_secret_observation;
 const rows=projection.bindings.map(({worker,name})=>{
  const supplied=present(env[name]);
  const observed=bindings?.[worker]?.status==="read";
  const live=observed?bindings[worker].value.has(name):null;
  // Required protected input must be supplied, even if a prior Worker binding exists.
  // This observation is not proof of material equality or authority.
  return {name,worker,supplied,live,liveInventory:observed?"read":"unavailable"};
 });
 return {sourceSha:projection.source_sha,authority:"historical-contract-projection",rows};
}
export async function inspectEstate({env=process.env,fetcher=fetch,now=()=>new Date().toISOString()}={}){
 const report={schema:"opentamin.estate-audit.v3",at:now(),owner:CONFIG.owner,origin:CONFIG.origin,stage:"read-only-audit",estateOk:false,releaseAllowed:false,releaseBlockers:[CONFIG.release_execution.reason_code,"protected App/native release execution not verified"],reasons:[],checks:{}};
 if(env.GITHUB_REPOSITORY!==CONFIG.owner||env.GITHUB_REF!=="refs/heads/main"){
  report.reasons.push("owner main required");return report;
 }
 report.checks.capabilities=Object.fromEntries(OBSERVED.map(k=>[k,present(env[k])]));
 for(const k of CORE)if(!report.checks.capabilities[k])report.reasons.push("missing protected release capability "+k);
 const cf=CORE.slice(0,2).every(k=>report.checks.capabilities[k]);
 const skip={status:"not-authorised"};
 const [inventory,rollback,live,bindings]=await Promise.all([
  cf?probe(()=>inspectCloudflare(env,fetcher)):skip,
  cf?probe(()=>inspectRollback(env,fetcher)):skip,
  probe(()=>inspectLive(fetcher)),
  cf?probe(()=>workerSecretNames(env,fetcher)):skip
 ]);
 for(const [key,item] of Object.entries({inventory,rollback,live,bindings})){
  report.checks[key]={status:item.status};
  if(item.status!=="read")report.reasons.push(key+" proof unavailable");
 }
 if(inventory.status==="read")report.checks.inventory={status:"read",ok:inventory.value.ok===true,accountVerified:inventory.value.accountVerified===true,missing:inventory.value.missing,routeMatched:inventory.value.routeMatched};
 if(rollback.status==="read")report.checks.rollback={status:"read",ok:rollback.value.ok===true};
 if(live.status==="read")report.checks.live={status:"read",...liveSummary(live.value)};
 if(bindings.status==="read")report.checks.bindings={status:"read",workers:Object.fromEntries(CONFIG.workers.map(w=>[w,{status:bindings.value[w]?.status,observed:OBSERVED.filter(k=>bindings.value[w]?.value?.has(k))}]))};
 report.reasons.push(...estateProblems({live:live.value,inventory:inventory.value}),...rollbackProblems(live.value,rollback.value));
 report.checks.runtimeSecrets=observedSecrets(env,bindings.value);
 for(const row of report.checks.runtimeSecrets.rows){
  if(!row.supplied)report.reasons.push("required protected input unavailable "+row.name);
  if(row.liveInventory!=="read")report.reasons.push("Worker secret inventory unavailable "+row.worker);
 }
 report.reasons=[...new Set(report.reasons)];
 report.estateOk=report.reasons.length===0;
 return report;
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 let report;
 try{report=await inspectEstate();}catch{
  report={schema:"opentamin.estate-audit.v3",stage:"read-only-audit",estateOk:false,releaseAllowed:false,reasons:["estate audit execution failed"],checks:{}};
 }
 mkdirSync("evidence",{recursive:true});
 writeFileSync("evidence/live-preflight.json",JSON.stringify(report,null,2)+"\n");
 console.log(JSON.stringify(report));
 if(!report.estateOk)process.exitCode=1;
}
