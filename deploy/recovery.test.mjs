import {test} from "node:test";
import assert from "node:assert/strict";
import {backupPlan,recoveryFor} from "./recovery.mjs";
import {readToml} from "./release-workers.mjs";

const sha="a".repeat(40),handoff="827/3",id="release-"+sha+"-827-3";
const when=Date.parse("2026-12-29T21:20:05.112Z"),at=ms=>new Date(when+ms).toISOString();
const config="workers/backup/wrangler.toml",worker="opentamin-backup",workflow="opentamin-backup-nightly";
const backup={runner:"cloudflare",worker:config,sources:[{id:"a-r2"},{id:"b-d1"}]};
const workflows=readToml('[[workflows]]\nname = "'+workflow+'"\nbinding = "NIGHTLY"\nclass_name = "NightlyBackup"\n',"fixture").arrays.workflows;
const owner={config,name:worker,origin:"https://example.invalid",workflows};
const plan=backupPlan(backup,[owner]);
const counts={running:0,queued:0,waiting:0,waitingForPause:0,paused:0,unknown:0,rollingBack:0};
const missing={success:false,errors:[{code:10400,message:"workflows.api.error.instance.not_found"}]};
const success=result=>({success:true,result});
function fixture(){
 const evidence={},saved=[],sent=[],asked=[];
 let now=when+4000;
 const detail={status:"complete",success:true,start:at(10),end:at(2500),
  output:{commit:sha,checked_at:at(2010),restores:[
   {source:"a-r2",result:"empty",at:at(2000)},{source:"b-d1",result:"pass",at:at(-10000)}]}};
 const info={name:workflow,class_name:"NightlyBackup",script_name:worker,instances:{...counts}};
 const account="a".repeat(32),root="/accounts/"+account+"/workflows/"+workflow;
 const f={evidence,sent,asked,saved,detail,info,sequence:[missing,success({status:"running"}),success(detail)]};
 const connection={account,get:async p=>{
   asked.push(p);
   if(p===root)return success(info);
   assert.equal(p,root+"/instances/"+id);
   return f.sequence.shift()??success(detail);
  },post:async(p,b)=>{sent.push([p,b]);throw Error("reply lost");}};
 f.args={plan,connection,evidence,sha,handoff,clock:()=>now,sleep:async ms=>{now+=ms;},save:()=>saved.push(structuredClone(evidence.recovery))};
 f.run=()=>recoveryFor(f.args)(when);
 return f;
}
test("the backup configuration selects one Workflow and the entire source set",()=>{
 assert.equal(backupPlan(null,[]),null);
 for(const invalid of [[],[{...owner,workflows:[]}],[{...owner,workflows:workflows.concat(workflows)}]])
  assert.throws(()=>backupPlan(backup,invalid),/one declared/);
 assert.throws(()=>backupPlan({...backup,sources:backup.sources.concat(backup.sources)},[owner]),/source set/);
 assert.throws(()=>recoveryFor({...fixture().args,connection:{}}),/protected/);
});
test("resume by exact handoff id even after an ambiguous creation, no new POST or source data in evidence",async()=>{
 const f=fixture();
 f.detail.output.heads="must not be copied";
 assert.equal(await f.run(),when+2500);
 assert.equal(f.sent.length,1);
 assert.deepEqual(f.sent[0],["/accounts/"+"a".repeat(32)+"/workflows/"+workflow+"/instances",{instance_id:id,params:{source_sha:sha}}]);
 assert.deepEqual(f.saved.map(d=>d.phase),["requesting","waiting","verified"]);
 assert.equal(JSON.stringify(f.saved).includes("must not"),false);
 assert.equal(await f.run(),when+2500);
 assert.equal(f.sent.length,1);
 f.sequence=[missing];await assert.rejects(f.run,/previous request/);
 assert.equal(f.sent.length,1);
});
test("another run, ambiguous inventory or wrong Worker never starts a second backup",async()=>{
 for(const k of Object.keys(counts)){
  const f=fixture();f.info.instances[k]=1;
  await assert.rejects(f.run,/active or unknown/);assert.equal(f.sent.length,0);
 }
 const wrong=fixture();wrong.info.script_name="another";await assert.rejects(wrong.run,/owner/);
 const refused=fixture();refused.sequence=[{success:false,errors:[{code:10000}]}];await assert.rejects(refused.run,/refused/);
 assert.equal(refused.sent.length+wrong.sent.length,0);
});
test("Cloudflare's instance counters lag behind a finished run: they are read until they settle, never past the bound",async()=>{
 const late=(f,reads,from)=>{let seen=0;const get=f.args.connection.get;f.args.connection={...f.args.connection,get:async p=>{
  const r=await get(p);if(!p.endsWith("/"+workflow)||++seen<from||seen>=from+reads)return r;
  return success({...f.info,instances:{...counts,running:1}});}};};
 // the release of bf965f4 (2026-12-30): complete at 04:51:38, still counted as running at the one read after it
 const after=fixture();late(after,3,2);
 assert.equal(await after.run(),when+2500);assert.equal(after.evidence.recovery.phase,"verified");assert.equal(after.sent.length,1);
 // the sealed backup made just before the migrations may still be counted when recovery starts
 const before=fixture();late(before,3,1);
 assert.equal(await before.run(),when+2500);assert.equal(before.sent.length,1);
 const stuck=fixture();late(stuck,1000,2);
 await assert.rejects(stuck.run,/active or unknown/);assert.notEqual(stuck.evidence.recovery.phase,"verified");
});
test("an older run, unsound source evidence, a failure without explanation and an incomplete run cannot pass",async()=>{
 for(const change of [r=>r.status="errored",r=>r.success=false,r=>r.start=at(-1),r=>r.output.commit="c".repeat(40),
  r=>r.output.checked_at=at(-2000),r=>r.output.restores.pop(),r=>r.output.restores[1].source="a-r2",
  r=>r.output.restores[0].at=at(2020),r=>r.output.restores[1].result="fail",r=>delete r.output.restores]){
  const f=fixture();change(f.detail);f.sequence=[success(f.detail)];
  await assert.rejects(f.run,/backup recovery/);assert.equal(f.sent.length,0);
  assert.notEqual(f.evidence.recovery?.phase,"verified");
 }
 const f=fixture();f.sequence=Array(300).fill(success({status:"running"}));
 await assert.rejects(f.run,/timed out/);assert.equal(f.sent.length,0);
});

