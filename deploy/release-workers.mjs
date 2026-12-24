// The one derivation of what a release deploys: the platform's release.json `workers[]` and the wrangler config each entry names.
// No Worker or database list is written by hand in this repository or in a release runner. Read-only: no network, no writes.
import {readFileSync,readdirSync,realpathSync} from "node:fs";
import {join} from "node:path";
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
// The few facts read from a wrangler.toml: name, [[d1_databases]], whether it declares routes, and its crons. This repository has
// no TOML parser dependency, so every form this reader would miss is refused, never ignored.
function readToml(text,where){
  const refuse=what=>deny("unsupported TOML form in "+where+": "+what);
  if(/"""|\'\'\'/.test(text))refuse("multi-line string");
  const lines=text.split(/\r?\n/);
  // Anything a real TOML parser and this reader could split into lines differently.
  if(lines.some(line=>/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/.test(line)))refuse("control character");
  const code=lines.map(line=>/^((?:[^"'#]|"(?:\\.|[^"\\])*"|'[^']*')*)/.exec(line)[1].trimEnd());
  const plain=code.join("\n");
  // Allow-list: outside an open array or table, a line is blank, an exact unquoted header or an unquoted bare key.
  let depth=0;
  for(const line of code){
    const bare=line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g,'""');
    if(depth===0&&bare.trim()){
      const header=/^[ \t]*(\[\[?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\]\]?)$/.exec(line)?.[1];
      if(header){
        if(header.startsWith("[[")!==header.endsWith("]]"))refuse(header);
        if(/^\[\[?env[.\]]/.test(header))refuse("environment "+header);
        continue;
      }
      if(!/^[ \t]*[A-Za-z0-9_-]+[ \t]*=/.test(line)||/^[ \t]*(?:env|d1_databases|triggers)[ \t]*=/.test(line))refuse(line.trim());
    }
    depth+=(bare.match(/[[{]/g)?.length??0)-(bare.match(/[\]}]/g)?.length??0);
    if(depth<0)refuse("unbalanced brackets");
  }
  if(depth)refuse("unbalanced brackets");
  const value=(block,key)=>{
    const line=new RegExp("^[ \\t]*"+key+"[ \\t]*=(.*)$","m").exec(block);
    if(!line)return undefined;
    return /^[ \t]*"([^"\\]*)"$/.exec(line[1])?.[1]??refuse(key);
  };
  const tables=header=>plain.split(header).slice(1).map(rest=>rest.split(/^[ \t]*\[\[?[A-Za-z]/m)[0]);
  const top=plain.split(/^[ \t]*\[\[?[A-Za-z]/m)[0];
  const databases=tables(/^[ \t]*\[\[d1_databases\]\]$/m).map(block=>({name:value(block,"database_name"),migrations_dir:value(block,"migrations_dir")??"migrations"}));
  const routes=/^[ \t]*(?:routes?[ \t]*=|\[\[?routes?[\].])/m.test(plain);
  let crons=null;
  if(/\bcrons\b/.test(plain)){
    const list=/^[ \t]*crons[ \t]*=[ \t]*\[([^\]]*)\]/m.exec(tables(/^[ \t]*\[triggers\]$/m)[0]??"");
    if(!list||plain.match(/\bcrons[ \t]*=/g).length!==1||!/^\s*(?:"[^"\\]*"\s*(?:,\s*|$))*$/.test(list[1]))refuse("crons");
    crons=[...list[1].matchAll(/"([^"]*)"/g)].map(m=>m[1]);
  }
  const durable=/\bdurable_objects\b|\bnew_(?:sqlite_)?classes\b/.test(plain);
  const buckets=tables(/^[ \t]*\[\[r2_buckets\]\]$/m).map(block=>value(block,"bucket_name"));
  return {name:value(top,"name"),databases,buckets,routes,crons,durable};
}

function prefixed(kind,name){
  if(typeof name!=="string"||!name.startsWith(PROJECT+"-"))deny(kind+" "+name+" does not carry the prefix "+PROJECT+"-");
}

/** Every declared Worker in activation order: release.json's own order (dependencies first), the public site last. */
export function releaseWorkers(releaseDoc,readConfig){
  const entries=releaseDoc?.workers;
  if(!Array.isArray(entries)||!entries.length)deny("release.json declares no workers");
  const roots=entries.filter(e=>e.build);
  if(roots.length!==1)deny("release.json must declare exactly one site Worker with a build URL");
  for(const b of releaseDoc.buckets||[])prefixed("bucket",b?.name);
  const root=roots[0],names=new Set(),paths=new Set(),roles=new Set();
  return [...entries.filter(e=>e!==root),root].map(e=>{
    if(typeof e.wrangler!=="string"||paths.has(e.wrangler))deny("release.json worker config missing or repeated");
    paths.add(e.wrangler);
    if(!CONFIG_PATH.test(e.wrangler))deny("worker config path "+e.wrangler);
    const {name,databases,buckets,routes,crons,durable}=readToml(readConfig(e.wrangler),e.wrangler);
    if(!/^[a-z0-9][a-z0-9-]*$/.test(name||"")||names.has(name))deny("Worker name missing or repeated in "+e.wrangler);
    names.add(name);
    if(!name.startsWith(PROJECT+"-"))deny("Worker "+name+" does not carry the prefix "+PROJECT+"-");
    if(databases.some(d=>!d.name))deny("unnamed D1 binding in "+e.wrangler);
    for(const d of databases)prefixed("D1",d.name);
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
    const origin=site?new URL(e.build).origin:behind?null:"https://"+name+"."+releaseDoc.workers_dev+".workers.dev";
    return {name,config:e.wrangler,workers_dev,behind,site,origin,databases,routes,crons,durable,first_deployment_possible:!site};
  });
}

/** One entry per database a config binds, with the config that owns its migrations. Equal to release.json `databases`. */
export function releaseDatabases(releaseDoc,workers){
  const declared=(releaseDoc.databases||[]).map(d=>d.name);
  const bindings=[...workers].sort((a,b)=>b.site-a.site).flatMap(w=>w.databases.map(d=>({...d,config:w.config})));
  const undeclared=bindings.filter(b=>!declared.includes(b.name));
  if(undeclared.length)deny("D1 bound but not declared in release.json: "+undeclared[0].name);
  return declared.map(name=>{
    const bound=bindings.filter(b=>b.name===name);
    const owner=bound.find(b=>!b.migrations_dir.startsWith(".."))??bound[0];
    if(!owner)deny("D1 declared in release.json but bound by no Worker: "+name);
    return {name,config:owner.config};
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
  return {release,workers,databases:releaseDatabases(release,workers)};
}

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
