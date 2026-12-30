// Read-only Cloudflare inventory: no write method, token never logged, errors fail closed.
// Binds OpenTamin's exact Worker/D1/R2/zone before any production side effect.
import {CONFIG,validDeployment} from "./opentamin.mjs";
import {priorDeployment,releaseLabels,rollbackLabel} from "./release-workers.mjs";
const ID=/^[a-fA-F0-9]{32}$/;
// Authentication is held by the existing owner-side Cloudflare API client, never by CI.
// The Worker and D1 sets are the release contract's (release-workers.mjs): without it nothing is scoped, so nothing is read.
function expectedFor(workers=[],databases=[]){
 return {
  workers:[...new Set([...workers.map(w=>w.name),...(CONFIG.protectedSurfaces||[]).map(s=>s.worker)])],
  d1:databases.map(d=>d.name),
  r2:["opentamin-backups","opentamin-kish-media","opentamin-seal-witness"]
 };
}
function reader(connection,expected=expectedFor()){
 const account=connection?.account;
 if(!ID.test(account||"")||typeof connection?.get!=="function")throw Error("T=0 DENIED: owner Cloudflare read capability unavailable");
 return {account,get:async(path)=>{
  const base="/accounts/"+account;
  const allowed=new Set([base+"/workers/scripts",...expected.d1.map(n=>base+"/d1/database?name="+encodeURIComponent(n)),...expected.r2.map(n=>base+"/r2/buckets/"+encodeURIComponent(n)),...expected.workers.flatMap(n=>["settings","deployments","secrets"].map(k=>base+"/workers/scripts/"+encodeURIComponent(n)+"/"+k)),"/zones?name=opentamin.com&account.id="+account]);
  const scopedVersion=expected.workers.some(n=>path.startsWith(base+"/workers/scripts/"+encodeURIComponent(n)+"/versions/")&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(path.split("/").at(-1)));
  const scoped=allowed.has(path)||scopedVersion||/^\/zones\/[a-fA-F0-9]{32}\/workers\/routes$/.test(path);
  if(!scoped)throw Error("T=0 DENIED: Cloudflare read outside declared boundary");
  const data=await connection.get(path);
  if(data?.success!==true)throw Error("T=0 DENIED: Cloudflare inventory API rejected the request "+JSON.stringify((data?.errors||[]).map(e=>({code:e?.code}))));
  return data.result;
 }};
}
export const ownerCloudflareReader=(connection,release)=>reader(connection,required(release));
const required=release=>{
 if(!release?.workers?.length||!release?.databases?.length)throw Error("T=0 DENIED: the release contract is required for an estate inventory");
 return expectedFor(release.workers,release.databases);
};
export function inventoryVerdict(actual,release) {
 const expected=required(release);
 const missing=Object.fromEntries(Object.entries(expected).map(([key,names])=>[
   key,names.filter(name=>!(actual[key]||[]).includes(name))
 ]));
 const routeMatched=Object.fromEntries((CONFIG.protectedSurfaces||[]).map(s=>[
   s.id,(actual.routes||[]).some(r=>r.pattern===s.route&&r.script===s.worker)
 ]));
 return {ok:Object.values(missing).every(a=>a.length===0)&&actual.zone==="opentamin.com"&&
    Object.values(routeMatched).every(Boolean),
  missing,routeMatched,zoneMatched:actual.zone==="opentamin.com"};
}
export async function inspectCloudflare(connection,release) {
 const expected=required(release);
 const {account,get}=reader(connection,expected);
 const endpoints={
  workers:"/accounts/"+account+"/workers/scripts",
  zones:"/zones?name=opentamin.com&account.id="+account
 };
 const [workers,d1Pages,r2,zones]=await Promise.all([
  get(endpoints.workers),
  Promise.all(expected.d1.map(n=>get("/accounts/"+account+"/d1/database?name="+encodeURIComponent(n)))),
  Promise.all(expected.r2.map(n=>get("/accounts/"+account+"/r2/buckets/"+encodeURIComponent(n)))),
  get(endpoints.zones)
 ]);
 const ownedZone=Array.isArray(zones)?zones.find(z=>z.name==="opentamin.com"&&z.account?.id===account):null;
 const routes=ownedZone?.id?await get("/zones/"+ownedZone.id+"/workers/routes"):[];
 const names=(rows,key="name")=>Array.isArray(rows)?rows.map(x=>x?.[key]).filter(x=>typeof x==="string"):[];
 const actual={
  workers:names(workers,"id"),
  d1:names(d1Pages.flatMap(rows=>Array.isArray(rows)?rows:[])),
  r2:names(r2),
  routes:Array.isArray(routes)?routes:[],
  zone:ownedZone?"opentamin.com":null
 };
 // Store only the exact OWNED resources from the approved contract, not unrelated account inventory.
 const verdict=inventoryVerdict(actual,release);
 return {schema:"opentamin.cloudflare-inventory.v1",
    ...verdict,
    observed:Object.fromEntries(Object.entries(expected).map(([key,arr])=>[
      key,arr.filter(name=>actual[key].includes(name))
    ])),
    accountVerified:verdict.zoneMatched,
    requestMethods:["GET"]
 };
}

