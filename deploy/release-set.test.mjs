import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {spawn,spawnSync} from "node:child_process";
import {createServer} from "node:http";
import {fileURLToPath} from "node:url";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {inspectEstate} from "./live-preflight.mjs";
import {CONFIG,releaseIdentity} from "./opentamin.mjs";
import {projection,projectedWorkers,assertProjected} from "./release-set.mjs";
import {releaseWorkers,releaseDatabases} from "./release-workers.mjs";
import {RELEASE,CONFIGS,NOW,readFixture,readNow} from "./release-fixture.mjs";

const env={GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main"},sha="a".repeat(40),KISH=CONFIG.protectedSurfaces.find(s=>s.id==="kish").anonymous;
const signer="https://opentamin-backup-signer.tcommerce.workers.dev/api/build";
const services={messages:{commit:sha},delivery:{commit:sha},"kish-review":{commit:sha}};
const audit=(tree,absent)=>inspectEstate({env,fetcher:async url=>{
 if(url===absent)return new Response("",{status:404});
 const path=new URL(url).pathname,entry=CONFIG.customer_acceptance.anonymous_entry,html={"content-type":"text/html"};
 if(path===KISH.path)return new Response('<input name="password">',{status:KISH.status,headers:html});
 if(path==="/kish/assets/client.js")return new Response("",{status:403});
 if(path===entry.path)return new Response("<form "+entry.required_marker+"></form>",{status:entry.status,headers:html});
 return Response.json({commit:sha,services:tree,ok:true});
}});
test("public audit is red when the site's build response loses its services",async()=>{
 assert.equal((await audit(services)).checks.identity.unified,true);
 for(const tree of [{},{messages:{commit:sha},"kish-review":{commit:sha}}]){
  const report=await audit(tree);
  assert.equal(report.publicOk,false);
  assert.ok(report.publicReasons.includes("public Worker revisions are inconsistent or unavailable"));
 }
});
test("public audit is red when the signer does not answer at its origin",async()=>{
 const reason="public Worker revisions are inconsistent or unavailable";
 const green=await audit(services);
 assert.equal(green.publicOk,true,JSON.stringify(green.publicReasons));
 const report=await audit(services,signer);
 assert.equal(report.publicOk,false);
 assert.deepEqual(report.publicReasons,[reason]);
 assert.equal(report.checks.identity.commits["opentamin-backup-signer"],null);
});

// The audit as CI runs it: its own process and exit code, its requests answered by a local stub server.
async function auditCli({tree=services,silent=false}={}){
 const dir=mkdtempSync(join(tmpdir(),"audit-"));
 const entry=CONFIG.customer_acceptance.anonymous_entry;
 const server=createServer((req,res)=>{
  const host=req.headers["x-stub-host"],path=req.url;
  const send=(status,type,body)=>{res.writeHead(status,{"content-type":type});res.end(body);};
  if(path==="/api/build")return silent&&host.startsWith("opentamin-backup-signer.")?send(404,"text/plain",""):send(200,"application/json",JSON.stringify({commit:sha,services:tree}));
  if(path==="/api/health")return send(200,"application/json",'{"ok":true}');
  if(path===KISH.path)return send(KISH.status,"text/html",'<input name="password">');
  if(path===entry.path)return send(entry.status,"text/html","<form "+entry.required_marker+"></form>");
  return send(403,"text/plain","");
 });
 try{
  await new Promise(done=>server.listen(0,"127.0.0.1",done));
  const preload=join(dir,"stub.mjs");
  writeFileSync(preload,'const real=globalThis.fetch;globalThis.fetch=(url,o={})=>{const u=new URL(url);return real("http://127.0.0.1:'+server.address().port+'"+u.pathname+u.search,{...o,headers:{"x-stub-host":u.hostname}});};');
  const child=spawn(process.execPath,["--import",preload,fileURLToPath(new URL("./live-preflight.mjs",import.meta.url)),"--once"],{cwd:dir,env:{...process.env,...env},timeout:30000});
  let out="";child.stdout.on("data",d=>out+=d);
  const code=await new Promise(done=>child.on("close",done));
  return {code,report:JSON.parse(out)};
 }finally{server.close();rmSync(dir,{recursive:true,force:true});}
}
test("the audit exits 0 when every projected Worker answers, 1 for a missing service or a silent signer",async()=>{
 const green=await auditCli();
 assert.equal(green.code,0,JSON.stringify(green.report.publicReasons));
 for(const broken of [{tree:{messages:{commit:sha},"kish-review":{commit:sha}}},{silent:true}]){
  const red=await auditCli(broken);
  assert.equal(red.code,1);
  assert.ok(red.report.publicReasons.includes("public Worker revisions are inconsistent or unavailable"));
 }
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
 const own=n=>"https://"+n+".tcommerce.workers.dev",row=(name,role,origin)=>({name,role,origin});
 assert.deepEqual(good.workers,[
  row("opentamin-backup-signer",null,own("opentamin-backup-signer")),
  row("opentamin-mail-sender","delivery",null),
  row("opentamin-comms-engine","messages",null),
  row("opentamin-monitor",null,own("opentamin-monitor")),
  row("opentamin-kish-review","kish-review",null),
  row("opentamin-web",null,"https://opentamin.com")
 ]);
 for(const edit of [d=>d.workers.shift(),d=>d.workers[1].role="other",d=>d.workers[0].origin=null,d=>d.workers.push({name:"opentamin-x",role:"x",origin:null}),d=>d.extra=1]){
  const doc=structuredClone(good);edit(doc);writeFileSync(file,JSON.stringify(doc));
  const out=run();
  assert.notEqual(out.status,0);
  assert.match(out.stderr,/release set projection differs/);
 }
}));
test("the committed projection is seven Workers, and the handoff checks it against the exact source",()=>{
 const doc=JSON.parse(readFileSync(new URL("./opentamin.release-set.json",import.meta.url),"utf8"));
 assert.equal(doc.schema,"opentamin.release-set.v1");
 assert.equal(doc.workers.length,7);
 const yaml=readFileSync(new URL("../.github/workflows/release-handoff.yml",import.meta.url),"utf8");
 assert.match(yaml,/node "\$RUNNER_TEMP\/controller\/deploy\/release-set\.mjs" --release "\$GITHUB_WORKSPACE"\n/);
 assert.doesNotMatch(yaml,/release-set\.mjs.*--write/);
 assert.match(yaml,/ref="\$\{\{ job\.workflow_sha \}\}"/);
 assert.match(yaml,/node "\$RUNNER_TEMP\/controller\/deploy\/handoff-pin\.mjs" \.github\/workflows\/release-handoff\.yml "\$ref"/);
 assert.doesNotMatch(yaml,/sed -nE/);
});
test("the controller keeps no hand-written wrangler or Worker list",()=>{
 for(const key of ["wranglers","workers"])assert.equal(Object.hasOwn(CONFIG,key),false,key);
});
const committed=()=>JSON.parse(readFileSync(new URL("./opentamin.release-set.json",import.meta.url),"utf8"));
test("the committed rows are the derivation of the platform-shaped release fixture",()=>{
 const doc=committed();
 assert.deepEqual(doc,projection(releaseWorkers(NOW,readNow),doc.source_sha,releaseDatabases(NOW,releaseWorkers(NOW,readNow))));
});
test("each edit of the projection is refused by the loader or the audit",async()=>{
 const load=doc=>projectedWorkers(doc,CONFIG.origin);
 assert.equal(load(committed()).length,7);
 const row=(d,name)=>d.workers.find(w=>w.name==="opentamin-"+name);
 const edits={
  "role of another":d=>row(d,"mail-sender").role="messages",
  "name of another":d=>row(d,"mail-sender").name="opentamin-web",
  "foreign name":d=>row(d,"mail-sender").name="irof-mail-sender",
  "origin of another Worker":d=>row(d,"backup-signer").origin=CONFIG.monitorOrigin,
  "origin on another host":d=>row(d,"backup-signer").origin="https://opentamin-backup-signer.evil.workers.dev",
  "origin elsewhere":d=>row(d,"backup-signer").origin="https://example.com",
  "origin with a path":d=>row(d,"backup-signer").origin+="/x",
  "another schema":d=>d.schema="opentamin.release-set.v2",
  "name outside the charset":d=>row(d,"mail-sender").name="opentamin-mail.sender",
  "empty role":d=>row(d,"mail-sender").role="",
  "role and origin":d=>row(d,"backup-signer").role="signer",
  "no databases":d=>delete d.databases,
  "database id twice":d=>d.databases[1].id=d.databases[0].id,
  "database name twice":d=>d.databases[1].name=d.databases[0].name,
  "database id not a uuid":d=>d.databases[0].id="x",
  "foreign database":d=>d.databases[0].name="irof-web",
  "no source_sha":d=>delete d.source_sha,
  "short source_sha":d=>d.source_sha="da14656",
  "site row removed":d=>d.workers=d.workers.filter(w=>w.name!=="opentamin-web"),
  "monitor row removed":d=>d.workers=d.workers.filter(w=>w.name!=="opentamin-monitor")
 };
 for(const [what,edit] of Object.entries(edits)){const doc=committed();edit(doc);assert.throws(()=>load(doc),/projection is not valid/,what);}
 // A removed Worker behind the site still shows in the site's build response, which the audit then refuses.
 const doc=committed();doc.workers=doc.workers.filter(w=>w.name!=="opentamin-mail-sender");
 const ok={status:200,json:{commit:sha,services}},own=Object.fromEntries(load(doc).filter(w=>!w.site&&!w.behind).map(w=>[w.name,{status:200,json:{commit:sha}}]));
 assert.equal(releaseIdentity(ok,own,load(committed()).filter(w=>!w.name.startsWith("opentamin-backup"))).unified,true);
 assert.equal(releaseIdentity(ok,own,load(doc)).unified,false);
});
test("--write refuses, and leaves untouched, a file the loader would refuse",()=>{
 const dir=mkdtempSync(join(tmpdir(),"write-"));
 try{
  for(const [path,text] of Object.entries({...CONFIGS,"release.json":JSON.stringify({...RELEASE,databases:[{name:"opentamin-web"}],owner:undefined,workers:RELEASE.workers.filter(w=>!w.wrangler.includes("/monitor/"))}),"workers/monitor/wrangler.toml":"","wrangler.toml":CONFIGS["wrangler.toml"].replace(/\n\[\[services\]\]\nbinding = "S"\nservice = "opentamin-monitor"\n/,"")})){mkdirSync(dirname(join(dir,path)),{recursive:true});writeFileSync(join(dir,path),text);}
  const file=join(dir,"set.json");writeFileSync(file,"before");
  const r=spawnSync(process.execPath,[fileURLToPath(new URL("./release-set.mjs",import.meta.url)),"--release",dir,"--write","--sha",sha,"--file",file],{encoding:"utf8",timeout:30000});
  assert.equal(r.status,1,r.stdout);assert.match(r.stderr,/projection is not valid/);
  assert.equal(readFileSync(file,"utf8"),"before");
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("a site build URL on another origin than the controller's is refused",()=>{
 for(const build of ["https://evil.example/api/build","https://www.opentamin.com/api/build","http://opentamin.com/api/build"])
  assert.throws(()=>releaseWorkers({...RELEASE,workers:RELEASE.workers.map(w=>w.build?{...w,build}:w)},readFixture),/site build URL .* is not on https:\/\/opentamin\.com/,build);
});
test("the controller tests run when the handoff workflow changes",()=>{
 assert.match(readFileSync(new URL("../.github/workflows/opentamin-controller-test.yml",import.meta.url),"utf8"),/\n      - \.github\/workflows\/release-handoff\.yml\n/);
});
test("a runner refuses a source whose databases or Workers differ from the reviewed projection",()=>{
 const workers=releaseWorkers(NOW,readNow),databases=releaseDatabases(NOW,workers);
 assertProjected(committed(),{workers,databases});
 const moved=databases.map((d,i)=>i?d:{...d,id:"0".repeat(8)+d.id.slice(8)});
 assert.throws(()=>assertProjected(committed(),{workers,databases:moved}),/differs from the reviewed projection/);
 assert.throws(()=>assertProjected(committed(),{workers:workers.slice(1),databases}),/differs from the reviewed projection/);
});

test("the projection carries the declared secret names, and a drift or a bad row is refused",()=>{
 const workers=releaseWorkers(RELEASE,readFixture),databases=releaseDatabases(RELEASE,workers),doc=projection(workers,sha,databases);
 assert.deepEqual(doc.secrets?.filter(s=>s.worker==="opentamin-monitor"),[{worker:"opentamin-monitor",name:"MONITOR_NOTIFY_TO"}]);
 assert.equal(doc.secrets.length,7);
 assertProjected(doc,{workers,databases});
 assert.throws(()=>assertProjected({...doc,secrets:doc.secrets.slice(1)},{workers,databases}),/differs from the reviewed projection/);
 for(const secrets of [undefined,[...doc.secrets,doc.secrets[0]],[{worker:"opentamin-ghost",name:"A"}],[{worker:"opentamin-web",name:"lower"}],[{worker:"opentamin-web",name:"A",value:"x"}]])
  assert.throws(()=>projectedWorkers({...doc,secrets},CONFIG.origin),/projection is not valid/,JSON.stringify(secrets));
});
test("a store binding that moves to another Worker or another store is refused until the projection is reviewed",()=>{
 const run=read=>{const workers=releaseWorkers(NOW,read);return {workers,databases:releaseDatabases(NOW,workers)};};
 assertProjected(committed(),run(readNow));
 const block=/\n\[\[secrets_store_secrets\]\][\s\S]*?secret_name = "[^"]+"\n/.exec(readNow("workers/backup/wrangler.toml"))[0];
 assert.throws(()=>assertProjected(committed(),run(p=>p==="wrangler.toml"?readNow(p)+block:readNow(p))),/a store binding/);
 assert.throws(()=>assertProjected(committed(),run(p=>readNow(p).replace("578e043a","00000000"))),/a store binding/);
 const doc=committed(),row=doc.store_secrets[0];
 for(const store_secrets of [undefined,[row,row],[{...row,worker:"opentamin-ghost"}],[{...row,secret_name:"other-key"}],[{...row,store_id:"x"}],[{...row,value:"x"}]])
  assert.throws(()=>projectedWorkers({...doc,store_secrets},CONFIG.origin),/projection is not valid/,JSON.stringify(store_secrets));
});
