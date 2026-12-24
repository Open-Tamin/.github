import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {inspectEstate} from "./live-preflight.mjs";
import {CONFIG,releaseIdentity} from "./opentamin.mjs";
import {projection,projectedWorkers} from "./release-set.mjs";
import {releaseWorkers} from "./release-workers.mjs";
import {RELEASE,CONFIGS,readFixture} from "./release-fixture.mjs";

const env={GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main"},sha="a".repeat(40);
const signer="https://opentamin-backup-signer.tcommerce.workers.dev/api/build";
const services={messages:{commit:sha},delivery:{commit:sha},"kish-review":{commit:sha}};
const audit=(tree,absent)=>inspectEstate({env,fetcher:async url=>url===absent?new Response("",{status:404}):Response.json({commit:sha,services:tree,ok:true})});

test("public audit is red when the site's build response loses its services",async()=>{
 assert.equal((await audit(services)).checks.identity.unified,true);
 for(const tree of [{},{messages:{commit:sha},"kish-review":{commit:sha}}]){
  const report=await audit(tree);
  assert.equal(report.publicOk,false);
  assert.ok(report.publicReasons.includes("public Worker revisions are inconsistent or unavailable"));
 }
});
test("public audit is red when the signer does not answer at its origin",async()=>{
 const report=await audit(services,signer);
 assert.equal(report.publicOk,false);
 assert.equal(report.checks.identity.commits["opentamin-backup-signer"],null);
});

const CLI=fileURLToPath(new URL("./release-set.mjs",import.meta.url));
function capsule(fn){
 const dir=mkdtempSync(join(tmpdir(),"set-"));
 try{
  for(const [path,text] of [["release.json",JSON.stringify(RELEASE)],...Object.entries(CONFIGS)]){mkdirSync(dirname(join(dir,path)),{recursive:true});writeFileSync(join(dir,path),text);}
  const file=join(dir,"set.json");
  return fn({dir,file,run:(...args)=>spawnSync(process.execPath,[CLI,"--release",dir,"--file",file,...args],{encoding:"utf8"})});
 }finally{rmSync(dir,{recursive:true,force:true});}
}
test("the handoff check fails when the projection differs from the derived set or was edited by hand",()=>capsule(({file,run})=>{
 assert.notEqual(run().status,0,"no projection");
 assert.equal(run("--write","--sha",sha).status,0);
 assert.equal(run().status,0);
 const good=JSON.parse(readFileSync(file,"utf8"));
 assert.equal(good.source_sha,sha);
 assert.equal(good.workers.length,6);
 for(const edit of [d=>d.workers.shift(),d=>d.workers[1].role="other",d=>d.workers[0].origin=null,d=>d.workers.push({name:"opentamin-x",role:"x",origin:null}),d=>d.extra=1]){
  const doc=structuredClone(good);edit(doc);writeFileSync(file,JSON.stringify(doc));
  const out=run();
  assert.notEqual(out.status,0);
  assert.match(out.stderr,/release set projection differs/);
 }
}));
test("the committed projection is six Workers, and the handoff checks it against the exact source",()=>{
 const doc=JSON.parse(readFileSync(new URL("./opentamin.release-set.json",import.meta.url),"utf8"));
 assert.equal(doc.schema,"opentamin.release-set.v1");
 assert.equal(doc.workers.length,6);
 const yaml=readFileSync(new URL("../.github/workflows/release-handoff.yml",import.meta.url),"utf8");
 assert.match(yaml,/node "\$RUNNER_TEMP\/controller\/deploy\/release-set\.mjs" --release "\$GITHUB_WORKSPACE"\n/);
 assert.doesNotMatch(yaml,/release-set\.mjs.*--write/);
});
test("the controller keeps no hand-written wrangler or Worker list",()=>{
 for(const key of ["wranglers","workers"])assert.equal(Object.hasOwn(CONFIG,key),false,key);
});
const committed=()=>JSON.parse(readFileSync(new URL("./opentamin.release-set.json",import.meta.url),"utf8"));
test("the committed rows are the derivation of the platform-shaped release fixture",()=>{
 const doc=committed();
 assert.deepEqual(doc,projection(releaseWorkers(RELEASE,readFixture),doc.source_sha));
});
test("each edit of the projection is refused by the loader or the audit",async()=>{
 const load=doc=>projectedWorkers(doc,CONFIG.origin);
 assert.equal(load(committed()).length,6);
 const row=(d,name)=>d.workers.find(w=>w.name==="opentamin-"+name);
 const edits={
  "role of another":d=>row(d,"mail-sender").role="messages",
  "name of another":d=>row(d,"mail-sender").name="opentamin-web",
  "foreign name":d=>row(d,"mail-sender").name="irof-mail-sender",
  "origin of another Worker":d=>row(d,"backup-signer").origin=CONFIG.monitorOrigin,
  "origin on another host":d=>row(d,"backup-signer").origin="https://opentamin-backup-signer.evil.workers.dev",
  "origin elsewhere":d=>row(d,"backup-signer").origin="https://example.com",
  "origin with a path":d=>row(d,"backup-signer").origin+="/x",
  "role and origin":d=>row(d,"backup-signer").role="signer",
  "no source_sha":d=>delete d.source_sha,
  "short source_sha":d=>d.source_sha="da14656",
  "site row removed":d=>d.workers=d.workers.filter(w=>w.name!=="opentamin-web"),
  "monitor row removed":d=>d.workers=d.workers.filter(w=>w.name!=="opentamin-monitor")
 };
 for(const [what,edit] of Object.entries(edits)){const doc=committed();edit(doc);assert.throws(()=>load(doc),/projection is not valid/,what);}
 // A removed Worker behind the site still shows in the site's build response, which the audit then refuses.
 const doc=committed();doc.workers=doc.workers.filter(w=>w.name!=="opentamin-mail-sender");
 const ok={status:200,json:{commit:sha,services}},own=Object.fromEntries(load(doc).filter(w=>!w.site&&!w.behind).map(w=>[w.name,{status:200,json:{commit:sha}}]));
 assert.equal(releaseIdentity(ok,own,load(committed()).filter(w=>w.name!=="opentamin-backup-signer")).unified,true);
 assert.equal(releaseIdentity(ok,own,load(doc)).unified,false);
});