// A native commit annotation must agree when present. Wrangler uploads
// identify their handoff in a tag and message, not in workers/commit_sha.
// A partial stamp, a conflicting annotation or an activation of a different
// source cannot be reconciled. The live service identity is checked separately.
function versionCommit(v,active){
 const bindings=v?.resources?.bindings?.filter(b=>b.name==="BUILD_COMMIT")??[];
 if(bindings.length!==1||bindings[0].type!=="plain_text")return null;
 const sha=bindings[0].text,a=v?.annotations;
 if(typeof sha!=="string"||!/^[a-f0-9]{40}$/.test(sha)||!a||!active?.id)return null;
 const native=Object.hasOwn(a,"workers/commit_sha");
 if(native&&a["workers/commit_sha"]!==sha)return null;
 if(native&&!Object.hasOwn(a,"workers/tag")&&!Object.hasOwn(a,"workers/message"))return sha;
 const message=a["workers/message"];
 if(typeof message!=="string")return null;
 const handoff=message.match(/ handoff ([1-9][0-9]*\/[1-9][0-9]*)$/)?.[1];
 if(!handoff)return null;
 const labels=releaseLabels(sha,handoff);
 // A first deploy passes the upload message to wrangler deploy. A
 // prepared version is activated separately with the activation message.
 const activation=active.annotations?.["workers/message"];
 const failed=typeof activation==="string"&&activation.match(/^rollback from ([a-f0-9]{40}) to version /)?.[1];
 const restored=failed&&activation===rollbackLabel(failed,v.id);
 if(a["workers/tag"]!==labels.tag||message!==labels.upload||!(activation===labels.activation||activation===labels.upload||restored))return null;
 return sha;
}

/** Exact rollback metadata, without retrieving any secret values. Only the declared Workers. */
export async function inspectRollback(connection,release){
 const {account,get}=reader(connection,required(release));
 const workers=Object.fromEntries(await Promise.all(release.workers.map(async worker=>{
   const {name}=worker;
   const base="/workers/scripts/"+encodeURIComponent(name);
   const endpoint="/accounts/"+account+base;
   let d;
   const prior=await priorDeployment(worker,async()=>(d=await get(endpoint+"/deployments")));
   if(prior.first_deployment)return [name,{commit:null,version:null,first_deployment:true}];
   const {version}=prior;
   if(!validDeployment({commit:"0".repeat(40),version}))return [name,{commit:null,version:null}];
   const v=await get(endpoint+"/versions/"+version);
   const commit=versionCommit(v,d?.deployments?.[0]);
   if(v?.id!==version||!commit)return [name,{commit:null,version}];
   const after=await get(endpoint+"/deployments");
   const active=after?.deployments?.[0]?.versions;
   if(after?.deployments?.[0]?.id!==d?.deployments?.[0]?.id||versionCommit(v,after?.deployments?.[0])!==commit||active?.length!==1||active[0].percentage!==100||active[0].version_id!==version)return [name,{commit:null,version}];
   return [name,{commit,version}];
 })));
 return {ok:release.workers.every(({name})=>workers[name].first_deployment===true||validDeployment(workers[name])),workers};
}

// Re-enter only the activation already proven by this attempt. The current
// candidate inventory is never a replacement for its rollback inventory.
export async function verifyActivation(connection,{workers,databases,sha,handoff,prior,prepared}){
 const {account,get}=ownerCloudflareReader(connection,{workers,databases});
 const base="/accounts/"+account,labels=releaseLabels(sha,handoff);
 const requireMatch=(ok,what)=>{if(!ok)throw Error("T=0 DENIED: cannot resume "+what);};
 const equal=(a,b)=>a.length===b.length&&a.slice().sort().every((x,i)=>x===b.slice().sort()[i]);
 const zones=await get("/zones?name=opentamin.com&account.id="+account);
 const zone=zones.find(z=>z.name==="opentamin.com"&&z.account?.id===account);
 requireMatch(ID.test(zone?.id??""),"zone");
 const rules=await get("/zones/"+zone.id+"/workers/routes");
 for(const w of workers){
  const endpoint=base+"/workers/scripts/"+encodeURIComponent(w.name);
  const old=prior[w.name],version=prepared[w.name];
  requireMatch(validDeployment({version,commit:sha})&&version!==old.version,"version "+w.name);
  const routes=w.routeEntries;
  requireMatch(Array.isArray(routes)&&(!w.routes||routes.length>0),"unreadable routes "+w.name);
  const wanted=routes.filter(x=>!x.custom_domain);
  requireMatch(wanted.every(x=>x.zone_name==="opentamin.com"&&typeof x.pattern==="string")&&
    equal(wanted.map(x=>x.pattern),rules.filter(x=>x.script===w.name).map(x=>x.pattern)),"routes "+w.name);
  for(const x of routes.filter(x=>x.custom_domain)){
   requireMatch(x.pattern==="opentamin.com","domain");
   const result=await connection.get(base+"/workers/domains?hostname=opentamin.com");
   requireMatch(result?.success===true&&result.result?.length===1&&result.result[0].hostname===x.pattern&&
    result.result[0].enabled===true&&result.result[0].service===w.name,"domain "+w.name);
  }
  if(w.crons){
   const schedules=await connection.get(endpoint+"/schedules");
   requireMatch(schedules?.success===true&&Array.isArray(schedules.result?.schedules)&&
    equal(w.crons,schedules.result.schedules.map(r=>r.cron)),"schedules "+w.name);
  }
  if(!old.first_deployment){
   requireMatch(validDeployment(old),"rollback identity "+w.name);
   const prev=await get(endpoint+"/versions/"+old.version);
   const commits=prev?.resources?.bindings?.filter(b=>b.name==="BUILD_COMMIT");
   requireMatch(prev?.id===old.version&&commits?.length===1&&commits[0].type==="plain_text"&&
    commits[0].text===old.commit,"rollback version "+w.name);
  }
  const v=await get(endpoint+"/versions/"+version);
  requireMatch(v?.annotations?.["workers/message"]===labels.upload,"handoff "+w.name);
 }
 const observed=await inspectRollback(connection,{workers,databases});
 requireMatch(observed.ok&&workers.every(w=>observed.workers[w.name].commit===sha&&
   observed.workers[w.name].version===prepared[w.name]),"active deployment");
}
