import {inspectRollback} from "./inventory.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {priorInventory,rollout,checkSecrets,secretNames} from "./release-run.mjs";
import {releaseWorkers,releaseDatabases} from "./release-workers.mjs";
import {releaseIdentity,awaitReleaseIdentity} from "./opentamin.mjs";
import {RELEASE,CONFIGS,readFixture} from "./release-fixture.mjs";

const workers=releaseWorkers(RELEASE,readFixture),databases=releaseDatabases(RELEASE,workers),names=workers.map(w=>w.name);
const SIGNER="opentamin-backup-signer",MAIL="opentamin-mail-sender",sha="a".repeat(40),old="b".repeat(40),version="12345678-1234-1234-1234-123456789012";
const services=()=>({messages:{commit:old},delivery:{commit:old},"kish-review":{commit:old}});
// A live estate: `absent` Workers do not exist, `tree` is the site's build response, `origins` the own-origin statuses.
function estate({absent=[],tree=services(),origins={},buildStatus=200}={}){
 const build={status:buildStatus,json:{commit:old,services:tree}};
 const own=Object.fromEntries(workers.filter(w=>w.origin&&!w.site).map(w=>[w.name,w.name in origins?{status:origins[w.name],json:null}:absent.includes(w.name)?{status:404,json:null}:{status:200,json:{commit:old}}]));
 return {live:{build,identity:releaseIdentity(build,own,workers)},
  readOrigin:async o=>own[workers.find(w=>w.origin===o).name].status,
  getDeployments:async name=>{if(absent.includes(name))throw Error('[{"code":10007}]');return {deployments:[{versions:[{version_id:version,percentage:100}]}]};}};
}
const inventory=(e,flags={},set=workers)=>priorInventory(set,{...estate(e),...flags});

const without=name=>{const tree=services(),w=workers.find(x=>x.name===name);if(w.behind)delete tree[w.behind.role];return {absent:[name],tree};};
test("every first deployment needs --allow-first, whatever the Worker binds",async()=>{
 for(const name of names.slice(0,-1)){
  await assert.rejects(()=>inventory(without(name)),new RegExp(name+" does not exist.*--allow-first "+name),name);
  assert.deepEqual((await inventory(without(name),{allowFirst:[name]}))[name],{first_deployment:true,version:null,commit:null});
 }
 await assert.rejects(()=>inventory({absent:[SIGNER]}),/Durable Object.*new empty one.*keys/);
 await assert.rejects(()=>inventory(without(MAIL)),e=>!/Durable Object/.test(e.message));
 for(const flag of ["allowFirst","recoverFirst"])await assert.rejects(()=>inventory({},{[flag]:["opentamin-ghost"]}),/not declared/);
});
test("a Worker behind the site that exists but is not in its build tree is recovered, with its rollback version",async()=>{
 const tree=services();delete tree.delivery;
 assert.deepEqual((await inventory({tree}))[MAIL],{version,commit:null});
 await assert.rejects(()=>inventory({tree:{...services(),delivery:{commit:null}}}),/no live identity opentamin-mail-sender/);
 await assert.rejects(()=>inventory({tree,buildStatus:503}),/no live identity/);
});
test("an own-origin Worker without identity is recovered only on 404 or unreachable and only when named",async()=>{
 for(const status of [404,null]){
  await assert.rejects(()=>inventory({origins:{[SIGNER]:status}}),/--recover-first opentamin-backup-signer/);
  assert.deepEqual((await inventory({origins:{[SIGNER]:status}},{recoverFirst:[SIGNER]}))[SIGNER],{version,commit:null});
 }
 for(const status of [200,500])await assert.rejects(()=>inventory({origins:{[SIGNER]:status}},{recoverFirst:[SIGNER]}),/no live identity/);
});

