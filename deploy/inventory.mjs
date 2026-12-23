// Read-only Cloudflare inventory: no write method, token never logged, errors fail closed.
// Binds OpenTamin's exact Worker/D1/R2/zone before any production side effect.
import {CONFIG,validDeployment} from "./opentamin.mjs";
const ID=/^[a-fA-F0-9]{32}$/;
// Authentication is held by the existing owner-side Cloudflare API client, never by CI.
function reader(connection){
 const account=connection?.account;
 if(!ID.test(account||"")||typeof connection?.get!=="function")throw Error("T=0 DENIED: owner Cloudflare read capability unavailable");
 return {account,get:async(path)=>{
  const base="/accounts/"+account;
  const allowed=new Set([base+"/workers/scripts",...expected.d1.map(n=>base+"/d1/database?name="+encodeURIComponent(n)),...expected.r2.map(n=>base+"/r2/buckets/"+encodeURIComponent(n)),...CONFIG.workers.flatMap(n=>["settings","deployments","secrets"].map(k=>base+"/workers/scripts/"+encodeURIComponent(n)+"/"+k)),"/zones?name=opentamin.com&account.id="+account]);
  const scopedVersion=CONFIG.workers.some(n=>path.startsWith(base+"/workers/scripts/"+encodeURIComponent(n)+"/versions/")&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(path.split("/").at(-1)));
  const scoped=allowed.has(path)||scopedVersion||/^\/zones\/[a-fA-F0-9]{32}\/workers\/routes$/.test(path);
  if(!scoped)throw Error("T=0 DENIED: Cloudflare read outside declared boundary");
  const data=await connection.get(path);
  if(data?.success!==true)throw Error("T=0 DENIED: Cloudflare inventory API rejected the request");
  return data.result;
 }};
}
export {reader as ownerCloudflareReader};
const expected={
  workers:[...new Set([...CONFIG.workers,...(CONFIG.protectedSurfaces||[]).map(s=>s.worker)])],
  d1:["opentamin-web","opentamin-monitor"],
  r2:["opentamin-backups","opentamin-kish-media","opentamin-seal-witness"]
};
export function inventoryVerdict(actual) {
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
export async function inspectCloudflare(connection) {
 const {account,get}=reader(connection);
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
 const verdict=inventoryVerdict(actual);
 return {schema:"opentamin.cloudflare-inventory.v1",
    ...verdict,
    observed:Object.fromEntries(Object.entries(expected).map(([key,arr])=>[
      key,arr.filter(name=>actual[key].includes(name))
    ])),
    accountVerified:verdict.zoneMatched,
    requestMethods:["GET"]
 };
}

/** Exact rollback metadata, without retrieving any secret values. Only the declared Workers. */
export async function inspectRollback(connection){
 const {account,get}=reader(connection);
 const workers=Object.fromEntries(await Promise.all(CONFIG.workers.map(async name=>{
   const base="/workers/scripts/"+encodeURIComponent(name);
   const endpoint="/accounts/"+account+base;
   const d=await get(endpoint+"/deployments");
   const versions=d?.deployments?.[0]?.versions;
   const version=versions?.length===1&&versions[0].percentage===100?versions[0].version_id:null;
   if(!validDeployment({commit:"0".repeat(40),version}))return [name,{commit:null,version:null}];
   const v=await get(endpoint+"/versions/"+version);
   const commit=v?.resources?.bindings?.find(b=>b.name==="BUILD_COMMIT"&&b.type==="plain_text")?.text;
   if(v?.id!==version||v?.annotations?.["workers/commit_sha"]!==commit)return [name,{commit:null,version}];
   const after=await get(endpoint+"/deployments");
   const active=after?.deployments?.[0]?.versions;
   if(after?.deployments?.[0]?.id!==d?.deployments?.[0]?.id||active?.length!==1||active[0].percentage!==100||active[0].version_id!==version)return [name,{commit:null,version}];
   return [name,{commit,version}];
 })));
 return {ok:CONFIG.workers.every(name=>validDeployment(workers[name])),workers};
}
