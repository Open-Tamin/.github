// Constitutional pre-effect admission and post-release smoke for the Open-Tamin-owned controller.
// No Cloudflare mutation and no ability to waive a failing gate.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { inspectCloudflare, inspectRollback } from "./inventory.mjs";
const HERE = fileURLToPath(new URL(".", import.meta.url));
export const CONFIG = JSON.parse(readFileSync(join(HERE,"opentamin.json"),"utf8"));
const HEX40=/^[a-f0-9]{40}$/;
const sha256=buffer=>createHash("sha256").update(buffer).digest("hex");
const deny=(message)=>{ throw Error("T=0 DENIED: "+message); };
async function readUrl(url,fetcher) {
  const res=await fetcher(url,{method:"GET",redirect:"error",headers:{"cache-control":"no-cache"},signal:AbortSignal.timeout(12000)});
  const body=await res.text();
  let json=null;
  try { json=JSON.parse(body); } catch {}
  return {status:res.status,json,contentType:res.headers.get("content-type"),length:body.length,hasPasswordInput:body.includes('name="password"')};
}
export async function inspectLive(fetcher=fetch) {
  const origin=CONFIG.origin;
  const observe=async path=>{try{return await readUrl(origin+path,fetcher);}catch{return {status:null,json:null,contentType:null,length:0,hasPasswordInput:false};}};
  const [build,health,entries]=await Promise.all([
    observe("/api/build"),
    observe("/api/health"),
    Promise.all((CONFIG.protectedSurfaces||[]).map(async s=>{
      const [entry,assets]=await Promise.all([
        observe(s.anonymous.path),
        Promise.all(s.protectedAssets.map(async a=>[a.id,await observe(a.path)]))
      ]);
      return [s.id,{entry,assets:Object.fromEntries(assets)}];
    }))
  ]);
  return {build,health,protected:Object.fromEntries(entries)};
}
// One declarative, stakeholder-bound protected-surface contract governs both
// pre-effect admission and post-effect smoke. No route-specific status in code.
export function protectedProblems(live,inventory={}) {
  const reasons=[];
  for(const s of CONFIG.protectedSurfaces||[]){
    const entry=live?.protected?.[s.id]?.entry;
    if(entry?.status!==s.anonymous.status ||
       !String(entry?.contentType||"").includes(s.anonymous.contentType) ||
       (s.anonymous.requiredInput==="password"&&!entry?.hasPasswordInput))
      reasons.push("protected surface "+s.id+" entry not proven as required password form");
    for(const a of s.protectedAssets){
      if(live?.protected?.[s.id]?.assets?.[a.id]?.status!==a.status)
        reasons.push("protected surface "+s.id+" asset "+a.id+" not denied as declared");
    }
    if(inventory?.routeMatched?.[s.id]!==true)
      reasons.push("protected surface "+s.id+" route/Worker ownership not verified");
  }
  return reasons;
}
// Estate predicates are independent of source identity and are shared by both admission stages.
export function estateProblems({live,inventory}={}){
  const reasons=[];
  if(inventory?.ok!==true||inventory.accountVerified!==true)reasons.push("Cloudflare Worker/D1/R2/zone resources not verified as OpenTamin-owned");
  if(live?.build?.status!==200||!HEX40.test(live.build.json?.commit||""))reasons.push("current production commit cannot be read and reconciled");
  if(![200,503].includes(live?.health?.status)||typeof live?.health?.json?.ok!=="boolean")reasons.push("existing monitor health is not readable; unknown scope cannot be adopted");
  reasons.push(...protectedProblems(live,inventory));
  return reasons;
}
export function rollbackProblems(live,rollback){
  return !rollback?.ok||rollback?.workers?.[CONFIG.workers.at(-1)]?.commit!==live?.build?.json?.commit||
       !CONFIG.workers.every(w=>HEX40.test(rollback?.workers?.[w]?.commit||"")&&/^[a-f0-9-]{36}$/.test(rollback?.workers?.[w]?.version||""))
    ? ["existing production rollback inventory is not reconciled"] : [];
}
export function admission({sourceCommit,source,live,inventory,githubRepository,githubRef,capabilities,operation="release",reason="",rollback}) {
  const reasons=[];
  if(githubRepository!==CONFIG.owner || githubRef!=="refs/heads/main")reasons.push("release authority must be owner main only");
  if(!HEX40.test(sourceCommit||""))reasons.push("source commit is not a full immutable SHA");
  if(source?.project!==CONFIG.project)reasons.push("source release project identity mismatch");
  if(source?.deployer?.repository!==CONFIG.owner || source?.deployer?.environment!==CONFIG.environment)
    reasons.push("release authority still external or not registered in Open-Tamin");
  const declaredWranglers=Array.isArray(source?.workers)?source.workers.map(w=>w?.wrangler):null;
  if(!Array.isArray(declaredWranglers) || JSON.stringify(declaredWranglers)!==JSON.stringify(CONFIG.wranglers))
    reasons.push("Worker impact scope and release order differ from the owner contract");
  const adoption=operation==="adopt-existing" && source?.state==="adopting";
  if(operation!=="release"&&!adoption)reasons.push("operation and reviewed source lifecycle do not match");
  if(!adoption&&source?.state!=="ready")reasons.push("legacy release state is not proven READY; do not bootstrap a live Worker");
  if(adoption){
    if(typeof reason!=="string"||reason.trim().length<8)reasons.push("explicit reviewed adoption reason required");
    reasons.push(...rollbackProblems(live,rollback));
  }
  reasons.push(...estateProblems({live,inventory}));
  if(!adoption && (live?.health?.status!==200 || live.health.json?.ok!==true))
    reasons.push("live independent monitor is not healthy; require verified recovery admission");
  for(const cap of ["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID","OPS_NOTIFY_TO"]) {
    if(!capabilities?.[cap])reasons.push("missing protected release capability "+cap);
  }
  if(capabilities?.SOURCE_PROVENANCE_SHA!==sourceCommit||!/^\d+$/.test(capabilities?.SOURCE_REVIEWED_PR||"")||Number(capabilities.SOURCE_REVIEWED_PR)<1)
    reasons.push("GitHub API reviewed source provenance missing or mismatched");
  return {allowed:reasons.length===0,reasons};
}
export async function plan(sourceRoot,sourceCommit,options={}) {
  const release=JSON.parse(readFileSync(join(resolve(sourceRoot),"release.json"),"utf8"));
  const live=await inspectLive(options.fetcher);
  const inventory=await inspectCloudflare(options.capabilities??process.env,options.inventoryFetcher??fetch);
  const operation=options.operation??process.env.KIT_RELEASE_OPERATION??"release";
  const rollback=operation==="adopt-existing"?await inspectRollback(options.capabilities??process.env,options.inventoryFetcher??fetch):null;
  const result=admission({
    sourceCommit,source:release,live,inventory,rollback,operation,reason:options.reason??process.env.RELEASE_REASON,
    githubRepository:options.githubRepository??process.env.GITHUB_REPOSITORY,
    githubRef:options.githubRef??process.env.GITHUB_REF,
    capabilities:options.capabilities??process.env
  });
  const receipt={
    schema:"opentamin.owner-admission.v1",
    at:new Date().toISOString(),
    owner:CONFIG.owner,
    source:CONFIG.source,
    sourceCommit,
    sourceReview:{sha:(options.capabilities??process.env).SOURCE_PROVENANCE_SHA??null,pr:(options.capabilities??process.env).SOURCE_REVIEWED_PR??null},
    releaseSha256:sha256(readFileSync(join(resolve(sourceRoot),"release.json"))),
    live:{build:{status:live.build?.status,commit:live.build?.json?.commit??null},health:{status:live.health?.status,ok:live.health?.json?.ok??null},protected:Object.fromEntries(Object.entries(live.protected||{}).map(([id,x])=>[id,{entry:{status:x.entry?.status,contentType:x.entry?.contentType,hasPasswordInput:x.entry?.hasPasswordInput},assets:Object.fromEntries(Object.entries(x.assets||{}).map(([k,a])=>[k,{status:a.status,contentType:a.contentType}]))}]))},inventory,rollback,operation,
    allowed:result.allowed,
    reasons:result.reasons
  };
  const folder=resolve(process.cwd(),"evidence");
  mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,"admission.json"),JSON.stringify(receipt,null,2)+"\n");
  if(!result.allowed)deny(result.reasons.join("; "));
  return receipt;
}
export async function smoke(sourceCommit,fetcher=fetch) {
  if(!HEX40.test(sourceCommit||""))deny("smoke must name immutable SHA");
  const responses={};
  for(const c of CONFIG.smoke){
    const r=await readUrl(CONFIG.origin+c.path,fetcher);
    responses[c.id]={path:c.path,status:r.status,contentType:r.contentType};
    if(r.status!==c.status)deny("smoke "+c.id+" expected "+c.status+" got "+r.status);
    if(c.id==="build" && r.json?.commit!==sourceCommit)
      deny("deployed commit does not equal tested source HEAD");
    if(c.id==="health" && r.json?.ok!==true)
      deny("health response is not monitor-verified");
  }
  for(const s of CONFIG.protectedSurfaces||[]){
    const entry=await readUrl(CONFIG.origin+s.anonymous.path,fetcher);
    responses[s.anonymous.id]={path:s.anonymous.path,status:entry.status,contentType:entry.contentType};
    if(entry.status!==s.anonymous.status||!String(entry.contentType||"").includes(s.anonymous.contentType)||
       (s.anonymous.requiredInput==="password"&&!entry.hasPasswordInput))
      deny("protected surface "+s.id+" login-form contract failed");
    for(const asset of s.protectedAssets){
      const r=await readUrl(CONFIG.origin+asset.path,fetcher);
      responses[asset.id]={path:asset.path,status:r.status,contentType:r.contentType};
      if(r.status!==asset.status)deny("protected surface "+s.id+" confidential asset is exposed");
    }
  }
  return {schema:"opentamin.smoke.v1",sourceCommit,at:new Date().toISOString(),responses};
}
if(process.argv[1] && fileURLToPath(import.meta.url)===resolve(process.argv[1])) {
  const command=process.argv[2],arg=process.argv[3],commit=process.argv[4];
  try {
    if(command==="admit")await plan(arg,commit);
    else if(command==="smoke") {
      const receipt=await smoke(arg);
      mkdirSync("evidence",{recursive:true});
      writeFileSync("evidence/smoke.json",JSON.stringify(receipt,null,2)+"\n");
      console.log("Verified deployed SHA and every OpenTamin/Kish smoke");
    } else deny("unknown CLI operation");
  }catch(e){console.error(e.message);process.exitCode=1;}
}
