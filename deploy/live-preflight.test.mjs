import {test} from "node:test";
import assert from "node:assert/strict";
import {inspectEstate,settledAudit} from "./live-preflight.mjs";
import {CONFIG} from "./opentamin.mjs";
import {releaseWorkers,releaseDatabases} from "./release-workers.mjs";
import {RELEASE,readFixture} from "./release-fixture.mjs";
const workers=releaseWorkers(RELEASE,readFixture),release={workers,databases:releaseDatabases(RELEASE,workers)};
const old="b".repeat(40),account="c".repeat(32),version="12345678-1234-1234-1234-123456789012";
const secret="fixture-private-value",env={GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main"};
const json=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers:{"content-type":"application/json"}});
function fixture({exposed=false,healthUnavailable=false,missingZone=false,unreadableWorker=false,missingVideoBinding=false,customerEntryReady=false,sessionBinding=false}={}){
 const calls=[];
 const fetcher=async(url,opts)=>{
  calls.push({url,method:opts.method});assert.equal(opts.method,"GET");
  const u=new URL(url),p=u.pathname;
  assert.notEqual(u.hostname,"api.github.com");
  if(u.hostname==="api.cloudflare.com"){
   let result;
   if(p.endsWith("/workers/scripts"))result=[...workers.map(w=>w.name),...CONFIG.protectedSurfaces.map(s=>s.worker)].map(id=>({id}));
   else if(p.endsWith("/d1/database"))result=[{name:u.searchParams.get("name")}];
   else if(p.includes("/r2/buckets/"))result={name:p.split("/").at(-1)};
   else if(p.endsWith("/zones"))result=missingZone?[]:[{id:"d".repeat(32),name:"opentamin.com",account:{id:account}}];
   else if(p.endsWith("/workers/routes"))result=CONFIG.protectedSurfaces.map(s=>({pattern:s.route,script:s.worker}));
   else if(p.endsWith("/settings"))result={bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:old}]};
   else if(p.endsWith("/deployments"))result={deployments:[{id:"fixture-deployment",versions:[{version_id:version,percentage:100}]}]};
   else if(p.endsWith("/versions/"+version))result={id:version,annotations:{"workers/commit_sha":old},resources:{bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:old}]}};
   else if(p.endsWith("/secrets")){
    if(unreadableWorker&&p.endsWith("/opentamin-monitor/secrets"))return json({},403);
    result=p.endsWith("/opentamin-web/secrets")?[...(!missingVideoBinding?[{name:"KISH_VIDEO_PASSWORD"}]:[]),{name:"UNRELATED_SECRET_NAME"},...(sessionBinding?[{name:"SIGN_IN_SESSION_KEY"}]:[])]:[];
   }else throw Error("unexpected cloud route");
   return json({success:true,result});
  }
  if(p==="/api/build")return json({commit:old,services:{messages:{commit:old},delivery:{commit:old},"kish-review":{commit:old}},private_untrusted:secret});
  if(p==="/api/health"){if(healthUnavailable)throw Error("network unavailable");return json({ok:false},503);}
  if(p===CONFIG.customer_acceptance.anonymous_entry.path)return new Response(customerEntryReady?'<form action="/workspace/sign-in/link"><input type="email"></form>':"unavailable",{status:customerEntryReady?401:503,headers:{"content-type":"text/html"}});
  const kish=CONFIG.protectedSurfaces.find(s=>s.id==="kish").anonymous;
  if(p===kish.path)return new Response('<input name="password">',{status:kish.status,headers:{"content-type":"text/html"}});
  if(p==="/kish/assets/client.js")return new Response("",{status:exposed?200:403});
  throw Error("unexpected route");
 };
 const cloudflare={account,get:async path=>{const r=await fetcher("https://api.cloudflare.com/client/v4"+path,{method:"GET"});if(!r.ok)throw Error("unavailable");return r.json();}};
 return {calls,fetcher,cloudflare};
}
test("audit never asserts release authority even with a complete estate; no cross-repo credential or source reads",async()=>{
 const {calls,fetcher,cloudflare}=fixture();
 const report=await inspectEstate({env,release,fetcher,cloudflare});
 assert.equal(report.estateOk,true,JSON.stringify(report.reasons));
 assert.equal(report.publicOk,false);
 assert.ok(report.publicReasons.includes("production monitor is not healthy"));
 assert.equal(report.releaseAllowed,false);
 assert.deepEqual(report.releaseBlockers,[]);
 assert.deepEqual(report.checks.rollback,{status:"read",ok:true,reconciled:true});
 assert.equal(CONFIG.release_execution.automatic_mutation,false);
 assert.equal(report.checks.runtimeSecrets.authority,"reviewed-source-contract-projection");
 assert.ok(calls.every(c=>c.method==="GET"));
 for(const value of [secret,account,"UNRELATED_SECRET_NAME"])assert.equal(JSON.stringify(report).includes(value),false);
});
test("the audit reports the observed scope without setting any global release state",async()=>{
 const f=fixture({customerEntryReady:true,sessionBinding:true});
 const fetcher=(url,opts)=>new URL(url).pathname==="/api/health"?json({ok:true}):f.fetcher(url,opts);
 for(const cloudflare of [undefined,f.cloudflare]){
  const report=await inspectEstate({env,fetcher,cloudflare,release,expectedSourceCommit:old});
  assert.equal(report.publicOk,true);
  assert.equal(report.estateOk,!!cloudflare);
  assert.deepEqual(report.releaseBlockers,[]);
  assert.equal(report.releaseAllowed,false);
  assert.equal(report.customerReady,false);
  assert.equal(report.checks.rollback.status,cloudflare?"read":"not-observed");
  assert.equal(report.checks.releaseAuthority.status,"not-observed");
  assert.equal(report.checks.drills.status,"not-observed");
  assert.doesNotMatch(JSON.stringify(report),/NATIVE_RELEASE_AUTHORITY_UNVERIFIED|all drills not verified/);
 }
 for(const k of ["state","reason_code","required_next"])assert.equal(Object.hasOwn(CONFIG.release_execution,k),false,k);
});
test("unavailable rollback observation is distinct from a conflicting deployment",async()=>{
 const f=fixture(),get=f.cloudflare.get;
 for(const missing of [true,false]){
  const cloudflare={...f.cloudflare,get:async path=>{
   if(path.endsWith("/versions/"+version)){
    if(missing)throw Error(secret);
    const r=await get(path);
    r.result.annotations["workers/commit_sha"]=r.result.resources.bindings[0].text="f".repeat(40);
    return r;
   }
   return get(path);
  }};
  const report=await inspectEstate({env,fetcher:f.fetcher,cloudflare,release});
  assert.equal(report.estateOk,false);
  assert.equal(report.releaseAllowed,false);
  assert.equal(report.checks.rollback.status,missing?"unavailable":"read");
  assert.deepEqual(report.releaseBlockers,missing?[]:["ROLLBACK_INVENTORY_MISMATCH"]);
  assert.ok(!JSON.stringify(report).includes(secret));
 }
});
test("public CI has no private capability requirement and reports independent exposure",async()=>{
 const {calls,fetcher}=fixture({exposed:true,healthUnavailable:true});
 const report=await inspectEstate({env:{GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main"},fetcher});
 assert.equal(report.estateOk,false);assert.equal(report.releaseAllowed,false);
 assert.equal(report.checks.capabilities.ownerCloudflareRead,false);
 assert.equal(report.checks.inventory.status,"not-observed");
 assert.equal(report.publicOk,false);
 assert.ok(report.publicReasons.includes("production monitor is not healthy"));
 assert.equal(report.checks.bindings.status,"not-observed");
 assert.equal(report.checks.runtimeSecrets.rows[0].live,null);
 assert.equal(report.checks.runtimeSecrets.rows[0].liveInventory,"not-observed");
 assert.ok(!report.reasons.some(r=>/rollback|secret inventory|zone resources/.test(r)));
 assert.ok(report.reasons.includes("protected surface kish asset kish-js-unauth not denied as declared"));
 assert.ok(report.reasons.includes("existing monitor health is not readable; unknown scope cannot be adopted"));
 assert.ok(calls.every(c=>(new URL(c.url).origin===CONFIG.origin||/^https:\/\/opentamin-(monitor|backup|backup-signer)\.tcommerce\.workers\.dev\/api\/build$/.test(c.url))));
});
test("existing runtime binding is observed without protected secret material; no production authority",async()=>{
 const {fetcher,cloudflare}=fixture({unreadableWorker:true});
 const report=await inspectEstate({env,release,fetcher,cloudflare});
 assert.equal(report.releaseAllowed,false);
 assert.equal(report.checks.runtimeSecrets.rows.find(x=>x.name==="KISH_VIDEO_PASSWORD").live,true);
 assert.equal(report.checks.bindings.workers["opentamin-monitor"].status,"unavailable");
 assert.equal("supplied" in report.checks.runtimeSecrets.rows[0],false);
 const m=fixture({missingVideoBinding:true});
 const missing=await inspectEstate({env,release,fetcher:m.fetcher,cloudflare:m.cloudflare});
 assert.equal(missing.estateOk,false);assert.ok(missing.reasons.includes("required existing Worker binding absent KISH_VIDEO_PASSWORD"));
});
test("wrong zone and exposed asset are independent; non-owner ref makes no requests",async()=>{
 const {fetcher,calls,cloudflare}=fixture({exposed:true,missingZone:true});
 const report=await inspectEstate({env,release,fetcher,cloudflare});
 assert.equal(report.estateOk,false);
 assert.ok(report.reasons.includes("Cloudflare Worker/D1/R2/zone resources not verified as OpenTamin-owned"));
 assert.ok(report.reasons.includes("protected surface kish asset kish-js-unauth not denied as declared"));
 const n=calls.length;
 const denied=await inspectEstate({env:{...env,GITHUB_REF:"refs/heads/feature"},fetcher});
 assert.equal(denied.releaseAllowed,false);assert.equal(calls.length,n);
});

test("read-only workflow has no production runtime secret injection or obsolete binding requirements",async()=>{
 const {readFileSync}=await import("node:fs");
 const yaml=readFileSync(new URL("../.github/workflows/opentamin-live-preflight.yml",import.meta.url),"utf8");
 assert.deepEqual(CONFIG.audit,{ci:"public-readback",inventory:"owner-authenticated-cloudflare-api",release_authority:false});
 assert.equal(Object.hasOwn(CONFIG,"audit_secret_names"),false);
 assert.doesNotMatch(yaml,/secrets\.|environment: production-opentamin/);
 assert.deepEqual(CONFIG.runtime_secret_observation.bindings,[{worker:"opentamin-web",name:"KISH_VIDEO_PASSWORD"}]);
 assert.doesNotMatch(yaml,/secrets\.(?:OPS_NOTIFY_TO|KISH_ACCESS_PASSWORD|KISH_SESSION_SECRET|KISH_VIDEO_PASSWORD)/);
 assert.equal(CONFIG.release_execution.automatic_mutation,false);
});

test("the audit reads the live site every day, not the code of a merge",async()=>{
 const {readFileSync}=await import("node:fs");
 const yaml=readFileSync(new URL("../.github/workflows/opentamin-live-preflight.yml",import.meta.url),"utf8");
 assert.doesNotMatch(yaml,/^  push:/m,"a merge here changes no live Worker");
 assert.match(yaml,/^  schedule:\n    - cron: "/m);assert.match(yaml,/^  workflow_dispatch:/m);
});

test("a release in flight is read again; a revision that stays mixed, or any other finding, is red",async()=>{
 const mixed="public Worker revisions are inconsistent or unavailable",run=async(answers,o)=>{
  let n=0;const waits=[];
  const report=await settledAudit(async()=>{const publicReasons=answers[Math.min(n++,answers.length-1)];return {publicReasons,publicOk:!publicReasons.length};},{tries:3,waitMs:7,sleep:async ms=>{waits.push(ms);},...o});
  return {ok:report.publicOk,readings:report.readings,waits};
 };
 assert.deepEqual(await run([[]]),{ok:true,readings:1,waits:[]});
 assert.deepEqual(await run([[mixed],["production monitor is not healthy"],[]]),{ok:true,readings:3,waits:[7,7]});
 assert.deepEqual(await run([[mixed]]),{ok:false,readings:3,waits:[7,7]});
 assert.deepEqual(await run([[mixed,"protected surface kish entry not proven as required password form"]]),{ok:false,readings:1,waits:[]});
 // one read that failed on the way through does not end the wait; the same finding twice running does
 assert.deepEqual(await run([[mixed],["cannot be read"],[]]),{ok:true,readings:3,waits:[7,7]});
 assert.deepEqual(await run([[mixed],["cannot be read"],["cannot be read"],[]],{tries:9}),{ok:false,readings:3,waits:[7,7]});
});

test("healthy public audit does not manufacture private estate proof or release authority",async()=>{
 const f=fixture();
 const report=await inspectEstate({env,release,fetcher:async(url,opts)=>new URL(url).pathname==="/api/health"?json({ok:true}):f.fetcher(url,opts)});
 assert.equal(report.publicOk,true);assert.equal(report.estateOk,false);assert.equal(report.releaseAllowed,false);
 assert.equal(report.checks.inventory.status,"not-observed");assert.ok(f.calls.every(c=>(new URL(c.url).origin===CONFIG.origin||/^https:\/\/opentamin-(monitor|backup|backup-signer)\.tcommerce\.workers\.dev\/api\/build$/.test(c.url))));
});

test("mixed public revisions are observable without exposing arbitrary response data",async()=>{
 const f=fixture();
 const report=await inspectEstate({env,release,fetcher:(url,opts)=>url===CONFIG.monitorOrigin+"/api/build"?json({commit:secret}):f.fetcher(url,opts)});
 assert.equal(report.estateOk,false);
 assert.equal(report.checks.identity.unified,false);
 assert.ok(report.releaseBlockers.includes("WORKER_RELEASE_IDENTITY_UNVERIFIED"));
 assert.ok(!JSON.stringify(report).includes(secret));
});

test("healthy monitor cannot mask mixed release in public CI",async()=>{
 const f=fixture();
 const fetcher=(url,opts)=>{
  if(url===CONFIG.monitorOrigin+"/api/build")return json({commit:"a".repeat(40)});
  if(url===CONFIG.origin+"/api/health")return json({ok:true});
  return f.fetcher(url,opts);
 };
 const report=await inspectEstate({env,release,fetcher,cloudflare:f.cloudflare});
 assert.equal(report.publicOk,false);
 assert.equal(report.estateOk,false);
 assert.ok(report.publicReasons.includes("public Worker revisions are inconsistent or unavailable"));
 assert.ok(report.reasons.includes("existing production rollback inventory is not reconciled"));
});

test("customer commissioning never accepts an old or mixed release or substitutes public login for authenticated evidence",async()=>{
 const f=fixture({customerEntryReady:true,sessionBinding:true});
 const matching=await inspectEstate({env,release,fetcher:f.fetcher,cloudflare:f.cloudflare,expectedSourceCommit:old});
 const c=matching.checks.customerCommissioning;
 assert.equal(c.exactSourceMatch,true);assert.equal(c.anonymousEntryOk,true);assert.equal(c.bindingPresent,true);assert.equal(matching.customerReady,false);assert.deepEqual(c.blockers,["AUTHENTICATED_ACCEPTANCE_UNOBSERVED"]);
 const stale=await inspectEstate({env,release,fetcher:f.fetcher,cloudflare:f.cloudflare,expectedSourceCommit:"a".repeat(40)});
 assert.ok(stale.checks.customerCommissioning.blockers.includes("CANONICAL_SOURCE_NOT_LIVE"));assert.equal(stale.customerReady,false);
 const missing=fixture();const m=await inspectEstate({env,release,fetcher:missing.fetcher,cloudflare:missing.cloudflare});
 assert.ok(m.checks.customerCommissioning.blockers.includes("CANONICAL_SOURCE_UNOBSERVED"));assert.ok(m.checks.customerCommissioning.blockers.includes("SESSION_BINDING_ABSENT"));assert.ok(m.checks.customerCommissioning.blockers.includes("PASSWORDLESS_ENTRY_UNVERIFIED"));assert.equal(m.customerReady,false);
 assert.ok(f.calls.every(c=>c.method==="GET"));assert.equal(JSON.stringify(m).includes(secret),false);
});
