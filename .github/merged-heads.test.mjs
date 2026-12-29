import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {sweep} from "./merged-heads.mjs";

const repo="Open-Tamin/platform";
const head="a".repeat(40), changed="b".repeat(40);
const rows=items=>({rows:items,truncated:false});
const branch=name=>({name,protected:false,commit:{sha:head}});
const pull=name=>({number:12,merged_at:"2026-12-10T01:00:00Z",base:{ref:"main",repo:{full_name:repo}},head:{ref:name,sha:head,repo:{full_name:repo}}});
const args={repo,ref:"refs/heads/main",event:"push"};
function source(){
 const deleted=[];
 const branches=["main","fix/done","fix/closed","fix/changed","fix/active","fix/stack","archive/data","release/hold","fix/foreign","fix/protected","fix/nopr"].map(branch);
 branches.at(-2).protected=true;
 const closed=branches.slice(1,-1).map(b=>pull(b.name));
 closed[1].merged_at=null;
 closed[1].closed_at="2026-12-01T00:00:00Z";
 closed[2].head.sha=changed;
 closed.at(-2).head.repo.full_name="fork/other";
 const client={
  defaultBranch:async()=>"main",branches:async()=>rows(branches),closedPulls:async()=>rows(closed),
  openPulls:async()=>rows([pull("fix/active"),{...pull("another"),base:{ref:"fix/stack"}}]),
  tip:async()=>({sha:head}),deleteBranch:async name=>{deleted.push(name);return {status:"deleted"}}
 };
 return {client,deleted};
}
const run=async(options={},mutate=()=>{})=>{
 const {client,deleted}=source();
 mutate(client);
 const result=await sweep({...args,client,apply:true,pause:async()=>{},...options});
 return {result,deleted};
};

test("no host, event or default branch override",async()=>{
 for(const o of [{repo:"elsewhere/platform"},{ref:"refs/heads/work"},{event:"pull_request"},{event:"pull_request_target"}])await assert.rejects(run(o));
 await assert.rejects(run({},c=>c.defaultBranch=async()=>"release"));
});
test("prune only exact same-repo merged heads, never held aliases, closed or active branches",async()=>{
 const {result,deleted}=await run();
 assert.deepEqual(deleted,["fix/done"]);
 assert.equal(result.deleted[0].sha,head);
 assert.equal(result.deleted[0].pull_request,12);
 assert.deepEqual((await run({apply:false})).deleted,[]);
});
test("incomplete reads and concurrent reuse cannot authorise removal",async()=>{
 for(const key of ["branches","closedPulls","openPulls"])await assert.rejects(run({},c=>c[key]=async()=>({rows:[],truncated:true})));
 for(const change of [
  c=>c.tip=async()=>({sha:changed}),
  c=>{const old=c.openPulls;let n=0;c.openPulls=async()=>++n===1?old():rows([pull("fix/done")])},
  c=>{const old=c.branches;c.branches=async()=>{const data=await old();delete data.rows[1].protected;return data}}
 ]) assert.deepEqual((await run({},change)).deleted,[]);
});
test("read-only checkout of own immutable code and no production context",()=>{
 const flow=readFileSync(new URL("./workflows/branches-prune.yml",import.meta.url),"utf8");
 assert.match(flow,/repository: Open-Tamin\/.github\s+ref: \$\{\{ job.workflow_sha \}\}\s+persist-credentials: false/);
 assert.doesNotMatch(flow,/secrets\.|environment:|pull_request|id-token|secrets: inherit|git push/);
 assert.match(flow,/contents: write\s+pull-requests: read/);
 assert.match(flow,/bash \.github\/branch-kit\.sh/);
 const loader=readFileSync(new URL("./branch-kit.sh",import.meta.url),"utf8");
 assert.match(loader,/[0-9a-f]{64}  \$archive" \| sha256sum --check/);
 assert.ok(loader.indexOf("sha256sum --check")<loader.indexOf("tar xzf"));
});