test("an identity for an absent Worker, a flag naming the site, or a wrong prior set is refused",async()=>{
 const e=estate({absent:[SIGNER]});e.live.identity.commits[SIGNER]=old;
 await assert.rejects(()=>priorInventory(workers,{...e,allowFirst:[SIGNER]}),/does not exist answers an identity/);
 const site="opentamin-web",blind=estate();blind.live.identity.commits[site]=null;
 await assert.rejects(()=>priorInventory(workers,{...blind,readOrigin:async()=>404,recoverFirst:[site]}),/site Worker/);
 await assert.rejects(()=>priorInventory(workers,{...blind,readOrigin:async()=>404}),/no live identity opentamin-web/);
 for(const flag of ["allowFirst","recoverFirst"])await assert.rejects(()=>inventory({},{[flag]:[site]}),/site Worker/);
 const prior=await inventory();
 const refused=(set,message)=>assert.rejects(()=>rollout({workers,databases,resources:{buckets:[],scratch:null},prior:set,evidence:{},wr:()=>assert.fail("wrangler ran"),save:()=>{},step:()=>{}}),message);
 await refused({...prior,"opentamin-ghost":prior[MAIL]},/not declared in release.json: opentamin-ghost/);
 await refused(Object.fromEntries(Object.entries(prior).filter(([n])=>n!==MAIL)),/declared Worker missing: opentamin-mail-sender/);
});
test("a first deployment failing in the activation pass rolls back what changed and is reported",async()=>{
 const name="opentamin-kish-review";
 const r=await run({first:[name],failOn:"deploy "+name});
 assert.equal(r.outcome,"rolled-back");
 assert.deepEqual(r.evidence.left_deployed,[name]);
 const restored=r.calls.slice(r.calls.indexOf("deploy "+name)+1);
 assert.ok(restored.includes("versions deploy "+cfg(MAIL))&&!restored.includes("versions deploy "+cfg(name)),restored.join(", "));
});

