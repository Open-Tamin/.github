import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync,readdirSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {CONFIG,releaseIdentity,awaitReleaseIdentity,rollbackProblems,inspectLive,smoke} from "./opentamin.mjs";
import {inspectRollback} from "./inventory.mjs";
import {releaseWorkers,releaseDatabases,assertDeclared,releaseBundles,capsuleRelease,priorDeployment,readToml} from "./release-workers.mjs";
import {RELEASE,CONFIGS,D1_IDS,readFixture} from "./release-fixture.mjs";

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
 assert.deepEqual(releaseDatabases(RELEASE,workers),[{name:"opentamin-web",id:D1_IDS["opentamin-web"],config:"wrangler.toml"},{name:"opentamin-monitor",id:D1_IDS["opentamin-monitor"],config:"workers/monitor/wrangler.toml"}]);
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
test("forms outside the accepted subset are refused with their line number",()=>{
 for(const text of ['d1_databases = [{ binding = "DB", database_name = "x" }]','"d1_databases" = []','d1_databases = []','r2_buckets = [{ binding = "M", bucket_name = "shared" }]',
  'triggers = { crons = ["* * * * *"] }','triggers.crons = ["* * * * *"]','vars = """\nx\n"""',"vars = \'\'\'\nx\n\'\'\'",'vars = { A = "1" }','list = [\n  "a",\n]','list = [[1]]','x = 1.5','x = 1\nx = 2',
  'x = {\n  name = "opentamin-decoy" }','x = [ { y = 1 } ]','vars = {\nname = "opentamin-decoy"\n}','routes = [\n  { pattern = { a = 1 } },\n]','routes = [\n  { pattern = "a" }\n  { pattern = "b" }\n]','routes = [\n  { pattern = "a" },'])
  assert.throws(()=>signerWith(text),/TOML form in workers\/backup-signer\/wrangler\.toml line \d+/,JSON.stringify(text));
 for(const text of ["[[ d1_databases ]]",'[["d1_databases"]]',"[d1_databases]","[r2_buckets]","[[triggers]]","[triggers.x]","[observability]","[[observability]]","[__proto__]","__proto__ = 1",
  "[[d1_databases]]\ndatabase_name = \"opentamin-web\"\ndatabase_name = \"opentamin-web\"",'[x]\nroutes = [{ pattern = "a" }]'])
  assert.throws(()=>signerAfter(text),/TOML form/,JSON.stringify(text));
});
test("a table header ends the block before it, whatever its name",()=>{
 assert.deepEqual(readToml('[triggers]\n[_x]\ncrons = ["a"]',"x").tables,{triggers:{},_x:{crons:["a"]}});
 assert.throws(()=>signerAfter('[[d1_databases]]\nbinding = "DB"\n[vars]\ndatabase_name = "opentamin-web"'),/unnamed D1/);
});
test("strings, literal strings, integers, booleans, one-line arrays and the routes form are read",()=>{
 const parsed=readToml('a = "q\\"#{" # c\nb = \'{#\'\nc = -1_000\nd = true\ne = ["x", \'y\', 2, false,] # c\n[t.u]\nk = "v"\n[[r]]\n[[r]]\nk = "w"',"x");
 assert.deepEqual(parsed,{top:{a:'q"#{',b:"{#",c:-1000,d:true,e:["x","y",2,false]},tables:{"t.u":{k:"v"}},arrays:{r:[{},{k:"w"}]}});
 assert.deepEqual(readToml('routes = [ # c\n  { pattern = "a", custom_domain = true }, # c\n\n  { pattern = "b" }\n]',"x").top.routes,[{pattern:"a",custom_domain:true},{pattern:"b"}]);
});
test("the six fixture configs parse to exactly this",()=>{
 const got=Object.fromEntries(Object.entries(CONFIGS).map(([path,text])=>[path,readToml(text,path)]));
 const db=(database_name,migrations_dir)=>({binding:"DB",database_name,database_id:D1_IDS[database_name],migrations_dir});
 const flags={compatibility_flags:["nodejs_compat"]};
 const doc=(name,workers_dev,top={},tables={},arrays={})=>({top:{name,main:"src/index.js",compatibility_date:"2026-11-01",workers_dev,preview_urls:false,...top},tables:{...tables,observability:{enabled:true}},arrays});
 const durable=c=>({"durable_objects.bindings":[{name:"X",class_name:c}],migrations:[{tag:"v1",new_sqlite_classes:[c]}]});
 const services=(...n)=>n.map(service=>({binding:"S",service:"opentamin-"+service})),r2=bucket_name=>[{binding:"B",bucket_name}];
 const mail=name=>[{name,remote:true,allowed_sender_addresses:["noreply@opentamin.com"]}],vars={A:"1"};
 const route=pattern=>({routes:[{pattern,zone_name:"opentamin.com"}]}),cron=c=>({crons:[c]}),web=db("opentamin-web","../../migrations");
 assert.deepEqual(got,{
  "workers/backup-signer/wrangler.toml":doc("opentamin-backup-signer",true,flags,{},{...durable("HeadsSigner"),r2_buckets:r2("opentamin-backups")}),
  "workers/mail-sender/wrangler.toml":doc("opentamin-mail-sender",false,flags,{},{send_email:mail("MAIL")}),
  "workers/comms-engine/wrangler.toml":doc("opentamin-comms-engine",false,flags,{vars},{d1_databases:[web],services:services("mail-sender")}),
  "workers/monitor/wrangler.toml":doc("opentamin-monitor",true,flags,{browser:{binding:"BROWSER"},vars,triggers:cron("17 * * * *")},{...durable("MonitorRunner"),d1_databases:[db("opentamin-monitor","migrations"),web],r2_buckets:r2("opentamin-seal-witness"),services:services("comms-engine")}),
  "workers/kish-review/wrangler.toml":doc("opentamin-kish-review",false,route("opentamin.com/kish*"),{},{d1_databases:[web],send_email:mail("KISH_MAIL")}),
  "wrangler.toml":doc("opentamin-web",false,{...flags,...route("opentamin.com")},{assets:{directory:"./site",run_worker_first:["/api/*"]},triggers:cron("*/15 * * * *"),vars,"previews.vars":{MODE:"synthetic"}},{d1_databases:[db("opentamin-web","migrations")],r2_buckets:r2("opentamin-kish-media"),services:services("comms-engine","kish-review","monitor")})
 });
});
// Without routes of its own, the signer takes one; with them, the site's line is replaced.
test("routes and crons are read in the forms the platform uses",()=>{
 assert.equal(workers[0].routes,false);assert.deepEqual(workers[0].crons,null);
 for(const text of ['routes = [\n  { pattern = "x.opentamin.com", custom_domain = true },\n]','routes = [{ pattern = "x" }]','routes = ["x.opentamin.com/*"]'])assert.equal(signerWith(text)[0].routes,true,text);
 assert.deepEqual(signerAfter('[triggers]\ncrons = ["17 * * * *", \'*/15 * * * *\'] # two')[0].crons,["17 * * * *","*/15 * * * *"]);
 assert.deepEqual(signerAfter("[triggers]\ncrons = []")[0].crons,[]);
});
test("a key or table the platform's configs do not use is refused by name",()=>{
 const refused=name=>new RegExp("wrangler_key_not_allowed: "+name.replace(".","\\.")+" in workers/backup-signer/wrangler\\.toml");
 for(const key of ["account_id","tsconfig","pages_build_output_dir","route","vars","workers_dev_x"])assert.throws(()=>signerWith(key+' = "x"'),refused(key),key);
 for(const [text,name] of [["[build]","build"],["[site]","site"],["[alias]","alias"],["[define]","define"],["[unsafe]","unsafe"],["[[unsafe.bindings]]","unsafe.bindings"],["[[routes]]","routes"],["[route]","route"],["[_x]","_x"],["[durable_objects]","durable_objects"]])
  assert.throws(()=>signerAfter(text),refused(name),text);
});
test("control characters, quoted keys, spaced dotted keys and unrecognised headers are refused",()=>{
 const spoof='# comment\u2028name = "opentamin-spoof"';
 for(const text of [spoof,'x = "a\u2029b"','x = 1 # \u0007','x = 1\rname = "opentamin-spoof"','y = 1\u000c','z = "\u0085"',
  '"route".pattern = "x"',"'route'.pattern = 'x'",'env . production . name = "x"','"env".x = 1','env .x = 1','"name" = "opentamin-spoof"','"routes" = []','a."b c" = 1','vars = 1\n  . x = 2','just words'])
  assert.throws(()=>signerWith(text),/TOML form/,JSON.stringify(text));
 for(const header of ['[ env ]','["env"]','["routes"]','[[ routes ]]','[env . production]','[triggers ]',"['triggers']",'[a]]'])
  assert.throws(()=>signerAfter(header+'\nx = 1'),/TOML form/,header);
});
test("tabs and CRLF stay readable",()=>{
 const crlf=releaseWorkers(RELEASE,p=>CONFIGS[p].replaceAll("\n","\r\n"));
 assert.deepEqual(crlf,workers);
 assert.equal(releaseWorkers(RELEASE,p=>p.includes("backup-signer")?CONFIGS[p]+'[vars]\nx\t=\t["a.b"]\t# c\n':CONFIGS[p])[0].name,SIGNER);
});
test("D1 and bucket names carry the project's prefix",()=>{
 const patch=(path,from,to)=>p=>p===path?CONFIGS[p].replace(from,to):CONFIGS[p];
 assert.throws(()=>releaseWorkers(RELEASE,patch("wrangler.toml",'database_name = "opentamin-web"','database_name = "irof-web"')),/D1 irof-web does not carry the prefix/);
 assert.throws(()=>releaseWorkers(RELEASE,p=>p==="wrangler.toml"?CONFIGS[p]+'\n[[r2_buckets]]\nbinding = "M"\nbucket_name = "shared-media"\n':CONFIGS[p]),/bucket shared-media does not carry the prefix/);
 assert.throws(()=>releaseWorkers({...RELEASE,buckets:[{name:"iof-backups",create:true}]},readFixture),/bucket iof-backups does not carry the prefix/);
});
test("unnamed D1, a foreign behind and a repeated config are refused",()=>{
 assert.throws(()=>signerAfter('[[d1_databases]]\nbinding = "DB"'),/unnamed D1 binding/);
 const change=(i,extra)=>({...RELEASE,workers:RELEASE.workers.map((w,n)=>n===i?{...w,...extra}:w)});
 for(const behind of [{worker:"workers/monitor/wrangler.toml",role:"delivery"},{worker:"wrangler.toml"}])
  assert.throws(()=>releaseWorkers(change(1,{behind}),readFixture),/behind something other than the site/);
 assert.throws(()=>releaseWorkers(change(2,{wrangler:RELEASE.workers[1].wrangler}),readFixture),/config missing or repeated/);
});
test("a database's migrations belong to the config whose own directory holds them, the site's first",()=>{
 const w=(config,site,migrations_dir)=>({config,site,databases:[{name:"opentamin-web",id:"i",migrations_dir}]}),doc={databases:[{name:"opentamin-web"}]};
 const owner=(...set)=>releaseDatabases(doc,set)[0].config;
 assert.equal(owner(w("workers/a/wrangler.toml",false,"migrations"),w("wrangler.toml",true,"migrations")),"wrangler.toml");
 // "./../../migrations" does not start with ".." and still leaves the Worker's own directory
 assert.equal(owner(w("workers/a/wrangler.toml",false,"./../../migrations"),w("workers/b/wrangler.toml",false,"sql/../migrations"),w("wrangler.toml",true,"workers/b/migrations")),"workers/b/wrangler.toml");
 assert.equal(owner(w("workers/a/wrangler.toml",false,"x/../../../migrations"),w("workers/b/wrangler.toml",false,"migrations")),"workers/b/wrangler.toml");
 assert.throws(()=>owner(w("wrangler.toml",true,"../migrations")),/outside the source/);
});
test("one D1 name has one id and one id one name; a service binds only a released Worker",()=>{
 const patch=(path,from,to)=>p=>{if(p!==path)return CONFIGS[p];assert.ok(CONFIGS[p].includes(from),from);return CONFIGS[p].replace(from,to);};
 const kish="workers/kish-review/wrangler.toml",web=D1_IDS["opentamin-web"],other="0".repeat(8)+web.slice(8);
 const release=read=>releaseDatabases(RELEASE,releaseWorkers(RELEASE,read));
 assert.throws(()=>release(patch(kish,web,other)),/D1 opentamin-web is bound with two ids/);
 assert.throws(()=>release(patch("workers/monitor/wrangler.toml",D1_IDS["opentamin-monitor"],web)),/D1 id .* is bound under two names/);
 for(const bad of ['database_id = "x"',""])assert.throws(()=>release(patch(kish,'database_id = "'+web+'"',bad)),/D1 opentamin-web without a database_id/);
 assert.throws(()=>release(patch("workers/comms-engine/wrangler.toml",'"opentamin-mail-sender"','"opentamin-ghost"')),/binds the service opentamin-ghost, which is not released/);
});
test("a config's workers_dev must be release.json's value for that Worker",()=>{
 const patch=(path,from,to)=>p=>p===path?CONFIGS[p].replace(from,to):CONFIGS[p];
 for(const [path,from,to] of [["workers/backup-signer/wrangler.toml","workers_dev = true","workers_dev = false"],["workers/backup-signer/wrangler.toml","workers_dev = true\n",""],["wrangler.toml","workers_dev = false","workers_dev = true"],["workers/mail-sender/wrangler.toml","workers_dev = false\n",""]])
  assert.throws(()=>releaseWorkers(RELEASE,patch(path,from,to)),/workers_dev in .* is not release\.json's (true|false)/,path+" "+to);
});
test("an inline form of anything the controller reads is refused by the key rule",()=>{
 for(const text of ["env = 1","triggers = 1","services = []","r2_buckets = []","d1_databases = []"])
  assert.throws(()=>readToml(text,"x"),new RegExp("unsupported TOML form in x line 1: key "+text.split(" ")[0]),text);
 assert.throws(()=>readToml("routes = [","x"),/routes array is not closed/);
 assert.throws(()=>readToml('routes = [\n  { pattern = "a" },',"x"),/routes array is not closed/);
});

const secretsOf=doc=>Object.fromEntries(releaseWorkers(doc,readFixture).filter(w=>w.secrets?.length).map(w=>[w.name,w.secrets]));
test("declared secret names are derived per Worker from owner targets and secrets, never from optional ones",()=>{
 assert.deepEqual(secretsOf(RELEASE),{
  "opentamin-comms-engine":["COMMS_RECIPIENT_KEY","OPS_NOTIFY_TO"],
  "opentamin-monitor":["MONITOR_NOTIFY_TO"],
  "opentamin-web":["KISH_VIDEO_PASSWORD","SIGN_IN_ADDRESS_PEPPER","SIGN_IN_SESSION_KEY","WORKSPACE_OWNER_ADDRESS"]});
});
test("a secret declaration that cannot be checked is refused",()=>{
 const more=entry=>({...RELEASE,secrets:[...RELEASE.secrets,entry]});
 for(const [doc,message] of [
  [more({name:"A_KEY",wrangler:"workers/ghost/wrangler.toml"}),/secret A_KEY names no released Worker/],
  [more({name:"lower",wrangler:"wrangler.toml"}),/secret declaration/],
  [more({name:"A_KEY",wrangler:"wrangler.toml",value:"x"}),/secret declaration/],
  [more({name:"A_KEY",wrangler:"wrangler.toml",env:"stage"}),/secret declaration/],
  [more({name:"SIGN_IN_SESSION_KEY",wrangler:"wrangler.toml"}),/declared twice/],
  [{...RELEASE,secrets:{}},/malformed/],
  [{...RELEASE,owner:{secret:"OPS_NOTIFY_TO",targets:{}}},/malformed/],
  [{...RELEASE,generated_secrets:["ADMIN_TOKEN"]},/generated_secrets/]
 ])assert.throws(()=>releaseWorkers(doc,readFixture),message,String(message));
});

test("a secret list that is present but not a list is malformed, never no requirement",()=>{
 for(const patch of [{secrets:null},{owner:null},{owner:{secret:"OPS_NOTIFY_TO",targets:null}},{owner:[]},{generated_secrets:{}},{generated_secrets:null},{generated_secrets:""}])
  assert.throws(()=>releaseWorkers({...RELEASE,...patch},readFixture),/malformed/,JSON.stringify(patch));
 for(const patch of [{secrets:undefined},{owner:undefined},{owner:{secret:"OPS_NOTIFY_TO"}},{generated_secrets:[]}])releaseWorkers({...RELEASE,...patch},readFixture);
});
