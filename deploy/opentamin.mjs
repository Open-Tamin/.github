// Source-independent read-only estate and smoke predicates. This public repository is not a release executor.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = fileURLToPath(new URL(".", import.meta.url));
export const CONFIG = JSON.parse(readFileSync(join(HERE,"opentamin.json"),"utf8"));
const HEX40=/^[a-f0-9]{40}$/;
const deny=(message)=>{ throw Error("T=0 DENIED: "+message); };
async function readUrl(url,fetcher) {
  const res=await fetcher(url,{method:"GET",redirect:"error",headers:{"cache-control":"no-cache"},signal:AbortSignal.timeout(12000)});
  const body=await res.text();
  let json=null;
  try { json=JSON.parse(body); } catch {}
  return {status:res.status,json,contentType:res.headers.get("content-type"),length:body.length,hasPasswordInput:body.includes('name="password"')};
}
// The Web build response covers the two bound services. Monitor is independent.
export function releaseIdentity(build,monitor){
  const valid=v=>typeof v==="string"&&HEX40.test(v)?v:null;
  const web=build?.status===200?build.json:null;
  const commits={
    "opentamin-web":valid(web?.commit),
    "opentamin-comms-engine":valid(web?.services?.messages?.commit),
    "opentamin-mail-sender":valid(web?.services?.delivery?.commit),
    "opentamin-monitor":monitor?.status===200?valid(monitor.json?.commit):null
  };
  const target=commits["opentamin-web"];
  const unified=target!==null&&CONFIG.workers.length===Object.keys(commits).length&&
    new Set(CONFIG.workers).size===CONFIG.workers.length&&CONFIG.workers.every(w=>commits[w]===target);
  return {commits,unified};
}
export async function inspectLive(fetcher=fetch) {
  const origin=CONFIG.origin;
  const observe=async (path,base=origin)=>{try{return await readUrl(base+path,fetcher);}catch{return {status:null,json:null,contentType:null,length:0,hasPasswordInput:false};}};
  const [build,monitor,health,entries]=await Promise.all([
    observe("/api/build"),
    observe("/api/build",CONFIG.monitorOrigin),
    observe("/api/health"),
    Promise.all((CONFIG.protectedSurfaces||[]).map(async s=>{
      const [entry,assets]=await Promise.all([
        observe(s.anonymous.path),
        Promise.all(s.protectedAssets.map(async a=>[a.id,await observe(a.path)]))
      ]);
      return [s.id,{entry,assets:Object.fromEntries(assets)}];
    }))
  ]);
  return {build,identity:releaseIdentity(build,monitor),health,protected:Object.fromEntries(entries)};
}
// One declarative, stakeholder-bound protected-surface contract governs both
// pre-effect admission and post-effect smoke. No route-specific status in code.
export function protectedResponseProblems(live) {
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
  }
  return reasons;
}
export function protectedProblems(live,inventory={}) {
 return [...protectedResponseProblems(live),...(CONFIG.protectedSurfaces||[]).filter(s=>inventory?.routeMatched?.[s.id]!==true).map(s=>"protected surface "+s.id+" route/Worker ownership not verified")];
}
export function publicProblems(live,{requireHealthy=false}={}){
 const reasons=[];
 if(live?.build?.status!==200||!HEX40.test(live.build.json?.commit||""))reasons.push("current production commit cannot be read and reconciled");
 if(![200,503].includes(live?.health?.status)||typeof live?.health?.json?.ok!=="boolean")reasons.push("existing monitor health is not readable; unknown scope cannot be adopted");
 if(requireHealthy&&live?.identity?.unified!==true)reasons.push("public Worker revisions are inconsistent or unavailable");
 if(requireHealthy&&(live?.health?.status!==200||live?.health?.json?.ok!==true))reasons.push("production monitor is not healthy");
 return [...reasons,...protectedResponseProblems(live)];
}
// Estate predicates are independent of source identity and are shared by both admission stages.
export function estateProblems({live,inventory}={}){
  const reasons=[];
  if(inventory?.ok!==true||inventory.accountVerified!==true)reasons.push("Cloudflare Worker/D1/R2/zone resources not verified as OpenTamin-owned");
  reasons.push(...publicProblems(live));
  for(const s of CONFIG.protectedSurfaces||[])if(inventory?.routeMatched?.[s.id]!==true)reasons.push("protected surface "+s.id+" route/Worker ownership not verified");
  return reasons;
}
// A mixed baseline may be inventoried for recovery, never accepted as a release.
export function validDeployment(row){
  return typeof row?.commit==="string"&&HEX40.test(row.commit)&&
    typeof row.version==="string"&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.version);
}
export function rollbackProblems(live,rollback){
  const observed=live?.identity?.commits;
  const valid=rollback?.ok===true&&live?.build?.status===200&&
    observed?.["opentamin-web"]===live?.build?.json?.commit&&
    CONFIG.workers.every(name=>{
      const row=rollback.workers?.[name];
      return validDeployment(row)&&row.commit===observed?.[name];
    });
  return valid?[]:["existing production rollback inventory is not reconciled"];
}
export async function smoke(sourceCommit,fetcher=fetch) {
  if(typeof sourceCommit!=="string"||!HEX40.test(sourceCommit))deny("smoke must name immutable SHA");
  const responses={};
  let identity;
  for(const c of CONFIG.smoke){
    const r=await readUrl(CONFIG.origin+c.path,fetcher);
    responses[c.id]={path:c.path,status:r.status,contentType:r.contentType};
    if(r.status!==c.status)deny("smoke "+c.id+" expected "+c.status+" got "+r.status);
    if(c.id==="build"){
      identity=releaseIdentity(r,await readUrl(CONFIG.monitorOrigin+"/api/build",fetcher));
      if(!identity.unified||identity.commits["opentamin-web"]!==sourceCommit)
        deny("all declared Workers must serve the tested source HEAD");
    }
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
  if(!identity?.unified)deny("missing build receipt");
  return {schema:"opentamin.smoke.v1",sourceCommit,identity,at:new Date().toISOString(),responses};
}
