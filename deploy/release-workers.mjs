// The one derivation of what a release deploys: the platform's release.json `workers[]` and the wrangler config each entry names.
// No Worker or database list is written by hand in this repository or in a release runner. Read-only: no network, no writes.
import {existsSync,readFileSync,readdirSync,realpathSync} from "node:fs";
import {backupPlan} from "./recovery.mjs";
import {resourcesOf} from "./provision.mjs";
import {join,posix} from "node:path";
export const CONTROLLER=JSON.parse(readFileSync(new URL("./opentamin.json",import.meta.url),"utf8"));
export const PROJECT=CONTROLLER.project;
// workers.dev origins are only ever this account's: the subdomain of the reviewed monitor origin.
export const SUBDOMAIN=new URL(CONTROLLER.monitorOrigin).hostname.split(".")[1];
// The same relative-path pattern the handoff accepts (.github/workflows/release-handoff.yml).
const CONFIG_PATH=/^(?:workers\/[a-z0-9-]+\/)?wrangler\.toml$/;
// A file of the capsule itself: no symlink anywhere below its root.
function inside(dir,path){
  if(realpathSync(join(dir,path))!==join(realpathSync(dir),path))deny("symlink in capsule: "+path);
  return join(dir,path);
}

const deny=message=>{ throw Error("T=0 DENIED: "+message); };
// The accepted subset of TOML, deliberately smaller than TOML: this repository has no TOML parser dependency. One pass over the
// lines both validates and extracts; a line that does not match the grammar refuses the file. Everything read from a config is
// read from the structure this returns.
const KEY="[A-Za-z0-9_-]+";
const HEADER=new RegExp("^[ \\t]*(\\[\\[?)("+KEY+"(?:\\."+KEY+")*)(\\]\\]?)[ \\t]*(?:#.*)?$");
const ASSIGN=new RegExp("^[ \\t]*("+KEY+")[ \\t]*=[ \\t]*");
// basic string | literal string | boolean | integer
const SCALAR=/"(?:[^"\\]|\\["\\btnfr]|\\u[0-9A-Fa-f]{4})*"|'[^']*'|true|false|[+-]?(?:0|[1-9](?:_?[0-9])*)/y;
const BLANK=/^[ \t]*(?:#.*)?$/;
export function readToml(text,where){
  const doc={top:{},tables:{},arrays:{}};
  let line="",number=0,at=0,table=doc.top,routes=null,comma=true;
  const refuse=what=>deny("unsupported TOML form in "+where+" line "+number+": "+what);
  const space=()=>{ while(line[at]===" "||line[at]==="\t")at++; };
  const eat=ch=>{ space(); if(line[at]!==ch)return false; at++; return true; };
  const end=()=>{ if(!BLANK.test(line.slice(at)))refuse("text after the value"); };
  const set=(target,key,value)=>{
    if(key==="__proto__"||Object.hasOwn(target,key))refuse("duplicate or reserved key "+key);
    target[key]=value;
  };
  const scalar=()=>{
    space(); SCALAR.lastIndex=at;
    const token=SCALAR.exec(line)?.[0]??refuse("value");
    at+=token.length;
    if(token[0]==='"')return JSON.parse(token);
    if(token[0]==="'")return token.slice(1,-1);
    return token==="true"?true:token==="false"?false:Number(token.replaceAll("_",""));
  };
  // Items up to `close` on this line, comma separated, a trailing comma allowed.
  const list=(close,item)=>{ while(!eat(close)){ item(); if(!eat(",")){ if(!eat(close))refuse("expected "+close); return; } } };
  // The first inline table accepted: an entry of the top-level `routes` array, which the platform's configs declare that way.
  const route=()=>{
    if(!eat("{"))return scalar();
    const entry={};
    list("}",()=>{ space(); const m=ASSIGN.exec(line.slice(at))??refuse("key"); at+=m[0].length; set(entry,m[1],scalar()); });
    return entry;
  };
  const lines=text.split(/\r?\n/);
  for(line of lines){
    number++; at=0;
    // Anything a real TOML parser could split into lines differently.
    if(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/.test(line))refuse("control character");
    if(BLANK.test(line))continue;
    if(routes){
      if(eat("]")){ end(); routes=null; continue; }
      if(!comma)refuse("missing comma");
      routes.push(route()); comma=eat(","); end(); continue;
    }
    const header=HEADER.exec(line);
    if(header){
      const [,open,name,close]=header,array=open==="[[",head=name.split(".")[0];
      if(close.length!==open.length)refuse("table header");
      if(name.split(".").includes("__proto__")||head==="env"||Object.hasOwn(doc.top,head))refuse("table "+name);
      // What the controller reads exists in one shape only.
      if(["d1_databases","r2_buckets","services","workflows","ratelimits","secrets_store_secrets"].includes(head)&&!(array&&name===head))refuse("table "+name);
      if(head==="limits"&&!(!array&&name===head))refuse("table "+name);
      if(head==="triggers"&&!(!array&&name===head))refuse("table "+name);
      table={};
      if(array){
        if(Object.hasOwn(doc.tables,name))refuse("table and array of tables "+name);
        (doc.arrays[name]??=[]).push(table);
      }else{
        if(Object.hasOwn(doc.arrays,name))refuse("table and array of tables "+name);
        set(doc.tables,name,table);
      }
      continue;
    }
    const assign=ASSIGN.exec(line)??refuse("line");
    const key=assign[1];
    at=assign[0].length;
    if(table===doc.top&&["env","d1_databases","r2_buckets","services","triggers","workflows","limits","ratelimits","secrets_store_secrets"].includes(key))refuse("key "+key);
    const inRoutes=table===doc.top&&key==="routes";
    // The second inline table accepted: `props = { caller = "..." }` of a [[services]] entry (a named entrypoint's caller).
    if(key==="props"&&doc.arrays.services?.includes(table)&&eat("{")){
      space(); const m=ASSIGN.exec(line.slice(at))??refuse("key");
      if(m[1]!=="caller")refuse("props."+m[1]);
      at+=m[0].length;
      const caller=scalar();
      if(typeof caller!=="string"||!eat("}"))refuse("props takes only caller");
      set(table,key,{caller}); end(); continue;
    }
    // The third: `simple = { limit = n, period = n }` of a [[ratelimits]] entry.
    if(key==="simple"&&doc.arrays.ratelimits?.includes(table)){ space(); if(line[at]!=="{")refuse("simple"); set(table,key,route()); end(); continue; }
    if(eat("[")){
      space();
      if(inRoutes&&(at===line.length||line[at]==="#")){ routes=[]; comma=true; set(table,key,routes); continue; }
      const values=[];
      list("]",()=>values.push(inRoutes?route():scalar()));
      set(table,key,values);
    }else set(table,key,scalar());
    end();
  }
  if(routes)refuse("routes array is not closed");
  return doc;
}

// Everything the platform's six configs use, and nothing else: a key that changes where or how a Worker is built or bound
// (account_id, [build], [alias], [define], [unsafe], tsconfig and the like) is never accepted unreviewed.
const ALLOWED={
  top:["name","main","compatibility_date","compatibility_flags","workers_dev","preview_urls","routes"],
  tables:["assets","browser","limits","observability","triggers","vars","previews.vars"],
  arrays:["d1_databases","r2_buckets","services","send_email","durable_objects.bindings","migrations","workflows","ratelimits","secrets_store_secrets"]
};

/** The few facts a release takes from one config. */
function workerFacts(text,where){
  const {top,tables,arrays}=readToml(text,where);
  const refuse=what=>deny("unsupported TOML form in "+where+": "+what);
  for(const [kind,names] of [["top",Object.keys(top)],["tables",Object.keys(tables)],["arrays",Object.keys(arrays)]])
    for(const n of names)if(!ALLOWED[kind].includes(n))deny("wrangler_key_not_allowed: "+n+" in "+where);
  const string=value=>value===undefined||typeof value==="string"?value:refuse("expected a string");
  const databases=(arrays.d1_databases??[]).map(d=>({name:string(d.database_name),id:string(d.database_id),migrations_dir:string(d.migrations_dir)??"migrations",migrations_named:d.migrations_dir!==undefined}));
  const buckets=(arrays.r2_buckets??[]).map(b=>string(b.bucket_name));
  const services=(arrays.services??[]).map(x=>string(x.service));
  // a caller prop names the Worker that holds the binding, never another
  for(const x of arrays.services??[])if(x.props&&x.props.caller!==top.name)refuse("props.caller is not this Worker");
  for(const [k,v] of Object.entries(tables.limits??{}))if(!["cpu_ms","subrequests"].includes(k)||!Number.isInteger(v))refuse("limits takes cpu_ms and subrequests");
  for(const w of arrays.workflows??[]){
    if(Object.keys(w).sort().join()!=="binding,class_name,name")refuse("workflows take name, binding, class_name");
    if(!string(w.name)?.startsWith(PROJECT+"-"))refuse("workflow "+w.name+" does not carry the prefix "+PROJECT+"-");
  }
  for(const l of arrays.ratelimits??[]){
    if(Object.keys(l).sort().join()!=="name,namespace_id,simple"||!string(l.name)||!string(l.namespace_id))refuse("ratelimits take name, namespace_id, simple");
    const {limit,period}=l.simple;
    if(Object.keys(l.simple).sort().join()!=="limit,period"||!Number.isInteger(limit)||limit<1||![10,60].includes(period))refuse("a rate limit takes a limit of at least 1 and a period of 10 or 60 seconds");
  }
  // A secret of the account's Secrets Store: named here, its value never; the store is shared, so the name carries the project's prefix.
  const store_secrets=(arrays.secrets_store_secrets??[]).map(x=>{
    if(Object.keys(x).sort().join()!=="binding,secret_name,store_id"||!SECRET_NAME.test(string(x.binding)??"")||!/^[0-9a-f]{32}$/.test(string(x.store_id)??""))refuse("secrets_store_secrets take binding, store_id, secret_name");
    prefixed("store secret",x.secret_name);
    return {binding:x.binding,store_id:x.store_id,secret_name:x.secret_name};
  });
  const names=[...Object.keys(top),...Object.keys(tables),...Object.keys(arrays)];
  const routes=names.some(n=>/^routes?(\.|$)/.test(n));
  const crons=tables.triggers?.crons??null;
  if(crons!==null&&!(Array.isArray(crons)&&crons.every(c=>typeof c==="string")))refuse("crons");
  const durable=names.some(n=>/^durable_objects(\.|$)/.test(n))||(arrays.migrations??[]).some(m=>m.new_classes||m.new_sqlite_classes);
  return {routeEntries:top.routes??[],workflows:arrays.workflows??[],name:string(top.name),workersDev:top.workers_dev,databases,buckets,services,routes,crons,durable,store_secrets};
}

export const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function prefixed(kind,name){
  if(typeof name!=="string"||!name.startsWith(PROJECT+"-"))deny(kind+" "+name+" does not carry the prefix "+PROJECT+"-");
}

export const SECRET_NAME=/^[A-Z][A-Z0-9_]*$/;
/** The secret NAMES release.json requires per config path: owner.targets and secrets. optional_secrets are not required; no value is here. */
function declaredSecrets(releaseDoc,paths){
  // An absent key declares nothing; a present one of another shape (null, {}) is refused, never read as "no requirement".
  const listed=(value,key)=>value===undefined?[]:Array.isArray(value)?value:deny("malformed release.json: "+key+" is not a list");
  const {owner}=releaseDoc;
  if(owner!==undefined&&(owner===null||typeof owner!=="object"||Array.isArray(owner)))deny("malformed release.json: owner is not an object");
  if(listed(releaseDoc.generated_secrets,"generated_secrets").length)
    deny("release.json generated_secrets name no Worker, so this controller cannot check them");
  const out=new Map(),seen=new Set();
  for(const list of [listed(owner?.targets,"owner.targets"),listed(releaseDoc.secrets,"secrets")]){
    for(const entry of list){
      // closed like the release schema: an env (no environments are released) or a value field is refused, not ignored
      if(!entry||Object.keys(entry).sort().join()!=="name,wrangler"||typeof entry.name!=="string"||!SECRET_NAME.test(entry.name))
        deny("secret declaration must be exactly {name, wrangler}");
      const {name,wrangler}=entry;
      if(!paths.has(wrangler))deny("secret "+name+" names no released Worker: "+wrangler);
      if(seen.has(wrangler+" "+name))deny("secret "+name+" of "+wrangler+" is declared twice");
      seen.add(wrangler+" "+name);
      out.set(wrangler,[...(out.get(wrangler)??[]),name].sort());
    }
  }
  return out;
}

/** Every declared Worker in activation order: release.json's own order (dependencies first), the public site last. */
export function releaseWorkers(releaseDoc,readConfig){
  const entries=releaseDoc?.workers;
  if(!Array.isArray(entries)||!entries.length)deny("release.json declares no workers");
  const roots=entries.filter(e=>e.build);
  if(roots.length!==1)deny("release.json must declare exactly one site Worker with a build URL");
  for(const b of releaseDoc.buckets||[])prefixed("bucket",b?.name);
  const root=roots[0];
  if(new URL(root.build).origin!==CONTROLLER.origin)deny("the site build URL "+root.build+" is not on "+CONTROLLER.origin);
  const names=new Set(),paths=new Set(),roles=new Set();
  const released=[...entries.filter(e=>e!==root),root].map(e=>{
    if(typeof e.wrangler!=="string"||paths.has(e.wrangler))deny("release.json worker config missing or repeated");
    paths.add(e.wrangler);
    if(!CONFIG_PATH.test(e.wrangler))deny("worker config path "+e.wrangler);
    const {name,workersDev,databases,buckets,services,routes,crons,durable,store_secrets,workflows,routeEntries}=workerFacts(readConfig(e.wrangler),e.wrangler);
    if(!/^[a-z0-9][a-z0-9-]*$/.test(name||"")||names.has(name))deny("Worker name missing or repeated in "+e.wrangler);
    names.add(name);
    if(!name.startsWith(PROJECT+"-"))deny("Worker "+name+" does not carry the prefix "+PROJECT+"-");
    if(databases.some(d=>!d.name))deny("unnamed D1 binding in "+e.wrangler);
    for(const d of databases){
      prefixed("D1",d.name);
      if(!UUID.test(d.id||""))deny("D1 "+d.name+" without a database_id in "+e.wrangler);
    }
    for(const b of buckets)prefixed("bucket",b);
    const site=e===root,behind=e.behind??null,workers_dev=e.workers_dev===true;
    // Identity is read from the site's build tree (behind) or from the Worker's own workers.dev origin; one of the two must exist.
    if(behind&&(behind.worker!==root.wrangler||!behind.role))deny(name+" is behind something other than the site's build tree");
    if(behind){
      if(roles.has(behind.role))deny("build-response role "+behind.role+" is declared twice");
      roles.add(behind.role);
    }
    if(!site&&!behind&&!workers_dev)deny(name+" has no way to be identified");
    if(!site&&!behind&&releaseDoc.workers_dev!==SUBDOMAIN)deny("release.json names another workers.dev subdomain than "+SUBDOMAIN);
    if(workersDev!==workers_dev)deny("workers_dev in "+e.wrangler+" is not release.json's "+workers_dev);
    const origin=site?new URL(e.build).origin:behind?null:"https://"+name+"."+releaseDoc.workers_dev+".workers.dev";
    return {name,config:e.wrangler,workers_dev,behind,site,origin,databases,services,routes,crons,durable,store_secrets,workflows,routeEntries,first_deployment_possible:!site};
  });
  for(const w of released)for(const service of w.services)
    if(!names.has(service))deny(w.name+" binds the service "+service+", which is not released");
  const secrets=declaredSecrets(releaseDoc,paths);
  for(const w of released)w.secrets=secrets.get(w.config)??[];
  return released;
}

// The migrations directory as a path from the source root, and whether it lies inside the config's own directory.
function migrationsPath(binding){
  const own=posix.dirname(binding.config),path=posix.join(own,binding.migrations_dir);
  if(path===".."||path.startsWith("../")||posix.isAbsolute(binding.migrations_dir))deny("migrations_dir "+binding.migrations_dir+" of "+binding.config+" is outside the source");
  return {path,held:own==="."?!path.startsWith("workers/"):path.startsWith(own+"/")};
}

/** One entry per database a config binds: its id, and the config that owns its migrations. Names equal release.json `databases`. */
export function releaseDatabases(releaseDoc,workers){
  const declared=(releaseDoc.databases||[]).map(d=>d.name);
  const bindings=[...workers].sort((a,b)=>b.site-a.site).flatMap(w=>w.databases.map(d=>({...d,config:w.config})));
  const undeclared=bindings.filter(b=>!declared.includes(b.name));
  if(undeclared.length)deny("D1 bound but not declared in release.json: "+undeclared[0].name);
  for(const a of bindings)for(const b of bindings){
    if(a.name===b.name&&a.id!==b.id)deny("D1 "+a.name+" is bound with two ids");
    if(a.id===b.id&&a.name!==b.name)deny("D1 id "+a.id+" is bound under two names");
  }
  return declared.map(name=>{
    const bound=bindings.filter(b=>b.name===name);
    const owner=bound.find(b=>b.migrations_named&&migrationsPath(b).held)??bound.find(b=>migrationsPath(b).held)??bound[0];
    if(!owner)deny("D1 declared in release.json but bound by no Worker: "+name);
    return {name,id:owner.id,config:owner.config};
  });
}

/** Names from any other source (an inventory, a rollback map) must all be declared, and none may be left out. */
export function assertDeclared(workers,names){
  const declared=workers.map(w=>w.name);
  const unknown=names.filter(n=>!declared.includes(n));
  if(unknown.length)deny("Worker not declared in release.json: "+unknown.join(", "));
  const missing=declared.filter(n=>!names.includes(n));
  if(missing.length)deny("declared Worker missing: "+missing.join(", "));
}

/** The compiled entry of every declared Worker; `bundles/` holds exactly the declared Workers. */
export function releaseBundles(capsuleDir,workers){
  const root=join(capsuleDir,"bundles");
  assertDeclared(workers,readdirSync(root));
  return Object.fromEntries(workers.map(w=>{
    const entry=readdirSync(join(root,w.name)).filter(f=>/\.m?js$/.test(f));
    if(entry.length!==1)deny("bundle entry "+w.name);
    return [w.name,inside(capsuleDir,join("bundles",w.name,entry[0]))];
  }));
}

/** Release facts of an extracted capsule (or a source checkout). */
export function capsuleRelease(dir){
  const release=JSON.parse(readFileSync(inside(dir,"release.json"),"utf8"));
  const workers=releaseWorkers(release,path=>readFileSync(inside(dir,path),"utf8"));
  const databases=releaseDatabases(release,workers);
  const backup=existsSync(join(dir,"backup.config.json"))?JSON.parse(readFileSync(inside(dir,"backup.config.json"),"utf8")):null;
  return {release,workers,databases,resources:{...resourcesOf(release,backup,databases,workers),recovery:backupPlan(backup,workers)}};
}

// The upload and the read-only inventory use one wire format. These labels
// identify a rollback version only. They cannot attest, admit or deploy it.
export function releaseLabels(sha,handoff){
  if(!/^[a-f0-9]{40}$/.test(sha)||!/^[1-9][0-9]*\/[1-9][0-9]*$/.test(handoff))deny("invalid release identity");
  return {tag:sha.slice(0,12),upload:"release "+sha+" handoff "+handoff,activation:"release "+sha};
}

// Bind a rollback to the immutable version it restores. Failure details
// stay in the release evidence, never in a Worker deployment annotation.
export const rollbackLabel=(failed,version)=>"rollback from "+failed+" to version "+version;

const WORKER_ABSENT=/"code":\s*10007\b/;
/** The version a rollback returns to. Only Cloudflare's "Worker does not exist" makes a first deployment; anything else fails. */
export async function priorDeployment(worker,getDeployments){
  let result;
  try{ result=await getDeployments(worker.name); }
  catch(e){
    if(!WORKER_ABSENT.test(String(e.message)))throw e;
    if(!worker.first_deployment_possible)deny("the site Worker "+worker.name+" does not exist");
    return {first_deployment:true};
  }
  const versions=result?.deployments?.[0]?.versions;
  if(versions?.length!==1||versions[0].percentage!==100)deny("split or missing deployment "+worker.name);
  return {first_deployment:false,version:versions[0].version_id};
}
