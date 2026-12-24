import {test} from "node:test";
import assert from "node:assert/strict";
import {handoffPin} from "./handoff-pin.mjs";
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