const declaredNames=w=>[...w.secrets??[]];
// What `wrangler secret list --format json` prints.
const printed=names=>JSON.stringify(names.map(name=>({name,type:"secret_text"})),null,2);
async function run({candidate=sha,failOn,smokeFails,rollbackFails,first=[SIGNER],set=workers,onCall,signal,smoke,held=declaredNames,listing}={}){
 const tree=services();
 for(const w of set)if(w.behind&&first.includes(w.name))delete tree[w.behind.role];
 const e=estate({absent:first,tree});
 const prior=await priorInventory(set,{...e,allowFirst:first});
 const calls=[],trace=[],saved=[],evidence={};
 const wr=args=>{
  if(args[0]==="secret"){
   const w=set.find(x=>x.config===args.at(-1));trace.push("secrets "+w.name);
   return listing?listing(w):printed(held(w));
  }
  const verb=args[0]==="versions"?"versions "+args[1]:args[0]==="d1"?"migrate "+args[3]:args[0];
  const name=args[0]==="d1"?"":args.join(" ").match(/(?:bundles\/|-c )([^ ]+)/)[1];
  const call=(verb+" "+name).trim();
  calls.push(call);trace.push(call);onCall?.(call,args);
  if(failOn&&call.startsWith(failOn))throw Error("boom "+call);
  if(rollbackFails&&call===rollbackFails&&args.includes(version+"@100%"))throw Error("cannot restore");
  return "Current Version ID: "+version.replace(/1/g,"2")+"\n";
 };
 const bundles=Object.fromEntries(names.map(n=>[n,"bundles/"+n]));
 const outcome=await rollout({workers:set,databases,resources:{buckets:[],scratch:null},prior,bundles,sha:candidate,handoff:"1/1",wr,evidence,step:()=>{},save:()=>saved.push(structuredClone(evidence)),
  signal,smoke:smoke??(async()=>{if(smokeFails)throw Error("smoke");return {identity:{}};})});
 return {outcome,calls,trace,evidence,saved};
}
const cfg=n=>workers.find(w=>w.name===n).config;
test("first deployment precedes its dependents' uploads; activation keeps order and skips it",async()=>{
 const {outcome,calls,evidence}=await run();
 assert.equal(outcome,"released");
 assert.equal(calls[0],"deploy "+SIGNER);
 assert.deepEqual(calls.filter(c=>c.startsWith("versions upload")),names.slice(1).map(n=>"versions upload "+n));
 assert.deepEqual(calls.filter(c=>c.startsWith("versions deploy")),names.slice(1).map(n=>"versions deploy "+cfg(n)));
 assert.ok(calls.indexOf("migrate opentamin-web")<calls.findIndex(c=>c.startsWith("versions deploy")));
 assert.equal(evidence.left_deployed,undefined);
});
test("every failure after a deploy leaves an outcome and what stayed deployed",async()=>{
 for(const [failOn,outcome] of [["deploy","failed-before-activation"],["versions upload","failed-before-activation"],["migrate","failed-before-activation"],["versions deploy","rollback-failed"]]){
  const r=await run({failOn});
  assert.equal(r.outcome,outcome,failOn);
  assert.deepEqual(r.saved.at(-1).left_deployed,[SIGNER]);
  assert.equal(r.saved.at(-1).outcome,outcome);
  assert.match(r.evidence.failure,/boom/);
 }
 const back=await run({smokeFails:true});
 assert.equal(back.outcome,"rolled-back");
 assert.equal(back.calls.filter(c=>c.startsWith("versions deploy")).length,10,"five activated, five restored, the first deployment neither");
});
// A first deployment that can serve or run on its own (D1, routes, custom domain, crons) waits for the migrations.
test("a first deployment with D1, routes or crons is deployed after the migrations, in activation order",async()=>{
 const migrations=c=>c.findLastIndex(x=>x.startsWith("migrate"));
 const only=(name,extra)=>workers.map(w=>w.name===name?{...w,databases:[],routes:false,crons:null,...extra}:w);
 for(const [name,set] of [["opentamin-comms-engine",workers],[MAIL,only(MAIL,{databases:[{name:"opentamin-web"}]})],[MAIL,only(MAIL,{routes:true})],[MAIL,only(MAIL,{crons:["1 * * * *"]})]]){
  const {outcome,calls,evidence}=await run({first:[name],set});
  assert.equal(outcome,"released",JSON.stringify(evidence));
  const at=calls.indexOf("deploy "+name);
  assert.ok(at>migrations(calls),name+" "+calls.join(", "));
  const order=calls.filter((c,i)=>i>migrations(calls)&&(c==="deploy "+name||c.startsWith("versions deploy"))).map(c=>c.startsWith("deploy")?name:workers.find(w=>c.endsWith(" "+w.config)).name);
  assert.deepEqual(order,names);
  // every other version is uploaded before anything activates; only one that binds the missing Worker waits for it
  for(const w of set)if(w.name!==name){
   const upload=calls.indexOf("versions upload "+w.name);
   if(w.services.includes(name))assert.ok(upload>at,w.name+" binds "+name);
   else assert.ok(upload>=0&&upload<calls.findIndex(c=>c.startsWith("migrate")),w.name+" "+calls.join(", "));
  }
 }
 const signer=await run();
 assert.ok(signer.calls.indexOf("deploy "+SIGNER)<signer.calls.findIndex(c=>c.startsWith("migrate")));
 const failed=await run({first:["opentamin-comms-engine"],failOn:"migrate"});
 assert.ok(!failed.calls.includes("deploy opentamin-comms-engine"),"nothing serves before its migrations");
 assert.deepEqual(failed.evidence.left_deployed,[]);
 const later=await run({first:["opentamin-comms-engine"],smokeFails:true});
 assert.deepEqual(later.evidence.left_deployed,["opentamin-comms-engine"]);
 assert.equal(later.outcome,"rolled-back");
});
test("an upload that fails in the activation pass restores only what was activated and names it",async()=>{
 const first=["opentamin-comms-engine"]; // the monitor and the site bind it, so their uploads wait for its deploy
 for(const [failed,activated] of [["opentamin-web",[SIGNER,MAIL,"opentamin-monitor","opentamin-kish-review"]],["opentamin-monitor",[SIGNER,MAIL]]]){
  const r=await run({first,failOn:"versions upload "+failed});
  assert.equal(r.outcome,"rolled-back");
  assert.deepEqual(r.evidence.activated,activated);
  assert.deepEqual(r.evidence.left_deployed,first);
  assert.deepEqual(r.calls.slice(r.calls.indexOf("versions upload "+failed)+1),activated.map(n=>"versions deploy "+cfg(n)));
 }
});
test("a failed restore is reported and the other restores continue",async()=>{
 const r=await run({smokeFails:true,rollbackFails:"versions deploy "+cfg("opentamin-comms-engine")});
 assert.equal(r.outcome,"rollback-failed");
 assert.deepEqual(r.evidence.unrestored.map(u=>[u.worker,u.version,u.error]),[["opentamin-comms-engine",version,"cannot restore"]]);
 assert.equal(r.calls.filter(c=>c==="versions deploy "+cfg("opentamin-web")).length,2,"restored after the failure");
});
test("convergence treats an unreachable first deployment as absent until it answers",async()=>{
 const prior=Object.fromEntries(names.map(n=>[n,n===SIGNER?null:old]));let ms=0;
 const fetcher=async url=>{if(url.includes("backup-signer")&&ms<5000)throw Error("ENOTFOUND");return Response.json({commit:sha,services:{messages:{commit:sha},delivery:{commit:sha},"kish-review":{commit:sha}}});};
 const out=await awaitReleaseIdentity(sha,prior,fetcher,{workers,clock:()=>ms,sleep:async n=>{ms+=n;}});
 assert.equal(out.identity.unified,true);
});
test("an interrupt stops before the next step, restores what was activated and records what stayed deployed",async()=>{
 for(const [at,smokeHangs,activations,outcome] of [["deploy "+SIGNER,false,0,"interrupted"],["versions deploy "+cfg(MAIL),false,2,"rolled-back"],[null,true,10,"rolled-back"]]){
  const stop=new AbortController();
  const r=await run({onCall:call=>{if(call===at&&!stop.signal.aborted)stop.abort("SIGTERM");},signal:stop.signal,
   smoke:smokeHangs?()=>{setImmediate(()=>stop.abort("SIGINT"));return new Promise(()=>{});}:undefined});
  assert.deepEqual([r.outcome,r.evidence.interrupted],[outcome,true],String(at));
  assert.deepEqual(r.saved.at(-1).left_deployed,[SIGNER]);
  assert.equal(r.calls.filter(c=>c.startsWith("versions deploy")).length,activations,String(at));
 }
});

