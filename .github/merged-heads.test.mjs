import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {sweep} from "./merged-heads.mjs";

const repo="Open-Tamin/platform";
const head="a".repeat(40), changed="b".repeat(40);
const rows=items=>({rows:items,truncated:false});
const branch=name=>({name,protected:false,commit:{sha:head}});
const pull=name=>({number:12,merged_at:"2026-12-10T01:00:00Z",base:{ref:"main",repo:{full_name:repo}},head:{ref:name,sha:head,repo:{full_name:repo}}});
// four days after the closed pull request was closed
const args={repo,ref:"refs/heads/main",event:"push",now:Date.parse("2026-12-05T00:00:00Z")};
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
  tip:async()=>({sha:head}),containedSince:async()=>null,deleteBranch:async name=>{deleted.push(name);return {status:"deleted"}}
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
test("prune only exact same-repo merged heads, never a fork's, a just closed or an active branch",async()=>{
 const {result,deleted}=await run();
 assert.deepEqual(deleted,["fix/done"]);
 assert.equal(result.deleted[0].sha,head);
 assert.equal(result.deleted[0].pull_request,12);
 assert.deepEqual((await run({apply:false})).deleted,[]);
});
const late=Date.parse("2026-12-20T00:00:00Z");
test("a branch whose pull request was closed seven days ago goes, one closed yesterday or moved since stays",async()=>{
 // the archive holds another commit here, so only the closed pull request decides
 const apart=c=>{const old=c.branches;c.branches=async()=>{const data=await old();for(const b of data.rows)if(/^(archive|release)\//.test(b.name))b.commit.sha="c".repeat(40);return data}};
 assert.deepEqual((await run({now:late},apart)).deleted,["fix/done","fix/closed"]);
 assert.deepEqual((await run({now:Date.parse("2026-12-02T00:00:00Z")},apart)).deleted,["fix/done"]);
 assert.deepEqual((await run({now:late},c=>{apart(c);const old=c.closedPulls;c.closedPulls=async()=>{const data=await old();data.rows[1].head.sha=changed;return data}})).deleted,["fix/done"]);
});
test("a branch an archive already contains goes, whatever its name, unless it is in use or protected",async()=>{
 const holds=names=>c=>{const old=c.branches;
  // each branch has its own commit, so that only what the archive is said to hold is held
  c.branches=async()=>{const data=await old();data.rows.forEach((b,i)=>{if(b.name!=="fix/done")b.commit.sha=i.toString(16).padStart(40,"0")});return data};
  c.containedSince=async(base,sha)=>{const b=(await c.branches()).rows.find(r=>r.commit.sha===sha);assert.equal(base,"archive/data");return names.includes(b.name)?"2026-12-01T00:00:00Z":null};
  c.tip=async name=>({sha:(await c.branches()).rows.find(r=>r.name===name).commit.sha})};
 const {result,deleted}=await run({},holds(["fix/nopr","release/hold","fix/active","fix/stack","fix/protected","main","archive/data"]));
 assert.deepEqual(deleted.sort(),["fix/done","fix/nopr","release/hold"]);
 assert.equal(result.deleted.find(d=>d.branch==="fix/nopr").held_by,"archive/data");
 assert.ok(!result.kept.some(k=>deleted.includes(k.branch)),"a deleted branch is not also told as kept");
 assert.deepEqual((await run({apply:false},holds(["fix/nopr"]))).deleted,[]);
 // moved between the listing and the delete, or taken into use: stays
 assert.ok(!(await run({},c=>{holds(["fix/nopr"])(c);c.tip=async()=>({sha:changed})})).deleted.includes("fix/nopr"));
 assert.ok(!(await run({},c=>{holds(["fix/nopr"])(c);const old=c.openPulls;let n=0;c.openPulls=async()=>++n===1?old():rows([pull("fix/nopr")])})).deleted.includes("fix/nopr"));
});
test("a request that fails, a moved archive and the limit are told, and nothing already deleted is forgotten",async()=>{
 const names=n=>Array.from({length:n},(_,i)=>`old/${i}`),sha=i=>(i+1).toString(16).padStart(40,"0");
 const world=(n,change=()=>{})=>c=>{
  const list=[branch("main"),{...branch("archive/data"),commit:{sha:"c".repeat(40)}},...names(n).map((name,i)=>({...branch(name),commit:{sha:sha(i)}}))];
  c.branches=async()=>rows(list);c.closedPulls=c.openPulls=async()=>rows([]);c.containedSince=async()=>"2026-12-01T00:00:00Z";
  c.tip=async name=>({sha:list.find(b=>b.name===name).commit.sha});change(c);
 };
 // no common history with the archive: not held by it, and not an error
 const apart=await run({},world(2,c=>c.containedSince=async(_,s)=>{if(s===sha(0))throw Error("GET compare answered 404");return "2026-12-01T00:00:00Z"}));
 assert.deepEqual([apart.deleted,apart.result.failed],[["old/1"],[]]);
 // any other failed request: told as failed, the rest still runs and stays recorded
 for(const key of ["containedSince","tip","deleteBranch"]){
  const {result}=await run({},world(3,c=>{const old=c[key];c[key]=async(...x)=>{if(x.includes("old/1")||x.includes(sha(1)))throw Error("GET answered 502");return old(...x)}}));
  assert.deepEqual([result.deleted.map(d=>d.branch),result.failed.map(f=>f.branch)],[["old/0","old/2"],["old/1"]],key);
 }
 // the archive moved after it was compared: what it holds now is unknown
 assert.deepEqual((await run({},world(1,c=>{const old=c.tip;c.tip=async n=>n==="archive/data"?{sha:changed}:old(n)}))).deleted,[]);
 const many=(await run({},world(52))).result;
 assert.equal(many.deleted.length,50);
 assert.deepEqual(many.kept.filter(k=>k.reason==="over_limit").map(k=>k.branch),["old/50","old/51"]);
 const moved=(await run({},world(1,c=>{const old=c.tip;c.tip=async n=>n==="old/0"?{sha:null}:old(n)}))).result;
 assert.equal(moved.kept.find(k=>k.branch==="old/0").reason,"moved_or_in_use");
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
