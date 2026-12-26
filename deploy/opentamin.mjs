// Source-independent read-only estate and smoke predicates. This public repository is not a release executor.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDeclared } from "./release-workers.mjs";
import { projectedWorkers } from "./release-set.mjs";
const HERE = fileURLToPath(new URL(".", import.meta.url));
export const CONFIG = JSON.parse(readFileSync(join(HERE,"opentamin.json"),"utf8"));
const HEX40=/^[a-f0-9]{40}$/;
const deny=(message)=>{ throw Error("T=0 DENIED: "+message); };
async function readUrl(url,fetcher) {
  const res=await fetcher(url,{method:"GET",redirect:"error",headers:{"cache-control":"no-cache"},signal:AbortSignal.timeout(12000)});
  const bytes=Buffer.from(await res.arrayBuffer()),body=new TextDecoder().decode(bytes);
  let json=null;
  try { json=JSON.parse(body); } catch {}
  return {status:res.status,json,contentType:res.headers.get("content-type"),length:body.length,head:bytes.subarray(0,16).toString("hex"),hasPasswordInput:body.includes('name="password"'),customerEntryMarker:CONFIG.customer_acceptance.anonymous_entry.path===new URL(url).pathname&&body.includes(CONFIG.customer_acceptance.anonymous_entry.required_marker),missingMarkers:missingMarkers(new URL(url).pathname,body)};
}
const missingMarkers=(pathname,body)=>CONFIG.smoke.filter(c=>new URL(c.path,CONFIG.origin).pathname===pathname).flatMap(c=>[...(c.requiredIds||[]).filter(id=>!body.includes('id="'+id+'"')).map(id=>"id:"+id),...(c.requiredLinks||[]).filter(href=>!body.includes('href="'+href+'"')).map(href=>"href:"+href),...(c.requiredText||[]).filter(text=>!body.includes(text)).map(text=>"text:"+text)]);
/** The smoke's demands on pages, asked of the sealed site before anything is written: `read(file)` is a file of the capsule's site/, null
 *  when it holds none (a Worker writes that page; only the smoke can ask it). The landing itself must be there. */