const lacking=(...pairs)=>w=>declaredNames(w).filter(n=>!pairs.includes(w.name+"/"+n));
const COMMS="opentamin-comms-engine",MONITOR="opentamin-monitor",listed=[COMMS,MONITOR,"opentamin-web"];
test("a declared secret that an existing Worker lacks refuses the release before anything is uploaded or migrated",async()=>{
 const r=await run({held:lacking(MONITOR+"/MONITOR_NOTIFY_TO")});
 assert.equal(r.outcome,"failed-before-activation");
 assert.deepEqual(r.calls,[],"no upload, deploy or migration");
 assert.match(r.evidence.failure,/declared_secret_missing: opentamin-monitor\/MONITOR_NOTIFY_TO\b.*owner sets it/);
 assert.deepEqual(r.evidence.left_deployed,[]);
 const two=await run({held:lacking(COMMS+"/OPS_NOTIFY_TO","opentamin-web/SIGN_IN_SESSION_KEY")});
 assert.match(two.evidence.failure,/declared_secret_missing: opentamin-comms-engine\/OPS_NOTIFY_TO, opentamin-web\/SIGN_IN_SESSION_KEY\b/);
});
test("the evidence records the names checked, and only Workers that declare one are listed",async()=>{
 const r=await run();
 assert.equal(r.outcome,"released",JSON.stringify(r.evidence));
 assert.deepEqual(r.trace.filter(c=>c.startsWith("secrets")),listed.map(n=>"secrets "+n));
 assert.ok(r.trace.indexOf("secrets opentamin-web")<r.trace.findIndex(c=>!c.startsWith("secrets")));
 assert.deepEqual(r.evidence.secrets_checked,workers.flatMap(w=>declaredNames(w).map(name=>({worker:w.name,name}))));
 assert.equal(r.evidence.secrets_checked.length,7);
});
test("the listing is one fixed read-only wrangler command, parsed strictly",async()=>{
 const worker=workers.find(w=>w.name===MONITOR),asked=[];
 const answer=out=>secretNames(async(args,options)=>{asked.push([args,options]);return out;})(worker);
 assert.deepEqual(await answer(printed(["A","B"])),["A","B"]);
 assert.deepEqual(asked[0],[["secret","list","--format","json","-c","workers/monitor/wrangler.toml"],{mutating:false}]);
 assert.deepEqual(await answer("[]"),[]);
 for(const [out,message] of [["",/not JSON/],["Secret Name: A",/not JSON/],["{}",/not a list of secrets/],['"A"',/not a list of secrets/],["null",/not a list of secrets/],
  ['["A"]',/not a list of secrets/],["[null]",/not a list of secrets/],['[{"type":"secret_text"}]',/not a list of secrets/],['[{"name":1}]',/not a list of secrets/]])
  await assert.rejects(()=>answer(out),message,out);
 await assert.rejects(()=>secretNames(async()=>{throw Error("wrangler ended with 1");})(worker),/ended with 1/);
});
test("a listing that fails or cannot be read refuses the release; an empty one misses every declared name",async()=>{
 for(const [listing,message] of [[()=>{throw Error("wrangler ended with 1");},/ended with 1/],[()=>"{}",/not a list of secrets/],[()=>"oops",/not JSON/],
  [()=>"[]",/declared_secret_missing: opentamin-comms-engine\/COMMS_RECIPIENT_KEY, opentamin-comms-engine\/OPS_NOTIFY_TO, opentamin-monitor\/MONITOR_NOTIFY_TO, /]]){
  const r=await run({listing});
  assert.equal(r.outcome,"failed-before-activation",String(message));
  assert.deepEqual(r.calls,[]);
  assert.match(r.evidence.failure,message);
 }
});
test("the check of existing Workers stands alone, for a runner to call before its first write",async()=>{
 const prior=await inventory(without(COMMS),{allowFirst:[COMMS]}),evidence={},asked=[],saved=[];
 const check=held=>checkSecrets(workers,{prior,evidence,save:()=>saved.push(structuredClone(evidence)),wr:async args=>{asked.push(args.slice(0,2).join(" ")+" "+args.at(-1));return printed(held(workers.find(w=>w.config===args.at(-1))));}});
 await check(declaredNames);
 assert.deepEqual(asked,[MONITOR,"opentamin-web"].map(n=>"secret list "+cfg(n)),"a Worker that does not exist is not listed, and nothing else runs");
 await check(declaredNames);
 assert.deepEqual(evidence.secrets_checked,[MONITOR,"opentamin-web"].flatMap(n=>declaredNames(workers.find(w=>w.name===n)).map(name=>({worker:n,name}))),"recorded once");
 assert.deepEqual(saved.at(-1).secrets_checked,evidence.secrets_checked);
 await assert.rejects(()=>check(lacking(MONITOR+"/MONITOR_NOTIFY_TO")),/declared_secret_missing: opentamin-monitor\/MONITOR_NOTIFY_TO\b/);
});
test("the refusal names both ways the owner can set the secret",async()=>{
 const r=await run({held:lacking(MONITOR+"/MONITOR_NOTIFY_TO")});
 assert.match(r.evidence.failure,/`wrangler secret put <name> --name <worker>`.*10215.*`wrangler versions secret put <name> --name <worker>`.*undeployed version/);
});
test("a first deployment is checked right after its deploy and is not released without its secrets",async()=>{
 const ok=await run({first:[COMMS]});
 assert.equal(ok.outcome,"released",JSON.stringify(ok.evidence));
 assert.equal(ok.trace[ok.trace.indexOf("deploy "+COMMS)+1],"secrets "+COMMS);
 assert.ok(ok.trace.indexOf("secrets "+COMMS)>ok.trace.indexOf("deploy "+COMMS),"a Worker that does not exist is not listed");
 const r=await run({first:[COMMS],held:lacking(COMMS+"/COMMS_RECIPIENT_KEY")});
 assert.equal(r.outcome,"rolled-back");
 assert.match(r.evidence.failure,/declared_secret_missing: opentamin-comms-engine\/COMMS_RECIPIENT_KEY\b/);
 assert.deepEqual(r.evidence.left_deployed,[COMMS]);
 assert.ok(!r.calls.includes("versions deploy "+cfg("opentamin-web")),"nothing after it activates");
 assert.deepEqual(r.calls.slice(r.calls.indexOf("deploy "+COMMS)+1),[SIGNER,MAIL].map(n=>"versions deploy "+cfg(n)),"what was activated is restored");
});
test("a first deployment made ahead of the migrations stops them when its secret is missing",async()=>{
 const set=workers.map(w=>w.name===MAIL?{...w,secrets:["MAIL_KEY"]}:w);
 const r=await run({first:[MAIL],set,held:lacking(MAIL+"/MAIL_KEY")});
 assert.equal(r.outcome,"failed-before-activation");
 assert.equal(r.calls.at(-1),"deploy "+MAIL);
 assert.ok(!r.calls.some(c=>c.startsWith("migrate")||c.startsWith("versions deploy")));
 assert.deepEqual(r.evidence.left_deployed,[MAIL]);
});
test("an existing Worker's declared routes and crons are applied after every activation and before the smoke",async()=>{
 const holders=workers.filter(w=>w.name!==SIGNER&&(w.routes||w.crons));
 assert.ok(holders.some(w=>w.routes)&&holders.some(w=>w.crons)&&holders.length<names.length-1,"the fixture has Workers with and without triggers");
 let before;
 const seen=[],r=await run({onCall:c=>seen.push(c),smoke:async()=>{before=[...seen];return {identity:{}};}});
 assert.equal(r.outcome,"released");
 const applied=r.calls.filter(c=>c.startsWith("triggers"));
 assert.deepEqual(applied,holders.map(w=>"triggers "+w.config));
 assert.ok(r.calls.indexOf(applied[0])>r.calls.findLastIndex(c=>c.startsWith("versions deploy")),"a new route never reaches the old version");
 assert.deepEqual(before.filter(c=>c.startsWith("triggers")),applied,"the smoke sees them");
 assert.deepEqual(r.evidence.triggers,holders.map(w=>w.name));
});
test("a trigger that cannot be applied rolls every activated Worker back and names it",async()=>{
 const web=cfg("opentamin-web"),r=await run({failOn:"triggers "+web});
 assert.equal(r.outcome,"rolled-back");
 assert.match(r.evidence.failure,/boom triggers/);
 assert.ok(r.evidence.triggers.includes("opentamin-web"),"attempted counts as changed");
 assert.equal(r.calls.filter(c=>c.startsWith("versions deploy")).length,2*(names.length-1),"activated and restored");
});

