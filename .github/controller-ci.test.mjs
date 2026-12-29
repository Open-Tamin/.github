import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {execFileSync} from "node:child_process";

const workflow=id=>readFileSync(new URL("./workflows/opentamin-controller-"+id+".yml",import.meta.url),"utf8");
const smoke=workflow("check"), suite=workflow("test");
const paths=src=>[...src.matchAll(/^      - (\S+)$/gm)].map(m=>m[1]).sort();

test("both controller checks cover the same changes and only supersede PRs",()=>{
 assert.deepEqual(paths(smoke),paths(suite));
 for(const path of ["deploy/**",".github/controller-ci.test.mjs",...["opentamin-controller-check","opentamin-controller-test","opentamin-live-preflight","release-handoff"].map(w=>".github/workflows/"+w+".yml")]){
  assert.ok(paths(suite).includes(path),path);
 }
 for(const src of [smoke,suite]){
  assert.match(src,/types: \[opened, synchronize, reopened, ready_for_review\]/);
  assert.match(src,/if: github.event_name != 'pull_request' \|\| github.event.pull_request.draft == false/);
  assert.match(src,/group: .+github.event_name == 'pull_request' && github.ref \|\| github.run_id/);
  assert.match(src,/cancel-in-progress: \$\{\{ github.event_name == 'pull_request' \}\}/);
 }
 assert.notEqual(smoke.match(/group: .+/)[0],suite.match(/group: .+/)[0]);
});

test("the two checks select every deployment test file exactly once",()=>{
 const root=new URL("../",import.meta.url);
 const expected=readdirSync(new URL("deploy/",root)).filter(f=>f.endsWith(".test.mjs")).map(f=>"deploy/"+f).sort();
 const single=smoke.match(/- run: node --test (deploy\/\S+\.test\.mjs)$/m)?.[1];
 assert.equal(single,"deploy/opentamin.test.mjs");
 assert.match(suite,/shell: bash/);
 assert.match(suite,/node --test \.github\/controller-ci\.test\.mjs deploy\/\*\.test\.mjs\s*$/m);
 const ignore=suite.match(/^\s*GLOBIGNORE=(\S+)$/m)?.[1];
 assert.equal(ignore,single);
 // Expand the real glob without executing code from the workflow.
 const files=execFileSync("bash",["-ec",'GLOBIGNORE="$1"; printf "%s\\n" deploy/*.test.mjs',"test",ignore],
  {cwd:root,encoding:"utf8"}).trim().split("\n");
 assert.ok(files.length>0);
 assert.deepEqual([single,...files].sort(),expected);
});
