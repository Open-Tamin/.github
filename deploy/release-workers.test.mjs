import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync,readdirSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {CONFIG,releaseIdentity,awaitReleaseIdentity,rollbackProblems,inspectLive,smoke} from "./opentamin.mjs";
import {inspectRollback} from "./inventory.mjs";
import {releaseWorkers,releaseDatabases,assertDeclared,releaseBundles,capsuleRelease,priorDeployment} from "./release-workers.mjs";
import {RELEASE,CONFIGS,readFixture} from "./release-fixture.mjs";

const workers=releaseWorkers(RELEASE,readFixture),names=workers.map(w=>w.name),sha="a".repeat(40),old="b".repeat(40);
const SIGNER="opentamin-backup-signer",signerUrl="https://"+SIGNER+".tcommerce.workers.dev/api/build";
const version="12345678-1234-1234-1234-123456789012",account="c".repeat(32);
const tree=c=>({commit:c,services:{messages:{commit:c},delivery:{commit:c},"kish-review":{commit:c}}});

// A capsule built on disk as the handoff builds one: configs, and a bundle directory named by each config's own `name`.
test("every declared Worker is released",()=>{
 const dir=mkdtempSync(join(tmpdir(),"released-"));
 try{
  const put=(path,text)=>{mkdirSync(dirname(join(dir,path)),{recursive:true});writeFileSync(join(dir,path),text);};
  put("release.json",JSON.stringify(RELEASE));
  for(const [path,text] of Object.entries(CONFIGS))put(path,text);
  const onDisk=()=>readdirSync(dir,{recursive:true}).filter(p=>p.endsWith("wrangler.toml")).sort();
  for(const path of onDisk())put("bundles/"+/^name = "([^"]+)"/m.exec(readFileSync(join(dir,path),"utf8"))[1]+"/index.js","");
  const released=capsuleRelease(dir).workers;
  assert.deepEqual(released.map(w=>w.config).sort(),onDisk());
  assert.deepEqual(released.map(w=>w.name).sort(),readdirSync(join(dir,"bundles")).sort());
  assert.equal(Object.keys(releaseBundles(dir,released)).length,onDisk().length);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("order is release.json's with the site last, and stable",()=>{
 const expected=[SIGNER,"opentamin-mail-sender","opentamin-comms-engine","opentamin-monitor","opentamin-kish-review","opentamin-web"];
 assert.deepEqual(names,expected);
 const rootFirst={...RELEASE,workers:[RELEASE.workers.at(-1),...RELEASE.workers.slice(0,-1)]};
 assert.deepEqual(releaseWorkers(rootFirst,readFixture).map(w=>w.name),expected);
 const signer=workers[0];
 assert.deepEqual([signer.config,signer.workers_dev,signer.behind,signer.first_deployment_possible],["workers/backup-signer/wrangler.toml",true,null,true]);
 assert.equal(signer.origin+"/api/build",signerUrl);
 assert.equal(workers.find(w=>w.name==="opentamin-monitor").origin,CONFIG.monitorOrigin);
 assert.equal(workers.at(-1).first_deployment_possible,false);
});
test("databases come from the configs and must equal release.json",()=>{
 assert.deepEqual(releaseDatabases(RELEASE,workers),[{name:"opentamin-web",config:"wrangler.toml"},{name:"opentamin-monitor",config:"workers/monitor/wrangler.toml"}]);
 assert.throws(()=>releaseDatabases({...RELEASE,databases:[{name:"opentamin-web"}]},workers),/not declared/);
 assert.throws(()=>releaseDatabases({...RELEASE,databases:[...RELEASE.databases,{name:"x"}]},workers),/bound by no Worker/);
});
test("an unidentifiable, unnamed or site-less declaration is refused",()=>{
 const change=(i,entry)=>({...RELEASE,workers:RELEASE.workers.map((w,n)=>n===i?entry:w)});
 assert.throws(()=>releaseWorkers(change(0,{wrangler:"workers/backup-signer/wrangler.toml"}),readFixture),/no way to be identified/);
 assert.throws(()=>releaseWorkers(change(5,{wrangler:"wrangler.toml"}),readFixture),/exactly one site/);
 assert.throws(()=>releaseWorkers(RELEASE,p=>p.includes("signer")?"main = \"x\"\n":CONFIGS[p]),/name missing/);
 assert.throws(()=>releaseWorkers({...RELEASE,workers_dev:undefined},readFixture),/subdomain/);
});
test("a name not in release.json is refused, and so is a list that leaves one out",async()=>{
 assert.throws(()=>assertDeclared(workers,[...names,"opentamin-ghost"]),/not declared in release.json: opentamin-ghost/);
 assert.throws(()=>assertDeclared(workers,names.slice(1)),/missing: opentamin-backup-signer/);
 const prior=Object.fromEntries([...names,"opentamin-ghost"].map(n=>[n,old]));
 await assert.rejects(()=>awaitReleaseIdentity(sha,prior,fetch,{workers}),/not declared/);
 await assert.rejects(()=>smoke(sha,fetch,{activatedAt:0}),/Worker set is required/);
});
test("a declared Worker without a bundle is refused; a capsule yields its release facts",()=>{
 const dir=mkdtempSync(join(tmpdir(),"capsule-"));
 try{
  const put=(path,text)=>{mkdirSync(dirname(join(dir,path)),{recursive:true});writeFileSync(join(dir,path),text);};
  put("release.json",JSON.stringify(RELEASE));
  for(const [path,text] of Object.entries(CONFIGS))put(path,text);
  for(const n of names.slice(1))put("bundles/"+n+"/index.js","");
  assert.deepEqual(capsuleRelease(dir).workers.map(w=>w.name),names);
  assert.throws(()=>releaseBundles(dir,workers),/declared Worker missing: opentamin-backup-signer/);
  put("bundles/"+SIGNER+"/README.md","");
  assert.throws(()=>releaseBundles(dir,workers),/bundle entry opentamin-backup-signer/);
  put("bundles/"+SIGNER+"/index.js","");
  assert.equal(releaseBundles(dir,workers)[SIGNER],join(dir,"bundles",SIGNER,"index.js"));
  put("bundles/opentamin-ghost/index.js","");
  assert.throws(()=>releaseBundles(dir,workers),/not declared/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("only a Worker that does not exist is a first deployment",async()=>{
 const absent=async()=>{throw Error('cloudflare /workers/scripts/x/deployments [{"code":10007,"message":"This Worker does not exist"}]');};
 assert.deepEqual(await priorDeployment(workers[0],absent),{first_deployment:true});
 await assert.rejects(()=>priorDeployment(workers.at(-1),absent),/site Worker/);
 await assert.rejects(()=>priorDeployment(workers[0],async()=>{throw Error('[{"code":10000}]');}),/10000/);
 await assert.rejects(()=>priorDeployment(workers[0],async()=>({deployments:[]})),/split or missing/);
 assert.deepEqual(await priorDeployment(workers[0],async()=>({deployments:[{versions:[{version_id:version,percentage:100}]}]})),{first_deployment:false,version});
});
test("the signer is identified at its own origin",async()=>{
 const asked=[];
 const live=await inspectLive(async url=>{asked.push(url);return Response.json(tree(sha));},{workers});
 assert.ok(asked.includes(signerUrl));
 assert.equal(live.identity.commits[SIGNER],sha);
 const stale=releaseIdentity({status:200,json:tree(sha)},{[SIGNER]:{status:200,json:{commit:old}},"opentamin-monitor":{status:200,json:{commit:sha}}},workers);
 assert.equal(stale.unified,false);
});
test("a first deployment has no rollback version and converges from absent to the candidate",async()=>{
 const live={build:{status:200,json:{commit:old}},identity:{site:"opentamin-web",commits:Object.fromEntries(names.map(n=>[n,n===SIGNER?null:old]))}};
 const rows=Object.fromEntries(names.map(n=>[n,n===SIGNER?{first_deployment:true}:{commit:old,version}]));
 assert.deepEqual(rollbackProblems(live,{ok:true,workers:rows},workers),[]);
 delete rows[SIGNER];
 assert.ok(rollbackProblems(live,{ok:true,workers:rows},workers).length,"never silently skipped");

 const prior=Object.fromEntries(names.map(n=>[n,n===SIGNER?null:old]));let ms=0;
 const fetcher=async url=>url===signerUrl&&ms<5000?new Response("not found",{status:404}):Response.json(tree(sha));
 const time={workers,clock:()=>ms,sleep:async n=>{ms+=n;}};
 assert.equal((await awaitReleaseIdentity(sha,prior,fetcher,time)).identity.commits[SIGNER],sha);
 ms=0;await assert.rejects(()=>awaitReleaseIdentity(sha,prior,async url=>url===signerUrl?new Response("",{status:404}):Response.json(tree(sha)),time),/deadline/);
 ms=0;await assert.rejects(()=>awaitReleaseIdentity(sha,{...prior,"opentamin-web":null},fetcher,time),/rollback identities/);
});
test("owner rollback inventory records a first deployment and reconciles the rest",async()=>{
 const get=async path=>{
  if(path.includes("/"+SIGNER+"/"))return {success:false,errors:[{code:10007}]};
  if(path.endsWith("/deployments"))return {success:true,result:{deployments:[{id:"d",versions:[{version_id:version,percentage:100}]}]}};
  return {success:true,result:{id:version,annotations:{"workers/commit_sha":sha},resources:{bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:sha}]}}};
 };
 const rollback=await inspectRollback({account,get},{workers,databases:releaseDatabases(RELEASE,workers)});
 assert.equal(rollback.ok,true);
 assert.deepEqual(rollback.workers[SIGNER],{commit:null,version:null,first_deployment:true});
});
test("two Workers behind the site cannot share a build-response role",()=>{
 const doc={...RELEASE,workers:RELEASE.workers.map(w=>w.behind?{...w,behind:{...w.behind,role:"messages"}}:w)};
 assert.throws(()=>releaseWorkers(doc,readFixture),/role messages is declared twice/);
});
test("config paths, symlinks and foreign names are refused as the handoff refuses them",()=>{
 const rename=(from,to)=>({...RELEASE,workers:RELEASE.workers.map(w=>w.wrangler===from?{...w,wrangler:to}:w)});
 for(const bad of ["../wrangler.toml","/etc/wrangler.toml","workers/../wrangler.toml","workers/A/wrangler.toml","workers/backup-signer/other.toml"])
  assert.throws(()=>releaseWorkers(rename("workers/backup-signer/wrangler.toml",bad),()=>CONFIGS["workers/backup-signer/wrangler.toml"]),/config path/,bad);
 assert.throws(()=>releaseWorkers(RELEASE,p=>CONFIGS[p].replace('"opentamin-backup-signer"','"irof-backup-signer"')),/prefix opentamin-/);
 const dir=mkdtempSync(join(tmpdir(),"links-"));
 try{
  const put=(path,text)=>{mkdirSync(dirname(join(dir,path)),{recursive:true});writeFileSync(join(dir,path),text);};
  put("release.json",JSON.stringify(RELEASE));
  for(const [path,text] of Object.entries(CONFIGS))put(path,text);
  for(const n of names)put("bundles/"+n+"/index.js","");
  put("outside.toml",CONFIGS["wrangler.toml"]);
  rmSync(join(dir,"wrangler.toml"));symlinkSync(join(dir,"outside.toml"),join(dir,"wrangler.toml"));
  assert.throws(()=>capsuleRelease(dir),/symlink/);
  rmSync(join(dir,"bundles",SIGNER,"index.js"));symlinkSync("/etc/hostname",join(dir,"bundles",SIGNER,"index.js"));
  assert.throws(()=>releaseBundles(dir,workers),/symlink/);
  rmSync(join(dir,"bundles",SIGNER),{recursive:true});put("elsewhere/index.js","");
  symlinkSync(join(dir,"elsewhere"),join(dir,"bundles",SIGNER));
  assert.throws(()=>releaseBundles(dir,workers),/symlink/,"a symlinked bundle directory");
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("another workers.dev subdomain than the reviewed monitor origin is refused",()=>{
 for(const workers_dev of ["someoneelse","",undefined])assert.throws(()=>releaseWorkers({...RELEASE,workers_dev},readFixture),/subdomain/);
});
const signerWith=extra=>releaseWorkers(RELEASE,p=>p.includes("backup-signer")?extra+"\n"+CONFIGS[p]:CONFIGS[p]);
const signerAfter=extra=>releaseWorkers(RELEASE,p=>p.includes("backup-signer")?CONFIGS[p]+"\n"+extra+"\n":CONFIGS[p]);
test("a config with environments is refused",()=>{
 for(const text of ["[env.production]\nname = \"x\"","[env]","[[env.production.d1_databases]]","[ env.a ]"])assert.throws(()=>signerAfter(text),/TOML form/,text);
 assert.throws(()=>signerWith('env = { a = {} }'),/TOML form/);
});
test("TOML forms the reader cannot parse are refused, never ignored",()=>{
 for(const text of ['d1_databases = [{ binding = "DB", database_name = "x" }]','"d1_databases" = []','triggers = { crons = ["* * * * *"] }','triggers.crons = ["* * * * *"]','vars = """\nx\n"""'])
  assert.throws(()=>signerWith(text),/TOML form/,text);
 for(const text of ["[[ d1_databases ]]\ndatabase_name = \"x\"",'[["d1_databases"]]\ndatabase_name = "x"',"[[d1_databases]]\ndatabase_name = \"x\"\nmigrations_dir = 'm'","[triggers]\ncrons = ['* * * * *']"])
  assert.throws(()=>signerAfter(text),/TOML form/,text);
});
test("routes and crons are read in the inline-array forms the platform uses",()=>{
 assert.equal(workers[0].routes,false);assert.deepEqual(workers[0].crons,null);
 assert.equal(signerWith('routes = [\n  { pattern = "x.opentamin.com", custom_domain = true },\n]')[0].routes,true);
 for(const text of ["[[routes]]\npattern = \"x\"",'[route]\npattern = "x"'])assert.equal(signerAfter(text)[0].routes,true,text);
 assert.deepEqual(signerAfter('[triggers]\n# hourly\ncrons = [\n  "17 * * * *", # one\n  "*/15 * * * *",\n]')[0].crons,["17 * * * *","*/15 * * * *"]);
 assert.deepEqual(signerAfter("[triggers]\ncrons = []")[0].crons,[]);
});
test("control characters, quoted keys, spaced dotted keys and unrecognised headers are refused",()=>{
 const spoof='# comment\u2028name = "opentamin-spoof"';
 for(const text of [spoof,'x = "a\u2029b"','x = 1 # \u0007','x = 1\rname = "opentamin-spoof"','y = 1\u000c','z = "\u0085"',
  '"route".pattern = "x"',"'route'.pattern = 'x'",'env . production . name = "x"','"env".x = 1','env .x = 1','"name" = "opentamin-spoof"','"routes" = []','a."b c" = 1','vars = 1\n  . x = 2','just words'])
  assert.throws(()=>signerWith(text),/TOML form/,JSON.stringify(text));
 for(const header of ['[ env ]','["env"]','["routes"]','[[ routes ]]','[env . production]','[triggers ]',"['triggers']",'[a]]'])
  assert.throws(()=>signerAfter(header+'\nx = 1'),/TOML form/,header);
 assert.throws(()=>signerAfter("x = [\n"),/TOML form/,"unbalanced");
});
test("tabs, CRLF and continued arrays stay readable",()=>{
 const crlf=releaseWorkers(RELEASE,p=>CONFIGS[p].replaceAll("\n","\r\n"));
 assert.deepEqual(crlf.map(w=>[w.name,w.routes,w.crons]),workers.map(w=>[w.name,w.routes,w.crons]));
 assert.equal(signerWith('x\t=\t[\n  "a.b",\n  { "q" = 1 },\n]')[0].name,SIGNER);
});
test("D1 and bucket names carry the project's prefix",()=>{
 const patch=(path,from,to)=>p=>p===path?CONFIGS[p].replace(from,to):CONFIGS[p];
 assert.throws(()=>releaseWorkers(RELEASE,patch("wrangler.toml",'database_name = "opentamin-web"','database_name = "irof-web"')),/D1 irof-web does not carry the prefix/);
 assert.throws(()=>releaseWorkers(RELEASE,p=>p==="wrangler.toml"?CONFIGS[p]+'\n[[r2_buckets]]\nbinding = "M"\nbucket_name = "shared-media"\n':CONFIGS[p]),/bucket shared-media does not carry the prefix/);
 assert.throws(()=>releaseWorkers({...RELEASE,buckets:[{name:"iof-backups",create:true}]},readFixture),/bucket iof-backups does not carry the prefix/);
});