export function sealedPageProblems(read){
  return CONFIG.smoke.filter(c=>c.requiredIds||c.requiredLinks||c.requiredText).flatMap(c=>{
    const path=new URL(c.path,CONFIG.origin).pathname,body=read(path.slice(1)+"index.html");
    if(body===null)return c.id==="root"?["the sealed site has no landing"]:[];
    return missingMarkers(path,body).map(m=>path+" lacks "+m);
  });
}
// Identity of every Worker: the site's build response covers the Workers behind it, every other one answers /api/build at its
// own origin (`own`, by name). `workers` is releaseWorkers(release.json, ...); the public audit, which cannot read the private
// source, uses the reviewed generated projection of it (opentamin.release-set.json), and every entry of it must answer.
export const PROJECTED=projectedWorkers(JSON.parse(readFileSync(join(HERE,"opentamin.release-set.json"),"utf8")),CONFIG.origin);
export function releaseIdentity(build,own={},workers=PROJECTED){
  const valid=v=>typeof v==="string"&&HEX40.test(v)?v:null;
  const answer=r=>r?.status===200?valid(r.json?.commit):null;
  const web=build?.status===200?build.json:null;
  const site=workers.find(w=>w.site).name;
  const commits=Object.fromEntries(workers.map(w=>[w.name,w.site?valid(web?.commit):w.behind?valid(web?.services?.[w.behind.role]?.commit):answer(own[w.name])]));
  const target=commits[site];
  // A service the site reports that no entry accounts for means the set is incomplete: never unified.
  const roles=new Set(workers.map(w=>w.behind?.role));
  const unified=target!==null&&Object.values(commits).every(c=>c===target)&&Object.keys(web?.services||{}).every(r=>roles.has(r));
  return {commits,unified,site};
}
const ownOrigins=workers=>Object.fromEntries(workers.filter(w=>!w.site&&!w.behind).map(w=>[w.name,w.origin]));
// An own origin that cannot be reached is a failed identity of that Worker, recorded by name rather than thrown.
async function readOwn(workers,read){
  return Object.fromEntries(await Promise.all(Object.entries(ownOrigins(workers)).map(async([name,origin])=>{
    try{return [name,await read(origin)];}catch{return [name,{status:null,json:null,unreachable:origin}];}
  })));
}
const unreachable=own=>Object.entries(own).filter(([,r])=>r.unreachable).map(([name,r])=>name+" unreachable at "+r.unreachable);
const needWorkers=workers=>{if(!Array.isArray(workers)||!workers.length)deny("the release contract's Worker set is required");};
export async function inspectLive(fetcher=fetch,{workers=PROJECTED}={}) {
  const origin=CONFIG.origin;
  const observe=async (path,base=origin)=>{try{return await readUrl(base+path,fetcher);}catch{return {status:null,json:null,contentType:null,length:0,hasPasswordInput:false};}};
  const [build,own,health,entries,customerEntry]=await Promise.all([
    observe("/api/build"),
    readOwn(workers,base=>observe("/api/build",base)),
    observe("/api/health"),
    Promise.all((CONFIG.protectedSurfaces||[]).map(async s=>{
      const [entry,assets]=await Promise.all([
        observe(s.anonymous.path),
        Promise.all(s.protectedAssets.map(async a=>[a.id,await observe(a.path)]))
      ]);
      return [s.id,{entry,assets:Object.fromEntries(assets)}];
    })),
    observe(CONFIG.customer_acceptance.anonymous_entry.path)
  ]);
  return {build,identity:releaseIdentity(build,own,workers),health,protected:Object.fromEntries(entries),customerEntry};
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
export function rollbackProblems(live,rollback,workers){
  const observed=live?.identity?.commits;
  const valid=Array.isArray(workers)&&workers.length>0&&rollback?.ok===true&&live?.build?.status===200&&
    observed?.[live.identity.site]===live?.build?.json?.commit&&
    workers.every(({name,first_deployment_possible})=>{
      const row=rollback.workers?.[name];
      // A Worker that did not exist has no version to return to and serves no identity yet.
      if(row?.first_deployment===true)return first_deployment_possible&&observed[name]===null;
      return validDeployment(row)&&row.commit===observed?.[name];
    });
  return valid?[]:["existing production rollback inventory is not reconciled"];
}
// Propagation is a distinct read-only gate. Only the exact recorded prior and
// candidate commits are allowed during convergence; missing or unexpected identities
// are a hard failure. No mutation, no health waiver, no automatic rollback here.
// priorCommits names every declared Worker: its prior commit, or null for a first deployment (never the site).
export async function awaitReleaseIdentity(sourceCommit,priorCommits,fetcher=fetch,{workers,clock=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 needWorkers(workers);
 if(!priorCommits)deny("convergence requires exact candidate and rollback identities");
 assertDeclared(workers,Object.keys(priorCommits));
 if(typeof sourceCommit!=="string"||!HEX40.test(sourceCommit)||workers.some(w=>{const p=priorCommits[w.name];return p===null?!w.first_deployment_possible:typeof p!=="string"||!HEX40.test(p);}))deny("convergence requires exact candidate and rollback identities");
 const {max_ms,interval_ms,consecutive_observations}=CONFIG.release_execution.lifecycle.propagation;
 const start=clock();let consecutive=0;
 for(let i=0;i<=Math.ceil(max_ms/interval_ms);i++){
  if(clock()-start>max_ms)break;
  const [web,own]=await Promise.all([readUrl(CONFIG.origin+"/api/build",fetcher),readOwn(workers,base=>readUrl(base+"/api/build",fetcher))]);
  const identity=releaseIdentity(web,own,workers);
  for(const {name} of workers)if(![sourceCommit,priorCommits[name]].includes(identity.commits[name]))deny("unexpected runtime identity "+name+unreachable(own).filter(x=>x.startsWith(name+" ")).map(x=>" ("+x+")").join(""));
  consecutive=identity.unified&&identity.commits[identity.site]===sourceCommit?consecutive+1:0;
  if(consecutive>=consecutive_observations&&clock()-start<=max_ms)return {schema:"opentamin.runtime-convergence.v1",sourceCommit,identity,observations:consecutive,elapsedMs:clock()-start};
  if(i<Math.ceil(max_ms/interval_ms)&&clock()-start<max_ms)await sleep(interval_ms);
 }
 deny("runtime convergence deadline exceeded");
}
// Health is judged only by a monitor run of the candidate: /api/health carries the monitor's last run, and a run from before
// activation describes the previous version (2026-12-20: a release that repaired the failing monitor was rolled back by the old
// version's verdict, and a healthy old verdict would have passed a broken candidate). Waits, bounded by
// lifecycle.monitor_verification (at least one monitor cron interval and a run), for a run at or after activatedAt; that run decides.
export async function awaitCandidateHealth(activatedAt,fetcher=fetch,{clock=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 if(!Number.isFinite(activatedAt))deny("smoke must name activatedAt: health is judged only by a monitor run of the candidate");
 const {max_ms,interval_ms}=CONFIG.release_execution.lifecycle.monitor_verification;
 const start=clock();
 for(;;){
  const r=await readUrl(CONFIG.origin+"/api/health",fetcher);
  const last=Date.parse(r.json?.monitor?.last||"");
  if(Number.isFinite(last)&&last>=activatedAt){
   if(r.status!==200||r.json?.ok!==true)deny("monitor run of the candidate failed: "+(r.json?.monitor?.failed||[]).join(", ")+" ("+r.json?.monitor?.last+")");
   return {r,monitorRun:r.json.monitor.last,waitedMs:clock()-start};
  }
  if(clock()-start+interval_ms>max_ms)deny("no monitor run of the candidate within "+max_ms+" ms (last run "+(r.json?.monitor?.last||"none")+")");
  await sleep(interval_ms);
 }
}
export async function smoke(sourceCommit,fetcher=fetch,{workers,priorCommits,clock,sleep,activatedAt}={}) {
  needWorkers(workers);
  if(typeof sourceCommit!=="string"||!HEX40.test(sourceCommit))deny("smoke must name immutable SHA");
  if(!Number.isFinite(activatedAt))deny("smoke must name activatedAt: health is judged only by a monitor run of the candidate");
  const convergence=priorCommits?await awaitReleaseIdentity(sourceCommit,priorCommits,fetcher,{workers,clock,sleep}):null;
  const responses={};
  let identity,health;
  for(const c of CONFIG.smoke){
    if(c.id==="health"){
      const h=await awaitCandidateHealth(activatedAt,fetcher,{clock,sleep});
      health={monitorRun:h.monitorRun,waitedMs:h.waitedMs};
      responses[c.id]={path:c.path,status:h.r.status,contentType:h.r.contentType};
      continue;
    }
    const r=await readUrl(CONFIG.origin+c.path,fetcher);
    responses[c.id]={path:c.path,status:r.status,contentType:r.contentType};
    if(r.status!==c.status)deny("smoke "+c.id+" expected "+c.status+" got "+r.status);
    if(c.contentType&&!String(r.contentType||"").includes(c.contentType))deny("smoke "+c.id+" MIME mismatch");
    if(c.startsWithHex&&!r.head.startsWith(c.startsWithHex))deny("smoke "+c.id+" is not the file it is named after: it starts "+(r.head.slice(0,c.startsWithHex.length)||"empty"));
    if(r.missingMarkers.length)deny("smoke "+c.id+" missing declared controls or links: "+r.missingMarkers.join(", "));
    if(Object.entries(c.requiredJson||{}).some(([k,v])=>!r.json||!Object.hasOwn(r.json,k)||r.json[k]!==v))deny("smoke "+c.id+" JSON boundary mismatch");
    if(c.id==="manifest"&&(!r.json?.name||r.json?.display!=="browser"||!r.json?.icons?.some(i=>typeof i?.src==="string"&&i.src.split("?")[0]==="/favicon.svg")))deny("smoke manifest content mismatch");
    if(c.id==="build"){
      const own=await readOwn(workers,base=>readUrl(base+"/api/build",fetcher));
      identity=releaseIdentity(r,own,workers);
      if(!identity.unified||identity.commits[identity.site]!==sourceCommit)
        deny(["all declared Workers must serve the tested source HEAD",...unreachable(own)].join(": "));
    }
  }
  // A link the landing must carry is opened too: present but broken behind (the 2026-12 workspace 1101) is a failed release.
  // The anonymous customer entry answers its declared sign-in; every other required link answers 2xx.
  const entry=CONFIG.customer_acceptance.anonymous_entry;
  for(const href of CONFIG.smoke.find(c=>c.id==="root")?.requiredLinks||[]){
    const r=await readUrl(CONFIG.origin+href,fetcher);
    responses["link:"+href]={path:href,status:r.status,contentType:r.contentType};
    if(href===entry.path){
      if(r.status!==entry.status||!String(r.contentType||"").includes(entry.content_type)||!r.customerEntryMarker)
        deny("anonymous entry "+href+" expected "+entry.status+" with its sign-in, got "+r.status);
    }else if(r.status<200||r.status>299)deny("required link "+href+" answers "+r.status);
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
  return {schema:"opentamin.smoke.v1",sourceCommit,identity,convergence,health,at:new Date().toISOString(),responses};
}
