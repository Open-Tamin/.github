import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {inspectEstate} from "./live-preflight.mjs";
import {CONFIG} from "./opentamin.mjs";
import {RELEASE,CONFIGS} from "./release-fixture.mjs";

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
