import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {recorded,parseFlags,retrying,runChild,requireSourceEvidence,githubReader,resolveTool} from "./release-run.mjs";

const record=async(evidence,body,signal)=>{const saved=[];await recorded({evidence,signal,save:()=>saved.push(structuredClone(evidence))},body);return saved.at(-1);};
test("a failure in any step writes an outcome and what stayed deployed",async()=>{
 const inBackup=await record({backups:[]},async()=>{throw Error("backup readback mismatch");});
 assert.deepEqual([inBackup.outcome,inBackup.left_deployed,inBackup.failure],["failed-before-activation",[],"backup readback mismatch"]);
 const rolled={};assert.equal((await record(rolled,async()=>{rolled.outcome="rolled-back";rolled.left_deployed=["a"];})).outcome,"rolled-back");
 assert.deepEqual(rolled.left_deployed,["a"]);
 const late={};assert.equal((await record(late,async()=>{late.outcome="released";throw Error("schedules");})).outcome,"failed-after-release");
 assert.equal((await record({},async()=>{})).outcome,"failed-before-activation","a body that ends without an outcome released nothing");
});
test("a signal during a child command records interrupted",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"runner-"));
 try{
  const script=join(dir,"r.mjs"),out=join(dir,"evidence.json");
  writeFileSync(script,`import {execFileSync} from "node:child_process";
import {writeFileSync} from "node:fs";
import {readFile} from "node:fs/promises";
import {recorded} from ${JSON.stringify(new URL("./release-run.mjs",import.meta.url).href)};
const stop=new AbortController(),evidence={};
process.on("SIGINT",()=>stop.abort("SIGINT"));
await recorded({evidence,signal:stop.signal,save:()=>writeFileSync(${JSON.stringify(out)},JSON.stringify(evidence))},async()=>{
 await readFile(new URL(import.meta.url)); // resume from an I/O callback, as after any fetch
 execFileSync("sh",["-c","echo ready >&2; exec sleep 20"],{stdio:["ignore","pipe","inherit"]});
});
`);
  const child=spawn(process.execPath,[script],{detached:true,timeout:30000,stdio:["ignore","ignore","pipe"]});
  child.stderr.once("data",()=>process.kill(-child.pid,"SIGINT")); // a terminal interrupt reaches the whole group
  await new Promise(done=>child.on("close",done));
  const written=JSON.parse(readFileSync(out,"utf8"));
  assert.deepEqual([written.outcome,written.left_deployed],["interrupted",[]]);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("unknown, repeated, valueless and missing flags are refused",()=>{
 const spec={values:["sha"],repeated:["allow-first"],switches:["verify-only"]};
 assert.deepEqual(parseFlags(["--sha","x"],{...spec,optional:["controller"]}),{sha:"x","allow-first":[]});
 assert.equal(parseFlags(["--sha","x","--controller","/c"],{...spec,optional:["controller"]}).controller,"/c");
 assert.deepEqual(parseFlags(["--sha","x","--allow-first","a","--allow-first","b","--verify-only"],spec),{sha:"x","allow-first":["a","b"],"verify-only":true});
 for(const [argv,message] of [[["--sha","x","--verify-onyl"],/unknown argument --verify-onyl/],[["--sha","x","stray"],/unknown argument stray/],
  [["--sha","x","--sha","y"],/repeated --sha/],[["--sha"],/missing value/],[["--sha","--verify-only"],/missing value/],[[],/missing --sha/]])
  assert.throws(()=>parseFlags(argv,spec),message,argv.join(" "));
});

// A runner in its own process group, real signals, and rollout() with every "wrangler" call a real child process.
async function rolled({send,failOn=""}){
 const dir=mkdtempSync(join(tmpdir(),"rolled-"));
 try{
  const script=join(dir,"r.mjs"),out=join(dir,"evidence.json"),mod=name=>JSON.stringify(new URL(name,import.meta.url).href);
  writeFileSync(script,`import {writeFileSync} from "node:fs";
import {rollout,recorded,onSignals,retrying,runChild} from ${mod("./release-run.mjs")};
import {releaseWorkers,releaseDatabases} from ${mod("./release-workers.mjs")};
import {RELEASE,readFixture} from ${mod("./release-fixture.mjs")};
const workers=releaseWorkers(RELEASE,readFixture),databases=releaseDatabases(RELEASE,workers),evidence={calls:[]};
const stop=new AbortController(); onSignals(stop);
const version="12345678-1234-1234-1234-123456789012",save=()=>writeFileSync(${JSON.stringify(out)},JSON.stringify(evidence));
const wr=retrying((args,options)=>{
 const call=args.join(" "),rollback=call.includes(" rollback from "),forward=args[0]==="versions"&&args[1]==="deploy"&&!rollback;
 evidence.calls.push(rollback?"rollback":args.slice(0,2).join(" "));
 if(args[0]==="secret"){
  const names=workers.find(w=>w.config===args.at(-1)).secrets;
  return runChild(process.execPath,["-e","process.stdout.write(process.argv[1])",JSON.stringify(names.map(name=>({name})))],options);
 }
 if(call.includes(${JSON.stringify(failOn||"\u0001")}))return Promise.reject(Object.assign(Error("boom"),{stderr:""}));
 const phase=rollback?"rollback":forward?"activate":"";
 return runChild("sh",["-c",phase?"echo "+phase+" >&2; sleep 0.3; echo ok":"echo ok"],{...options,onStderr:t=>process.stderr.write(t)});
},{signal:stop.signal});
await recorded({evidence,save,signal:stop.signal},async()=>{
 const prior=Object.fromEntries(workers.map(w=>[w.name,{version,commit:"b".repeat(40)}]));
 await rollout({workers,databases,resources:{buckets:[],scratch:null},prior,bundles:{},sha:"a".repeat(40),handoff:"1/1",evidence,save,step:()=>{},signal:stop.signal,
  wr:async(args,options)=>args[1]==="upload"?(await wr(args,options),"Worker Version ID: "+version):wr(args,options),
  smoke:async()=>({identity:{}})});
});
`);
  const child=spawn(process.execPath,[script],{detached:true,timeout:30000,stdio:["ignore","ignore","pipe"]});
  const seen=new Set();
  child.stderr.on("data",data=>{for(const [phase,signal] of Object.entries(send))if(String(data).includes(phase)&&!seen.has(phase)){seen.add(phase);process.kill(-child.pid,signal);}});
  const code=await new Promise(done=>child.on("close",(c,s)=>done(s??c)));
  assert.equal(code,0,"the runner outlives its signals");
  return JSON.parse(readFileSync(out,"utf8"));
 }finally{rmSync(dir,{recursive:true,force:true});}
}
const rollbacks=r=>r.calls.filter(c=>c==="rollback").length;
test("SIGINT or SIGHUP during an activation restores it, and a second signal does not kill the restore",async()=>{
 for(const signal of ["SIGINT","SIGHUP"]){
  const r=await rolled({send:{activate:signal,rollback:signal}});
  assert.deepEqual([r.outcome,r.interrupted,rollbacks(r),r.unrestored],["rolled-back",true,1,undefined],signal+" "+JSON.stringify(r));
  assert.equal(r.calls.filter(c=>c==="secret list").length,3,"each Worker that declares a secret is asked, through a real child");
 }
});
test("a signal during a rollback that succeeds reports rolled-back, interrupted",async()=>{
 const r=await rolled({send:{rollback:"SIGINT"},failOn:"kish-review/wrangler.toml --yes --message release"});
 assert.ok(rollbacks(r)>1,JSON.stringify(r));
 assert.deepEqual([r.outcome,r.interrupted,r.unrestored],["rolled-back",true,undefined]);
});
test("a signal during the rate-limit wait ends it without a retry; a rollback call keeps retrying",async()=>{
 const limited=Object.assign(Error("limited"),{stderr:"code: 971 wait 5 seconds"});
 for(const rollback of [false,true]){
  const stop=new AbortController();let calls=0,slept=0;
  const wr=retrying(async(args,options)=>{assert.equal(options.detached,rollback);if(++calls===1)throw limited;return "ok";},
   {signal:stop.signal,sleep:async(ms,signal)=>{slept=ms;stop.abort("SIGINT");if(signal?.aborted)throw Error("aborted");}});
  if(rollback)assert.equal(await wr(["x"],{rollback}),"ok");
  else await assert.rejects(()=>wr(["x"]),/interrupted by SIGINT/);
  assert.deepEqual([calls,slept],[rollback?2:1,10000]);
 }
 const stop=new AbortController();stop.abort("SIGTERM");
 await assert.rejects(()=>retrying(async()=>assert.fail("ran"),{signal:stop.signal})(["x"]),/interrupted by SIGTERM/);
});
test("a child that outlives its time limit is killed and reported",async()=>{
 await assert.rejects(()=>runChild("sleep",["20"],{timeout:200}),/timed out/);
});
test("the wait itself is aborted, not sat out",async()=>{
 const stop=new AbortController(),started=Date.now();setTimeout(()=>stop.abort("SIGINT"),20);
 await assert.rejects(()=>retrying(async()=>{throw Object.assign(Error("limited"),{stderr:"code: 971 wait 4 seconds"});},{signal:stop.signal})(["x"]),/interrupted by SIGINT/);
 assert.ok(Date.now()-started<3000,"waited it out");
});
test("only verified source evidence for this sha, attempt and controller releases",()=>{
 const good={sourceEvidenceOk:true,sourceSha:"a".repeat(40),runAttempt:2,controllerSha:"c".repeat(40)},want={sha:good.sourceSha,attempt:"2",controller:good.controllerSha};
 requireSourceEvidence(good,want);
 requireSourceEvidence(good,{sha:want.sha,attempt:want.attempt});
 assert.throws(()=>requireSourceEvidence({...good,sourceEvidenceOk:false,blocker:"ATTESTOR_UNVERIFIED"},want),/not verified: ATTESTOR_UNVERIFIED/);
 for(const change of [{sourceEvidenceOk:"yes"},{sourceSha:"b".repeat(40)},{runAttempt:1},{controllerSha:"d".repeat(40)}])assert.throws(()=>requireSourceEvidence({...good,...change},want),/not verified/,JSON.stringify(change));
});
test("the evidence reader asks GitHub only, and fails on any error answer",async()=>{
 const asked=[],get=githubReader(async(url,init)=>{asked.push([url,init.headers.authorization]);return url.endsWith("/no")?new Response("",{status:404}):Response.json({ok:1});},"t0");
 assert.deepEqual(await get("/repos/o/r"),{ok:1});
 await assert.rejects(()=>get("/no"),/GitHub 404/);
 assert.deepEqual(asked[0],["https://api.github.com/repos/o/r","Bearer t0"]);
 await assert.rejects(()=>get("@evil.example/x"),/path/);
});
test("a platform tool comes from the attested capsule when it is there, and is recorded either way",()=>{
 const dir=mkdtempSync(join(tmpdir(),"tools-"));
 try{
  const put=(path,text)=>{mkdirSync(dirname(join(dir,path)),{recursive:true});writeFileSync(join(dir,path),text);return join(dir,path);};
  const outside=put("platform/pkg/bin/tool.js","outside");put("platform/pkg/package.json",'{"version":"1.2.3"}');
  put("capsule/kit/run.js","inside");
  const pick=files=>resolveTool({capsuleDir:join(dir,"capsule"),files,relative:"kit/run.js",fallback:outside});
  assert.deepEqual([pick({"kit/run.js":{}}).from,pick({"kit/run.js":{}}).path],["capsule",join(dir,"capsule","kit/run.js")]);
  const other=pick({}); // present but not in the manifest: not attested
  assert.deepEqual([other.from,other.path,other.version],["local",outside,"1.2.3"]);
  assert.match(other.sha256,/^[0-9a-f]{64}$/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
