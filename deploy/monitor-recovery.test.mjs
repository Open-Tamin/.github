import {test} from "node:test";
import assert from "node:assert/strict";
import {admission,recover,plan} from "./monitor-recovery.mjs";
import {CONFIG} from "./opentamin.mjs";
const M=CONFIG.monitor,commit="b".repeat(40),sourceSha="a".repeat(40),account="c".repeat(32);
const names=[M.manualCredential,...Object.values(M.channels).flat()];
const source={worker:M.worker,db:"12345678-1234-1234-1234-123456789012",watched:["other-db"],cron:"17 2 * * *",channels:["bale","telegram"],origin:"https://opentamin-monitor.tcommerce.workers.dev",contractDigest:"digest",state:"bootstrap"};
const env=()=>({GITHUB_ACTIONS:"true",GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main",GITHUB_RUN_ID:"123",RECOVERY_OPERATION:"recover-monitor",RECOVERY_REASON:"recover actual missing bindings",CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:"test-only-token",GH_TOKEN:"test-only-gh-token",...Object.fromEntries(names.map(n=>[n,n.endsWith("_CHAT_ID")?"123456":n==="MONITOR_TOKEN"?"x".repeat(40):"test-only-provider-token"]))});
function fixture({initial=[],failDrill=false,wrongAccount=false,unprotected=false,cron="17 2 * * *"}={}){
 const set=new Set(initial),writes=[],calls=[];let done=false,version="version-before";
 const fn=async(url,opts={})=>{
  const u=new URL(url),p=u.pathname,m=opts.method||"GET";calls.push([m,p]);
  let x;
  if(u.hostname==="api.github.com"){x=p.endsWith("/deployment-branch-policies")?{total_count:1,branch_policies:[{name:unprotected?"*":"main",type:"branch"}]}:{deployment_branch_policy:{custom_branch_policies:!unprotected}};}
  else if(u.hostname!=="api.cloudflare.com"){
   if(p==="/api/build")x={commit};
   else if(p==="/status")x={status:done&&!failDrill?"passing":"unknown",last:done?{started_at:"time",ok:!failDrill}:null};
   else if(p==="/run"&&m==="POST"){done=true;x={ok:!failDrill,started:"time",drill:{telegram:{ok:!failDrill},bale:{ok:!failDrill}}}}
   else throw Error("unexpected monitor route");
  }else{
   let r;
   if(p.endsWith("/zones"))r=[{name:"opentamin.com",account:{id:wrongAccount?"wrong":account}}];
   else if(p.endsWith("/database/"+source.db))r={uuid:source.db,name:M.database};
   else if(p.endsWith("/settings"))r={bindings:[{name:"MONITOR_DB",type:"d1",id:source.db},{name:"MONITOR_DB_ID",text:source.db},{name:"MONITOR_WATCHED_DB_IDS",text:"other-db"},{name:"MONITOR_ROUTES",text:"telegram,bale"},{name:"RUNNER",type:"durable_object_namespace"},{name:"BROWSER",type:"browser"},{name:"BUILD_COMMIT",text:commit}]};
   else if(p.endsWith("/deployments"))r={deployments:[{id:"deployment-"+version,versions:[{version_id:version,percentage:100}]}]};
   else if(p.endsWith("/schedules"))r={schedules:[{cron}]};
   else if(p.endsWith("/secrets")&&m==="GET")r=[...set].map(name=>({name}));
   else if(p.endsWith("/secrets")&&m==="PUT"){const b=JSON.parse(opts.body);assert.ok(!set.has(b.name));set.add(b.name);writes.push(b.name);version="version-after";r={name:b.name}}
   else throw Error("unexpected Cloudflare route "+p);
   x={success:true,result:r};
  }
  return new Response(JSON.stringify(x),{status:200});
 };
 return {fn,writes,calls,set};
}
const args=(f,e=env())=>({source,sourceSha,env:e,fetcher:f.fn});
test("zero effects until all provider credentials and owner scope pass",async()=>{
 const f=fixture(),e=env();delete e.BALE_BOT_TOKEN;
 await assert.rejects(()=>plan(args(f,e)),/BALE_BOT_TOKEN/);
 assert.equal(f.writes.length,0);assert.ok(f.calls.every(c=>c[0]==="GET"));
});
test("cross-account scope is refused even when secrets exist",async()=>{
 const f=fixture({wrongAccount:true});await assert.rejects(()=>plan(args(f)),/ownership/);assert.equal(f.writes.length,0);
});
test("existing monitor bindings preserved; missing bindings added and real drill proven",async()=>{
 const f=fixture({initial:["TELEGRAM_BOT_TOKEN"]}),a=args(f),p=await plan(a),records=[];
 const v=await recover({...a,receipt:p,record:x=>records.push(JSON.stringify(x))});
 assert.equal(v.phase,"verified");assert.equal(f.writes.length,names.length-1);assert.ok(!f.writes.includes("TELEGRAM_BOT_TOKEN"));
 assert.ok(records.some(x=>x.includes("drill-intent")));assert.ok(!records.join("").includes("test-only-token"));
});
test("a changed scope/secret inventory invalidates the pre-effect receipt",async()=>{
 const f=fixture(),a=args(f),p=await plan(a);f.set.add("TELEGRAM_BOT_TOKEN");
 await assert.rejects(()=>recover({...a,receipt:p}),/state changed/);assert.equal(f.writes.length,0);
});
test("failed real drill cannot report recovery; retries do not rotate existing bindings",async()=>{
 const f=fixture({failDrill:true}),a=args(f),p=await plan(a),records=[];
 await assert.rejects(()=>recover({...a,receipt:p,record:x=>records.push(JSON.stringify(x))}),/drill did not pass/);
 assert.ok(records.at(-1).includes('"phase":"failed"'));assert.equal(f.writes.length,names.length);
 const p2=await plan(a);assert.deepEqual(p2.verdict.missing,[]);
 await assert.rejects(()=>recover({...a,receipt:p2}),/drill did not pass/);assert.equal(f.writes.length,names.length);
});
test("normal release and feature refs cannot use the recovery operation",async()=>{
 const f=fixture(),e=env();e.RECOVERY_OPERATION="release";await assert.rejects(()=>plan(args(f,e)),/authority/);
 e.RECOVERY_OPERATION="recover-monitor";e.GITHUB_REF="refs/heads/feature";await assert.rejects(()=>plan(args(f,e)),/authority/);
 assert.equal(f.writes.length,0);
});

test("unprotected production environment or changed schedule cannot write a secret",async()=>{
 for(const f of [fixture({unprotected:true}),fixture({cron:"* * * * *"})]){
  await assert.rejects(()=>plan(args(f)),/inventory incomplete/);
  assert.equal(f.writes.length,0);
 }
});
