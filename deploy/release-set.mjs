// The public projection of the private release contract's Worker set: names, build-tree roles, own origins, D1 ids and the
// NAMES of the required secrets and of the Secrets Store entries, with the Worker that may bind each (never a value).
// Written only here (--write); without it, the release contract given by --release must derive exactly the committed file.
//   node deploy/release-set.mjs --release <source or capsule dir> [--write [--sha <40hex>]] [--file <projection>]
import {readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {PLACEHOLDER_D1} from "./provision.mjs";
import {capsuleRelease,CONTROLLER,PROJECT,SECRET_NAME,SUBDOMAIN,UUID} from "./release-workers.mjs";

export const SCHEMA="opentamin.release-set.v1";
export const FILE=fileURLToPath(new URL("./opentamin.release-set.json",import.meta.url));
export const projection=(workers,source_sha,databases)=>({schema:SCHEMA,source_sha,workers:workers.map(w=>({name:w.name,role:w.behind?.role??null,origin:w.origin})),
  databases:databases.map(d=>({name:d.name,id:d.id})),
  secrets:workers.flatMap(w=>w.secrets.map(name=>({worker:w.name,name}))),
  store_secrets:workers.flatMap(w=>w.store_secrets.map(s=>({worker:w.name,...s})))});
export const render=doc=>JSON.stringify(doc,null,2)+"\n";

/** The committed projection as Worker entries, refused unless every row is one this controller could have derived. */
export function projectedWorkers(doc,siteOrigin){
  const rows=doc?.workers;
  const unique=values=>new Set(values).size===values.length;
  const row=w=>typeof w?.name==="string"&&w.name.startsWith(PROJECT+"-")&&/^[a-z0-9-]+$/.test(w.name)&&(w.role===null)!==(w.origin===null)&&
    (w.role===null?w.origin===siteOrigin||w.origin==="https://"+w.name+"."+SUBDOMAIN+".workers.dev":typeof w.role==="string"&&w.role.length>0);
  const db=doc?.databases;
  if(!Array.isArray(db)||!db.every(d=>typeof d?.name==="string"&&d.name.startsWith(PROJECT+"-")&&UUID.test(d.id||"")&&d.id!==PLACEHOLDER_D1)||
     !unique(db.map(d=>d.name))||!unique(db.map(d=>d.id)))deny();
  if(doc?.schema!==SCHEMA||!/^[a-f0-9]{40}$/.test(doc.source_sha||"")||!Array.isArray(rows)||!rows.every(row)||
     !unique(rows.map(w=>w.name))||!unique(rows.map(w=>w.role).filter(r=>r!==null))||!unique(rows.map(w=>w.origin).filter(o=>o!==null))||
     rows.filter(w=>w.origin===siteOrigin).length!==1||!rows.some(w=>w.origin===CONTROLLER.monitorOrigin))deny();
  const secret=s=>s&&Object.keys(s).sort().join()==="name,worker"&&SECRET_NAME.test(s.name)&&rows.some(w=>w.name===s.worker);
  if(!Array.isArray(doc.secrets)||!doc.secrets.every(secret)||!unique(doc.secrets.map(s=>s.worker+"/"+s.name)))deny();
  const stored=s=>s&&Object.keys(s).sort().join()==="binding,secret_name,store_id,worker"&&SECRET_NAME.test(s.binding)&&/^[0-9a-f]{32}$/.test(s.store_id)&&
    typeof s.secret_name==="string"&&s.secret_name.startsWith(PROJECT+"-")&&rows.some(w=>w.name===s.worker);
  if(!Array.isArray(doc.store_secrets)||!doc.store_secrets.every(stored)||!unique(doc.store_secrets.map(s=>s.worker+"/"+s.binding)))deny();
  return rows.map(w=>({name:w.name,origin:w.origin,site:w.origin===siteOrigin,behind:w.role===null?null:{role:w.role}}));
}
/** For a runner: the capsule's Workers and databases (with their ids) are exactly the reviewed ones. */
export function assertProjected(doc,{workers,databases}){
  if(render(projection(workers,doc?.source_sha,databases))!==render(doc))throw Error("T=0 DENIED: this source differs from the reviewed projection (Workers, a D1 id, a declared secret or a store binding)");
}
function deny(){throw Error("T=0 DENIED: release set projection is not valid");}

if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  const arg=k=>{const i=process.argv.indexOf("--"+k);return i<0?undefined:process.argv[i+1];};
  const dir=arg("release"),file=arg("file")??FILE;
  if(!dir)throw Error("missing --release");
  const {workers,databases}=capsuleRelease(dir);
  let committed=null;
  try{committed=readFileSync(file,"utf8");}catch{}
  if(process.argv.includes("--write")){
    const sha=arg("sha")??JSON.parse(readFileSync(join(dir,"release-build.json"),"utf8")).source_sha;
    if(!/^[a-f0-9]{40}$/.test(sha||""))throw Error("missing source sha");
    const doc=projection(workers,sha,databases);
    try{ projectedWorkers(doc,CONTROLLER.origin); }catch(e){ console.error(e.message); process.exit(1); } // never write what the loader refuses
    writeFileSync(file,render(doc));
    console.log("release set written",sha,workers.length);
  }else{
    let sha=null;
    try{sha=JSON.parse(committed).source_sha;}catch{}
    if(committed===null||committed!==render(projection(workers,sha,databases))){
      console.error("T=0 DENIED: release set projection differs from this source's release.json. Regenerate it with --write and have it reviewed:\n"+render(projection(workers,sha,databases)));
      process.exit(1);
    }
    console.log("release set matches",workers.length);
  }
}
