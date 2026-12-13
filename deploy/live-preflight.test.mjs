import {test} from "node:test";
import assert from "node:assert/strict";
import {inspectEstate} from "./live-preflight.mjs";
import {CONFIG} from "./opentamin.mjs";
const old="b".repeat(40),account="c".repeat(32),version="12345678-1234-1234-1234-123456789012";
const secret="fixture-private-value",env={GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main",CLOUDFLARE_API_TOKEN:secret,CLOUDFLARE_ACCOUNT_ID:account};
const json=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers:{"content-type":"application/json"}});
function fixture({exposed=false,healthUnavailable=false,missingZone=false,unreadableWorker=false,missingVideoBinding=false}={}){
 const calls=[];
 const fetcher=async(url,opts)=>{
  calls.push({url,method:opts.method});assert.equal(opts.method,"GET");
  const u=new URL(url),p=u.pathname;
  assert.notEqual(u.hostname,"api.github.com");
  if(u.hostname==="api.cloudflare.com"){
   let result;
   if(p.endsWith("/workers/scripts"))result=[...CONFIG.workers,...CONFIG.protectedSurfaces.map(s=>s.worker)].map(id=>({id}));
   else if(p.endsWith("/d1/database"))result=[{name:"opentamin-web"},{name:"opentamin-monitor"}];
   else if(p.endsWith("/r2/buckets"))result={buckets:[{name:"opentamin-backups"},{name:"opentamin-kish-media"}]};
   else if(p.endsWith("/zones"))result=missingZone?[]:[{id:"d".repeat(32),name:"opentamin.com",account:{id:account}}];
   else if(p.endsWith("/workers/routes"))result=CONFIG.protectedSurfaces.map(s=>({pattern:s.route,script:s.worker}));
   else if(p.endsWith("/settings"))result={bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:old}]};
   else if(p.endsWith("/deployments"))result={deployments:[{versions:[{version_id:version,percentage:100}]}]};
   else if(p.endsWith("/secrets")){
    if(unreadableWorker&&p.endsWith("/opentamin-monitor/secrets"))return json({},403);
    result=p.endsWith("/opentamin-web/secrets")?[...(!missingVideoBinding?[{name:"KISH_VIDEO_PASSWORD"}]:[]),{name:"UNRELATED_SECRET_NAME"}]:[];
   }else throw Error("unexpected cloud route");
   return json({success:true,result});
  }
  if(p==="/api/build")return json({commit:old,private_untrusted:secret});
  if(p==="/api/health"){if(healthUnavailable)throw Error("network unavailable");return json({ok:false},503);}
  if(p==="/kish/")return new Response('<input name="password">',{headers:{"content-type":"text/html"}});
  if(p==="/kish/assets/client.js")return new Response("",{status:exposed?200:403});
  throw Error("unexpected route");
 };
 return {calls,fetcher};
}
test("audit never asserts release authority even with a complete estate; no cross-repo credential or source reads",async()=>{
 const {calls,fetcher}=fixture();
 const report=await inspectEstate({env,fetcher});
 assert.equal(report.estateOk,true,JSON.stringify(report.reasons));
 assert.equal(report.releaseAllowed,false);
 assert.ok(report.releaseBlockers.includes("SEALED_BUILD_EXECUTOR_UNVERIFIED"));
 assert.equal(CONFIG.release_execution.automatic_mutation,false);
 assert.equal(report.checks.runtimeSecrets.authority,"reviewed-source-contract-projection");
 assert.ok(calls.every(c=>c.method==="GET"));
 for(const value of [secret,account,"UNRELATED_SECRET_NAME"])assert.equal(JSON.stringify(report).includes(value),false);
});
test("all missing audit capabilities and independent live exposure are reported",async()=>{
 const {calls,fetcher}=fixture({exposed:true,healthUnavailable:true});
 const report=await inspectEstate({env:{GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main"},fetcher});
 assert.equal(report.estateOk,false);assert.equal(report.releaseAllowed,false);
 for(const k of ["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"])assert.ok(report.reasons.includes("missing read-only audit capability "+k));
 assert.ok(report.reasons.includes("Worker secret inventory unavailable opentamin-web"));
 assert.ok(report.reasons.includes("protected surface kish asset kish-js-unauth not denied as declared"));
 assert.ok(report.reasons.includes("existing monitor health is not readable; unknown scope cannot be adopted"));
 assert.ok(calls.every(c=>c.url.startsWith(CONFIG.origin)));
});
test("existing runtime binding is observed without protected secret material; no production authority",async()=>{
 const {fetcher}=fixture({unreadableWorker:true});
 const report=await inspectEstate({env,fetcher});
 assert.equal(report.releaseAllowed,false);
 assert.equal(report.checks.runtimeSecrets.rows.find(x=>x.name==="KISH_VIDEO_PASSWORD").live,true);
 assert.equal(report.checks.bindings.workers["opentamin-monitor"].status,"unavailable");
 assert.equal("supplied" in report.checks.runtimeSecrets.rows[0],false);
 const missing=await inspectEstate({env,fetcher:fixture({missingVideoBinding:true}).fetcher});
 assert.equal(missing.estateOk,false);assert.ok(missing.reasons.includes("required existing Worker binding absent KISH_VIDEO_PASSWORD"));
});
test("wrong zone and exposed asset are independent; non-owner ref makes no requests",async()=>{
 const {fetcher,calls}=fixture({exposed:true,missingZone:true});
 const report=await inspectEstate({env,fetcher});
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
 assert.deepEqual(CONFIG.audit_secret_names,["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);
 assert.deepEqual(CONFIG.runtime_secret_observation.bindings,[{worker:"opentamin-web",name:"KISH_VIDEO_PASSWORD"}]);
 assert.doesNotMatch(yaml,/secrets\.(?:OPS_NOTIFY_TO|KISH_ACCESS_PASSWORD|KISH_SESSION_SECRET|KISH_VIDEO_PASSWORD)/);
 assert.equal(CONFIG.release_execution.automatic_mutation,false);
});