test("after a failed smoke the inventory recognises precisely the reactivated release version",async()=>{
 const issued=new Map(),restored=new Map();
 const first=await run({candidate:old,first:[],onCall:(call,args)=>{
  if(call.startsWith("versions upload "))issued.set(call.slice("versions upload ".length),{
   "workers/tag":args[args.indexOf("--tag")+1],"workers/message":args[args.indexOf("--message")+1]});
 }});
 assert.equal(first.outcome,"released");
 const second=await run({first:[],smokeFails:true,onCall:(call,args)=>{
  if(call.startsWith("versions deploy ")&&args.includes(version+"@100%"))restored.set(args[args.indexOf("-c")+1],args[args.indexOf("--message")+1]);
 }});
 assert.equal(second.outcome,"rolled-back");
 assert.equal(restored.size,workers.length);
 const connection={account:"a".repeat(32),get:async path=>{
  const w=workers.find(w=>path.includes("/scripts/"+w.name+"/"));
  if(path.endsWith("/deployments"))return {success:true,result:{deployments:[{id:"restored",
   annotations:{"workers/message":restored.get(w.config)},versions:[{version_id:version,percentage:100}]}]}};
  assert.ok(path.endsWith("/versions/"+version));
  return {success:true,result:{id:version,annotations:issued.get(w.name),resources:{bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:old}]}}};
 }};
 const result=await inspectRollback(connection,{workers,databases});
 assert.equal(result.ok,true);
 assert.ok(Object.values(result.workers).every(r=>r.commit===old&&r.version===version));
 assert.ok([...restored.values()].every(message=>!message.includes("smoke")));
 restored.set(workers[0].config,restored.get(workers[0].config).replace(version,version.replace(/1/g,"3")));
 assert.equal((await inspectRollback(connection,{workers,databases})).ok,false);
});
