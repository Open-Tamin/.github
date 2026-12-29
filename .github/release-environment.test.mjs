import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {inspect, reconcile, jobRead} from "./release-environment.mjs";

const path="/repos/Open-Tamin/.github/environments/production-opentamin";
const policy=path+"/deployment-branch-policies";
const exact={protected_branches:false,custom_branch_policies:true};
const main={name:"main",type:"branch"};
function estate({mode=null,rows=[],rules=[],lost="",stale="",change=false}={}){
 const writes=[];
 let calls=0;
 const env={id:27471011394,name:"production-opentamin",url:"https://api.github.com"+path,protection_rules:rules,can_admins_bypass:true,updated_at:"2026-11-16T14:33:38Z",deployment_branch_policy:mode};
 async function call(method,target,body){
  if(method==="GET"){
   if(target===path){
    if(++calls===2 && change)env.updated_at="2026-12-01T00:00:00Z";
    return structuredClone(env);
   }
   assert.equal(target,policy+"?per_page=100");
   return {branch_policies:structuredClone(rows),total_count:rows.length};
  }
  writes.push({method,target,body});
  if(method==="PUT"&&stale!==method){
   env.deployment_branch_policy=body.deployment_branch_policy;
   env.protection_rules=[{type:"branch_policy"}];
  }
  if(method==="POST"&&stale!==method)rows.push(body);
  if(lost===method)throw Error("secret-like transport details");
 }
 return {call,env,writes};
}
test("current unrestricted environment is measured without writing or granting release", async()=>{
 const {call,writes}=estate();
 const r=await inspect(call);
 assert.equal(r.state,"unrestricted");
 assert.equal(r.mainOnly,false);
 assert.equal(r.environmentId,27471011394);
 assert.equal(r.scope,"environment-policy");
 assert.equal(Object.hasOwn(r,"releaseAllowed"),false);
 assert.deepEqual(writes,[]);
});
test("only the existing environment and main policy are touched, once",async()=>{
 const {call,writes}=estate();
 assert.equal((await reconcile(call)).mainOnly,true);
 assert.equal((await reconcile(call)).mainOnly,true);
 assert.deepEqual(writes,[
  {method:"PUT",target:path,body:{deployment_branch_policy:exact}},
  {method:"POST",target:policy,body:main}
 ]);
});
test("resume after policy selection and recover lost acknowledgements by re-reading",async()=>{
 const {call,writes}=estate({mode:exact,rules:[{type:"branch_policy"}]});
 assert.equal((await reconcile(call)).mainOnly,true);
 assert.deepEqual(writes.map(w=>w.method),["POST"]);
 for(const lost of ["PUT","POST"]){
  const a=estate({lost});
  assert.equal((await reconcile(a.call)).mainOnly,true);
  assert.equal(a.writes.length,2);
 }
});
test("never replace a protected policy, reviewer, tag, wildcard, other branch, or new environment",async()=>{
 for(const settings of [{change:true},{rules:[{type:"required_reviewers"}]},{rules:[{type:"wait_timer"}]},
    {mode:{protected_branches:true,custom_branch_policies:false}},
    ...[[{name:"main",type:"tag"}],[{name:"*",type:"branch"}],[main,{...main,name:"dev"}],[{name:"main"}]].map(rows=>({mode:exact,rows}))]){
  const a=estate(settings);
  await assert.rejects(reconcile(a.call));
  assert.deepEqual(a.writes,[]);
 }
 for(const key of ["id","name","url","protection_rules","can_admins_bypass","updated_at","deployment_branch_policy"]){
  const a=estate(); delete a.env[key];
  await assert.rejects(reconcile(a.call));assert.equal(a.writes.length,0);
 }
 const a=estate();a.env.id++;
 await assert.rejects(reconcile(a.call));assert.equal(a.writes.length,0);
});
test("no retry of an uncertain write and no approval from partial reads",async()=>{
 for(const stale of ["PUT","POST"]){
  const a=estate({lost:stale,stale});
  await assert.rejects(reconcile(a.call),/unconfirmed/);
  assert.equal(a.writes.filter(w=>w.method===stale).length,1);
 }
 const a=estate({mode:exact,rows:[main]});
 const call=(m,p,b)=>p.includes("?")?{branch_policies:[main],total_count:101}:a.call(m,p,b);
 await assert.rejects(reconcile(call));assert.equal(a.writes.length,0);
});
test("all repository workflows remain observers of environment policy",()=>{
 for(const name of ["check","test","live-preflight"]){
  const f=name==="live-preflight"?"opentamin-live-preflight":"opentamin-controller-"+name;
  const y=readFileSync(new URL("./workflows/"+f+".yml",import.meta.url),"utf8");
  assert.doesNotMatch(y,/--apply|secrets\.|administration:|deployments: write/);
  if(name!=="live-preflight")assert.match(y,/release-environment\*\.mjs/);
  if(name!=="test")assert.match(y,/node \.github\/release-environment\.mjs --observe/);
 }
});
test("a valid selection with unrelated protections is left untouched",async()=>{
 const a=estate({mode:exact,rows:[main],rules:[{type:"required_reviewers"},{type:"branch_policy"}]});
 assert.equal((await reconcile(a.call)).mainOnly,true);
 assert.deepEqual(a.writes,[]);
});
test("a lost read after a change never starts a second update",async()=>{
 const a=estate();
 const call=(method,p,body)=>{
  if(a.writes.length&&method==="GET")throw Error("untrusted response");
  return a.call(method,p,body);
 };
 await assert.rejects(reconcile(call),/PUT unconfirmed/);
 assert.deepEqual(a.writes.map(w=>w.method),["PUT"]);
 assert.equal((await reconcile(a.call)).mainOnly,true);
 assert.deepEqual(a.writes.map(w=>w.method),["PUT","POST"]);
});
test("GitHub jobs read the deployment environment with job-local Actions read access",()=>{
 for (const id of ["controller-check","live-preflight"]){
  const y=readFileSync(new URL("./workflows/opentamin-"+id+".yml",import.meta.url),"utf8");
  assert.match(y,/^permissions:\n  contents: read\n  actions: read$/m);
  assert.match(y,/env:\s+GH_TOKEN: \$\{\{ github.token \}\}\s+run: node \.github\/release-environment\.mjs --observe/);
  assert.doesNotMatch(y,/actions: write|contents: write|secrets: inherit/);
 }
});
test("Actions reader accepts only the two policy reads and denies any other operation",async()=>{
 const a=estate({mode:exact,rows:[main]});
 const read=(m,p)=>jobRead(m,p,a.call);
 assert.equal((await inspect(read)).mainOnly,true);
 for(const method of ["PUT","POST","DELETE","PATCH"])assert.throws(()=>read(method,path));
 assert.throws(()=>read("GET",path+"/secrets"));
 assert.throws(()=>read("GET","/repos/other/name"));
 assert.deepEqual(a.writes,[]);
});
