import {test} from "node:test";
import assert from "node:assert/strict";
import {readdirSync,readFileSync} from "node:fs";
// Every action is pinned to the full SHA of a release that runs on Node.js 24 (GitHub retires the Node.js 20 runtime:
// a Node.js 20 action is forced onto 24 with a warning on every run, then refused). One reviewed list, one source per pin:
// a new pin or an upgrade is added here with its tag, from `git ls-remote --tags https://github.com/actions/<name>`.
export const NODE24_PINS={
 "actions/checkout":{"3d3c42e5aac5ba805825da76410c181273ba90b1":"v7.0.1"},
 "actions/setup-node":{"820762786026740c76f36085b0efc47a31fe5020":"v7.0.0"},
 "actions/upload-artifact":{"043fb46d1a93c77aae656e7c1c64a875d1fc6a0a":"v7.0.1"},
 "actions/download-artifact":{"37930b1c2abaa49bbe596cd826c3c89aef350131":"v7.0.0","3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c":"v8.0.1"},
};
const dir=new URL("../.github/workflows/",import.meta.url);
const uses=()=>readdirSync(dir).filter(f=>/\.ya?ml$/.test(f)).flatMap(f=>readFileSync(new URL(f,dir),"utf8").split("\n")
 .map((line,i)=>({line,where:f+":"+(i+1)})).filter(x=>/^\s*-?\s*uses:\s*actions\//.test(x.line))
 .map(x=>{const m=x.line.match(/uses:\s*(actions\/[\w.-]+)@([0-9a-f]{40})\b(.*)$/);return {...x,m};}));
test("every action runs on Node.js 24, pinned by full SHA and labelled with its tag",()=>{
 const found=uses();
 assert.ok(found.length>0,"workflows were read");
 for(const {line,where,m} of found){
  assert.ok(m,where+": not pinned by full SHA: "+line.trim());
  const [,name,sha,rest]=m;
  const tag=NODE24_PINS[name]?.[sha];
  assert.ok(tag,where+": "+name+"@"+sha+" is not a reviewed Node.js 24 release");
  assert.match(rest,new RegExp("#\\s*"+tag.replace(/\./g,"\\.")+"\\b"),where+": label the pin with its tag ("+tag+")");
 }
});
