import {test} from "node:test";
import assert from "node:assert/strict";
import {handoffPin} from "./handoff-pin.mjs";
import {spawnSync} from "node:child_process";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
const sha="c".repeat(40),ref="Open-Tamin/.github/.github/workflows/release-handoff.yml@",line="    uses: "+ref+sha;
const file=(...lines)=>["jobs:","  handoff:",...lines,"    with:","      artifact_kind: release-build"].join("\n");
test("exactly one plain pinned uses line is the pin",()=>{
 assert.equal(handoffPin(file(line)),sha);
 assert.equal(handoffPin(file(line).replaceAll("\n","\r\n")),sha);
});
test("zero, multiple, commented, quoted or unpinned references are refused",()=>{
 for(const [what,text] of Object.entries({
  zero:file("    uses: ./local.yml"),multiple:file(line,line),commented:file("    # uses: "+ref+sha),"commented beside":file("    # was "+ref+"d".repeat(40),line),
  "trailing comment":file(line+" # v1"),"double quoted":file('    uses: "'+ref+sha+'"'),"single quoted":file("    uses: '"+ref+sha+"'"),branch:file("    uses: "+ref+"main"),short:file("    uses: "+ref+"c0c3c75")
 }))assert.throws(()=>handoffPin(text),/T=0 DENIED: handoff pin/,what);
});
test("the CLI exits 0 only for one plain pin that is the running commit",()=>{
 const dir=mkdtempSync(join(tmpdir(),"pin-")),other="d".repeat(40);
 try{
  const cli=(text,running)=>{writeFileSync(join(dir,"w.yml"),text);return spawnSync(process.execPath,[fileURLToPath(new URL("./handoff-pin.mjs",import.meta.url)),join(dir,"w.yml"),running],{encoding:"utf8",timeout:30000});};
  const ok=cli(file(line),sha);assert.deepEqual([ok.status,ok.stdout],[0,sha+"\n"]);
  for(const [text,running,message] of [[file(line),other,"is not the running workflow's commit "+other],[file("    uses: ./local.yml"),sha,"found 0 reference(s)"],[file(line,line),sha,"found 2 reference(s)"]]){
   const r=cli(text,running);
   assert.equal(r.status,1);assert.equal(r.stdout,"");assert.ok(r.stderr.includes("T=0 DENIED: handoff pin")&&r.stderr.includes(message),r.stderr);
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
});
