import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {recorded,parseFlags} from "./release-run.mjs";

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
 assert.deepEqual(parseFlags(["--sha","x","--allow-first","a","--allow-first","b","--verify-only"],spec),{sha:"x","allow-first":["a","b"],"verify-only":true});
 for(const [argv,message] of [[["--sha","x","--verify-onyl"],/unknown argument --verify-onyl/],[["--sha","x","stray"],/unknown argument stray/],
  [["--sha","x","--sha","y"],/repeated --sha/],[["--sha"],/missing value/],[["--sha","--verify-only"],/missing value/],[[],/missing --sha/]])
  assert.throws(()=>parseFlags(argv,spec),message,argv.join(" "));
});