import {rollout} from "./release-run.mjs";
import {RELEASE,readFixture} from "./release-fixture.mjs";
import {releaseWorkers,releaseDatabases} from "./release-workers.mjs";
test("the runner verifies recovery after activation and before the deciding monitor run, rolling back bad evidence",async()=>{
 for(const scenario of ["healthy","backup","bad","unavailable"]){
  const workers=releaseWorkers(RELEASE,readFixture),databases=releaseDatabases(RELEASE,workers);
  const events=[],evidence={},f=fixture(),version="12345678-1234-1234-1234-123456789012";
  const prior=Object.fromEntries(workers.map(w=>[w.name,{version,commit:"d".repeat(40)}]));
  const bundles=Object.fromEntries(workers.map(w=>[w.name,"bundles/"+w.name]));
  let end;
  const connection={...f.args.connection,post:async()=>{
    events.push("recovery");end=new Date().toISOString();
    f.detail.start=end;f.detail.end=end;f.detail.output.checked_at=end;
    f.detail.output.restores.forEach(r=>{r.at=end;});
    if(scenario==="bad")f.detail.output.restores[0].result="fail";
  }};
  const result=await rollout({workers,databases,resources:{scratch:null,buckets:[],recovery:plan},prior,bundles,sha,handoff,evidence,save(){},
   step:name=>events.push(name),signal:new AbortController().signal,connection:scenario==="unavailable"?null:connection,
   fetcher:async url=>url.endsWith("/api/health")?Response.json({monitor:{failed:scenario==="healthy"?[]:["backup"]}},{status:scenario==="healthy"?200:503}):
     Response.json({commit:sha,services:{messages:{commit:sha},delivery:{commit:sha},"kish-review":{commit:sha}}}),
   sleep:async()=>{},wr:async args=>{
    if(args[0]==="secret")return JSON.stringify(workers.find(w=>w.config===args.at(-1)).secrets.map(name=>({name})));
    events.push(args[0]);
    return "Worker Version ID: "+version;
   },smoke:async(_,opts)=>{events.push("smoke");if(end)assert.equal(opts.activatedAt,Date.parse(end));return {identity:{}};}
  });
  if(scenario==="unavailable"){
   assert.equal(result,"failed-before-activation");assert.deepEqual(events,["failed-before-activation"]);continue;
  }
  if(scenario==="healthy")assert.equal(events.includes("recovery"),false);
  else assert.ok(events.indexOf("recovery")>events.indexOf("triggers applied"));
  if(scenario==="bad"){
   assert.equal(result,"rolled-back");assert.equal(events.includes("smoke"),false);
  }else{
   assert.equal(result,"released",evidence.failure);
   if(scenario==="backup")assert.ok(events.indexOf("smoke")>events.indexOf("recovery"));
  }
 }
});

