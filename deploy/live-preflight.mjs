// Public owner repository: independent read-only estate audit, never source admission or deployment.
// Source authority belongs to the installed App, not this repository's Actions token.
// Diagnostics are deliberately separate from release permission.
import {mkdirSync,writeFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {inspectCloudflare,inspectRollback,ownerCloudflareReader} from "./inventory.mjs";
import {capsuleRelease} from "./release-workers.mjs";
import {inspectLive,estateProblems,rollbackProblems,publicProblems,CONFIG} from "./opentamin.mjs";
const HEX=/^[a-f0-9]{40}$/;
const probe=async(fn)=>{try{return {status:"read",value:await fn()};}catch{return {status:"unavailable"};}};
function liveSummary(live){
 return {build:{status:live?.build?.status??null,commit:HEX.test(live?.build?.json?.commit||"")?live.build.json.commit:null},
 health:{status:live?.health?.status??null,ok:typeof live?.health?.json?.ok==="boolean"?live.health.json.ok:null},
 protected:Object.fromEntries((CONFIG.protectedSurfaces||[]).map(s=>{const e=live?.protected?.[s.id];return [s.id,{entryStatus:e?.entry?.status??null,hasPasswordInput:e?.entry?.hasPasswordInput===true,assets:Object.fromEntries(s.protectedAssets.map(a=>[a.id,e?.assets?.[a.id]?.status??null]))}];}))};
}
export async function workerSecretNames(connection,release){
 const {account,get}=ownerCloudflareReader(connection,release);
 const results=await Promise.all(release.workers.map(w=>w.name).map(async worker=>{
  const observation=await probe(async()=>{
   const names=await get("/accounts/"+account+"/workers/scripts/"+worker+"/secrets");
   if(!Array.isArray(names))throw Error("Worker secret inventory rejected");
   return new Set(names.filter(x=>typeof x.name==="string").map(x=>x.name));
  });
  return [worker,observation];
 }));
 return Object.fromEntries(results);
}
export function observedSecrets(bindings,status="unavailable"){
 const projection=CONFIG.runtime_secret_observation;
 const rows=projection.bindings.map(({worker,name})=>{
  const observed=bindings?.[worker]?.status==="read";
  const live=observed?bindings[worker].value.has(name):null;
  // Presence-only observation: do not read or request production secret values.
  return {name,worker,live,liveInventory:observed?"read":status==="not-observed"?"not-observed":"unavailable"};
 });
 return {sourceSha:projection.source_sha,authority:"reviewed-source-contract-projection",rows};
}
// Read-only commissioning evidence never confers release or customer authority.
export function customerCommissioning(live,bindings,expectedSourceCommit){
 const c=CONFIG.customer_acceptance,entry=live?.customerEntry,secret=bindings?.[c.session_binding.worker];
 const bindingPresent=secret?.status==="read"?secret.value.has(c.session_binding.name):null;
 const anonymousEntryOk=entry?.status===c.anonymous_entry.status&&String(entry.contentType||"").includes(c.anonymous_entry.content_type)&&entry.customerEntryMarker===true;
 const sourceObserved=typeof expectedSourceCommit==="string"&&HEX.test(expectedSourceCommit);
 const exactSourceMatch=sourceObserved&&live?.identity?.unified===true&&live.identity.commits["opentamin-web"]===expectedSourceCommit;
 const blockers=[];
 if(!sourceObserved)blockers.push("CANONICAL_SOURCE_UNOBSERVED");
 else if(!exactSourceMatch)blockers.push("CANONICAL_SOURCE_NOT_LIVE");
 if(!anonymousEntryOk)blockers.push("PASSWORDLESS_ENTRY_UNVERIFIED");
 if(bindingPresent!==true)blockers.push(bindingPresent===false?"SESSION_BINDING_ABSENT":"SESSION_BINDING_UNOBSERVED");
 // Caller-supplied SHA is a diagnostic comparison only. Independent authenticated
 // acceptance remains mandatory, and cannot be inferred from public HTML.
 blockers.push("AUTHENTICATED_ACCEPTANCE_UNOBSERVED");
 return {schema:c.schema,versionPolicy:c.version_policy,source:c.source,expectedSourceCommit:sourceObserved?expectedSourceCommit:null,exactSourceMatch,anonymousEntryOk,bindingPresent,authenticatedEvidence:c.authenticated_evidence.map(id=>({id,status:"not-observed"})),blockers,customerReady:false};
}
// A read-only observation cannot decide the state of another execution environment.
function emptyAudit(at){
 return {schema:"opentamin.estate-audit.v4",at,owner:CONFIG.owner,origin:CONFIG.origin,stage:"read-only-audit",
  publicOk:false,estateOk:false,customerReady:false,releaseAllowed:false,releaseBlockers:[],reasons:[],
  checks:{releaseAuthority:{status:"not-observed"},drills:{status:"not-observed"}}};
}
export async function inspectEstate({env=process.env,fetcher=fetch,cloudflare,release,expectedSourceCommit,now=()=>new Date().toISOString()}={}){
 const report=emptyAudit(now());
 if(env.GITHUB_REPOSITORY!==CONFIG.owner||env.GITHUB_REF!=="refs/heads/main"){
  report.reasons.push("owner main required");return report;
 }
 const cf=cloudflare!==undefined;
 report.checks.capabilities={publicRead:true,ownerCloudflareRead:cf};
 const skip={status:"not-observed"};
 const [inventory,rollback,live,bindings]=await Promise.all([
  cf?probe(()=>inspectCloudflare(cloudflare,release)):skip,
  cf?probe(()=>inspectRollback(cloudflare,release)):skip,
  probe(()=>inspectLive(fetcher,{workers:release?.workers})),
  cf?probe(()=>workerSecretNames(cloudflare,release)):skip
 ]);
 for(const [key,item] of Object.entries({inventory,rollback,live,bindings})){
  report.checks[key]={status:item.status};
  if(item.status==="unavailable")report.reasons.push(key+" proof unavailable");
 }
 if(inventory.status==="read")report.checks.inventory={status:"read",ok:inventory.value.ok===true,accountVerified:inventory.value.accountVerified===true,missing:inventory.value.missing,routeMatched:inventory.value.routeMatched};
 // Detect drift independently of availability. A mixed prior deployment
 // must remain recoverable by a complete, verified release.
 report.checks.identity=live.value?.identity??{unified:false,commits:{}};
 if(live.status==="read"&&!report.checks.identity.unified)report.releaseBlockers.push("WORKER_RELEASE_IDENTITY_UNVERIFIED");
 if(live.status==="read")report.checks.live={status:"read",...liveSummary(live.value)};
 if(bindings.status==="read")report.checks.bindings={status:"read",workers:Object.fromEntries(release.workers.map(({name:w})=>[w,{status:bindings.value[w]?.status,observed:CONFIG.runtime_secret_observation.bindings.filter(b=>b.worker===w&&bindings.value[w]?.value?.has(b.name)).map(b=>b.name)}]))};
 if(inventory.status==="read")report.reasons.push(...estateProblems({live:live.value,inventory:inventory.value}));
 else if(live.status==="read")report.reasons.push(...publicProblems(live.value));
 if(rollback.status==="read"){
  const problems=rollbackProblems(live.value,rollback.value,release?.workers);
  const canCompare=live.value?.build?.status===200&&report.checks.identity.unified;
  report.checks.rollback={status:"read",ok:rollback.value.ok===true,reconciled:canCompare?problems.length===0:null};
  if(canCompare&&problems.length)report.releaseBlockers.push("ROLLBACK_INVENTORY_MISMATCH");
  report.reasons.push(...problems);
 }
 report.checks.runtimeSecrets=observedSecrets(bindings.value,bindings.status);
 report.checks.customerCommissioning=customerCommissioning(live.value,bindings.value,expectedSourceCommit);
 if(bindings.status==="read")for(const row of report.checks.runtimeSecrets.rows){
  if(row.liveInventory!=="read")report.reasons.push("Worker secret inventory unavailable "+row.worker);
  else if(!row.live)report.reasons.push("required existing Worker binding absent "+row.name);
 }
 report.publicReasons=publicProblems(live.value,{requireHealthy:true});
 report.publicOk=report.publicReasons.length===0;
 report.reasons=[...new Set(report.reasons)];
 if(!report.checks.identity.unified)report.reasons.push("Worker revisions are inconsistent or unavailable");
 report.estateOk=[inventory,rollback,live,bindings].every(item=>item.status==="read")&&report.reasons.length===0;
 return report;
}
// While a release is moving the Workers one after another the site serves two revisions, and the monitor
// may not have run on the new one yet. Those two findings alone are read again for a bounded time (14 minutes, which covers the
// Workers; a monitor whose next hourly run is later than that is red, as an unhealthy monitor should be). When they stay, or
// anything else is wrong, the audit is red; during the wait anything else must be read twice running, so one lost read is not a finding.
const MOVING=new Set(["public Worker revisions are inconsistent or unavailable","production monitor is not healthy"]);
export async function settledAudit(inspect,{tries=15,waitMs=60_000,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 for(let n=1,other=true;;n++){
  const report=await inspect();
  report.readings=n;
  const moving=report.publicReasons?.every(r=>MOVING.has(r));
  if(n>=tries||!report.publicReasons?.length||(!moving&&other))return report;
  other=!moving;
  await sleep(waitMs);
 }
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 let report;
 try{
  const at=process.argv.indexOf("--release");
  const release=at<0?undefined:capsuleRelease(process.argv[at+1]);
  report=await settledAudit(()=>inspectEstate({release}),process.argv.includes("--once")?{tries:1}:{});
 }catch{
  report=emptyAudit(new Date().toISOString());
  report.reasons.push("estate audit execution failed");
 }
 mkdirSync("evidence",{recursive:true});
 writeFileSync("evidence/live-preflight.json",JSON.stringify(report,null,2)+"\n");
 console.log(JSON.stringify(report));
 // CI has public observation authority only. Private proof remains explicitly unavailable.
 if(!report.publicOk)process.exitCode=1;
}
