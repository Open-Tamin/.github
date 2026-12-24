import {test} from "node:test";
import assert from "node:assert/strict";
import {priorInventory,rollout} from "./release-run.mjs";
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

async function run({failOn,smokeFails,rollbackFails}={}){
 const tree=services(),prior=await inventory({absent:[SIGNER],tree},{allowFirst:[SIGNER]});
 const calls=[],saved=[],evidence={};
 const wr=args=>{
  const verb=args[0]==="versions"?"versions "+args[1]:args[0]==="d1"?"migrate "+args[3]:args[0];
  const name=args[0]==="d1"?"":args.join(" ").match(/(?:bundles\/|-c )([^ ]+)/)[1];
  const call=(verb+" "+name).trim();
  calls.push(call);
  if(failOn&&call.startsWith(failOn))throw Error("boom "+call);
  if(rollbackFails&&args.includes(version+"@100%"))throw Error("cannot restore");
  return "Current Version ID: "+version.replace(/1/g,"2")+"\n";
 };
 const bundles=Object.fromEntries(names.map(n=>[n,"bundles/"+n]));
 const outcome=await rollout({workers,databases,prior,bundles,sha,handoff:"1/1",wr,evidence,step:()=>{},save:()=>saved.push(structuredClone(evidence)),
  smoke:async()=>{if(smokeFails)throw Error("smoke");return {identity:{}};}});
 return {outcome,calls,evidence,saved};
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
 const broken=await run({smokeFails:true,rollbackFails:true});
 assert.equal(broken.outcome,"rollback-failed");
 assert.deepEqual(broken.evidence.left_deployed,[SIGNER]);
});
test("convergence treats an unreachable first deployment as absent until it answers",async()=>{
 const prior=Object.fromEntries(names.map(n=>[n,n===SIGNER?null:old]));let ms=0;
 const fetcher=async url=>{if(url.includes("backup-signer")&&ms<5000)throw Error("ENOTFOUND");return Response.json({commit:sha,services:{messages:{commit:sha},delivery:{commit:sha},"kish-review":{commit:sha}}});};
 const out=await awaitReleaseIdentity(sha,prior,fetcher,{workers,clock:()=>ms,sleep:async n=>{ms+=n;}});
 assert.equal(out.identity.unified,true);
});