const old="d".repeat(40),oldVersion="11111111-1111-1111-1111-111111111111";
const newVersion="22222222-2222-2222-2222-222222222222";
const activatedWorker={version:newVersion,commit:sha};
async function interruptedRollout(){
 const f=fixture(),workers=releaseWorkers(RELEASE,readFixture),databases=releaseDatabases(RELEASE,workers);
 const byName=x=>Object.fromEntries(workers.map(w=>[w.name,x]));
 const prior=byName({version:oldVersion,commit:old}),changes=[],saved=[];
 let status,posts=0,drift="",smokes=0;
 const zone="b".repeat(32),account=f.args.connection.account,root="/accounts/"+account;
 const connection={account,post:async()=>{
  posts++;
  const end=new Date().toISOString();
  f.detail.start=end;f.detail.end=end;f.detail.output.checked_at=end;
  for(const r of f.detail.output.restores)r.at=end;
  status="running";
  throw Error("creation acknowledgement lost");
 },get:async path=>{
  if(path.startsWith("/zones?"))return success([{id:zone,name:"opentamin.com",account:{id:account}}]);
  if(path.endsWith("/workers/routes"))return success(drift==="route"?[]:
    workers.flatMap(w=>w.routeEntries.map(x=>({script:w.name,pattern:x.pattern}))));
  if(path.endsWith("/instances/"+id)){
   if(!status||drift==="missing")return missing;
   return success(status==="running"?{status}:f.detail);
  }
  if(path.endsWith("/workflows/"+workflow))return success(f.info);
  const w=workers.find(w=>path.startsWith(root+"/workers/scripts/"+w.name+"/"));
  assert.ok(w,"undeclared API read");
  if(path.endsWith("/schedules"))return success({schedules:drift==="cron"?[]:w.crons.map(cron=>({cron}))});
  if(path.endsWith("/deployments"))return success({deployments:[{id:"deployed",
    annotations:{"workers/message":"release "+sha},versions:[{version_id:drift==="version"?oldVersion:newVersion,percentage:100}]}]});
  const version=path.split("/").at(-1);
  assert.ok([oldVersion,newVersion].includes(version));
  const commit=version===newVersion?sha:drift==="old"?"c".repeat(40):old;
  return success({id:version,resources:{bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:commit}]},
    annotations:{"workers/tag":commit.slice(0,12),"workers/message":"release "+commit+" handoff "+(drift==="message"?"827/4":handoff)}});
 }};
 const args={workers,databases,resources:{scratch:null,buckets:[],recovery:plan},prior,sha,handoff,
  bundles:byName("bundle"),evidence:{},step(){},connection,signal:new AbortController().signal,
  save(){saved.push(JSON.stringify(args.evidence));},
  fetcher:async url=>url.endsWith("/api/health")?Response.json({monitor:{failed:["backup"]}},{status:503}):
    Response.json({commit:sha,services:{messages:{commit:sha},delivery:{commit:sha},"kish-review":{commit:sha}}}),
  sleep:async ms=>{if(status==="running"&&ms===5000)status="complete";},
  wr:async args=>{
   if(args[0]==="secret")return JSON.stringify(workers.find(w=>w.config===args.at(-1)).secrets.map(name=>({name})));
   changes.push(args);
   return "Worker Version ID: "+newVersion;
  },
  smoke:async(_,opts)=>{
   smokes++;assert.deepEqual(opts.priorCommits,byName(old));
   assert.equal(opts.activatedAt,Date.parse(f.detail.end));
   return {identity:{}};
  }};
 assert.equal(await rollout(args),"released",args.evidence.failure);
 assert.equal(posts,1);assert.equal(smokes,1);
 // Only the durable JSON at the instant of the interruption is available to the next process.
 const snapshots=saved.map(s=>JSON.parse(s));
 const checkpoint=phase=>structuredClone(snapshots.find(x=>x.recovery?.phase===phase&&!x.outcome));
 changes.length=0;smokes=0;
 const retry=(evidence,options={})=>rollout({...args,prior:byName(activatedWorker),evidence,save(){},...options});
 return {checkpoint,retry,changes,workers,drift:x=>{drift=x;},counts:()=>[posts,smokes]};
}
test("rollout resumes the exact persisted activation with no uploads, migrations, triggers or duplicate backup",async()=>{
 for(const phase of ["requesting","waiting","verified"]){
  const f=await interruptedRollout(),e=f.checkpoint(phase),start=e.recovery.activatedAt;
  assert.equal(await f.retry(e),"released",e.failure);
  assert.equal(e.recovery.activatedAt,start);assert.deepEqual(f.counts(),[1,1]);assert.deepEqual(f.changes,[]);
  await assert.rejects(f.retry(e),/completed release/);assert.deepEqual(f.changes,[]);
 }
});
test("reconciliation rejects changed or incomplete state before writes, including a different attempt of the same SHA",async()=>{
 const f=await interruptedRollout();
 for(const drift of ["version","cron","route","old","message"]){
  f.drift(drift);
  await assert.rejects(f.retry(f.checkpoint("waiting")),/cannot resume/);
 }
 f.drift("");
 for(const alter of [e=>delete e.activation,e=>e.activation.at++,e=>e.activation.account="c".repeat(32),
    e=>e.activation.handoff="827/8",e=>e.triggers.pop(),e=>e.activated.pop(),e=>e.outcome="rolled-back",
    e=>e.rollbackStarted=true,e=>e.outcome="rollback-failed"]){
  const e=f.checkpoint("waiting");alter(e);await assert.rejects(f.retry(e),/DENIED/);
 }
 assert.deepEqual(f.counts(),[1,0]);assert.deepEqual(f.changes,[]);
});
test("failed resumed smoke restores the original versions and never rolls back to the new inventory",async()=>{
 const f=await interruptedRollout(),e=f.checkpoint("waiting");
 assert.equal(await f.retry(e,{smoke:async()=>{throw Error("failed health");}}),"rolled-back");
 assert.equal(f.changes.length,f.workers.length);
 for(const args of f.changes)assert.deepEqual(args.slice(0,3),["versions","deploy",oldVersion+"@100%"]);
 await assert.rejects(f.retry(e),/rollback/);assert.equal(f.changes.length,f.workers.length);
});
