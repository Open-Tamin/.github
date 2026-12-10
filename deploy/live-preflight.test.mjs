import {test} from "node:test";
import assert from "node:assert/strict";
import {inspectPrerequisites,requiredSecretVerdict} from "./live-preflight.mjs";
import {CONFIG} from "./opentamin.mjs";
const sha="a".repeat(40),old="b".repeat(40),account="c".repeat(32),version="12345678-1234-1234-1234-123456789012";
const secret="fixture-private-value",env={GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main",GH_PAT:secret,CLOUDFLARE_API_TOKEN:secret,CLOUDFLARE_ACCOUNT_ID:account,OPS_NOTIFY_TO:secret,KISH_ACCESS_PASSWORD:secret,KISH_SESSION_SECRET:secret};
const release={project:CONFIG.project,state:"adopting",deployer:{repository:CONFIG.owner,environment:CONFIG.environment},workers:CONFIG.wranglers.map(wrangler=>({wrangler})),secrets:[{name:"KISH_ACCESS_PASSWORD",wrangler:"wrangler.toml"},{name:"KISH_SESSION_SECRET",wrangler:"wrangler.toml"},{name:"KISH_VIDEO_PASSWORD",wrangler:"wrangler.toml"}]};
const requested={schema:"opentamin.release-request.v1",source_sha:sha,operation:"adopt-existing",reason:"Reviewed recovery of existing estate"};
const json=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers:{"content-type":"application/json"}});
function fixture({video=true,forbidden=false,exposed=false,healthUnavailable=false,missingZone=false}={}){
 const calls=[];
 const fetcher=async(url,opts)=>{
  calls.push({url,method:opts.method});assert.equal(opts.method,"GET");
  const u=new URL(url),p=u.pathname;
  if(u.hostname==="api.github.com"){
   if(forbidden)return json({},403);
   if(p.endsWith("/git/ref/heads/main"))return json({ref:"refs/heads/main",object:{type:"commit",sha}});
   if(p.endsWith("/pulls"))return json([{number:34,state:"closed",merged_at:"2026-12-10",merge_commit_sha:sha,base:{ref:"main",repo:{full_name:CONFIG.source}}}]);
   if(p.endsWith("/contents/release.json")){assert.equal(u.searchParams.get("ref"),sha);return json(release);}
  }
  if(u.hostname==="api.cloudflare.com"){
   let result;
   if(p.endsWith("/workers/scripts"))result=[...CONFIG.workers,...CONFIG.protectedSurfaces.map(s=>s.worker)].map(id=>({id}));
   else if(p.endsWith("/d1/database"))result=[{name:"opentamin-web"},{name:"opentamin-monitor"}];
   else if(p.endsWith("/r2/buckets"))result={buckets:[{name:"opentamin-backups"},{name:"opentamin-kish-media"}]};
   else if(p.endsWith("/zones"))result=missingZone?[]:[{id:"d".repeat(32),name:"opentamin.com",account:{id:account}}];
   else if(p.endsWith("/workers/routes"))result=CONFIG.protectedSurfaces.map(s=>({pattern:s.route,script:s.worker}));
   else if(p.endsWith("/settings"))result={bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:old}]};
   else if(p.endsWith("/deployments"))result={deployments:[{versions:[{version_id:version,percentage:100}]}]};
   else if(p.endsWith("/secrets"))result=video&&p.endsWith("/opentamin-web/secrets")?[{name:"KISH_VIDEO_PASSWORD"}]:[];
   else throw Error("unexpected cloud route");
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
test("all absent protected inputs are reported together while public read-only checks still run",async()=>{
 const {calls,fetcher}=fixture();
 const report=await inspectPrerequisites({env:{GITHUB_REPOSITORY:CONFIG.owner,GITHUB_REF:"refs/heads/main"},requested,fetcher});
 assert.equal(report.allowed,false);
 for(const k of ["GH_PAT","CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID","OPS_NOTIFY_TO"])assert.ok(report.reasons.includes("missing protected release capability "+k));
 assert.equal(report.checks.live.health.status,503);
 assert.ok(calls.every(c=>c.url.startsWith(CONFIG.origin)));
 assert.equal(JSON.stringify(report).includes(secret),false);
});
test("adopting recovery admits only with matching source, scoped cloud, rollback and all secret bindings",async()=>{
 const {calls,fetcher}=fixture();
 const report=await inspectPrerequisites({env,requested,fetcher});
 assert.equal(report.allowed,true,JSON.stringify(report.reasons));
 assert.equal(report.stage,"pre-build-only");
 assert.equal(report.checks.source.sha,sha);
 assert.equal(report.checks.requiredSecrets.rows.find(x=>x.name==="KISH_VIDEO_PASSWORD").live,true);
 assert.ok(calls.every(c=>c.method==="GET"));
 assert.equal(JSON.stringify(report).includes(secret),false);
 assert.equal(JSON.stringify(report).includes(account),false);
});
test("missing Worker secret, mismatched reviewed SHA and denied source are independent blockers",async()=>{
 for(const [request,opts,reason] of [[requested,{video:false},"required Worker secret unavailable KISH_VIDEO_PASSWORD"],[{...requested,source_sha:old},{},"release intent unavailable or invalid"],[requested,{forbidden:true},"source proof unavailable"]]){
  const {fetcher}=fixture(opts);
  const report=await inspectPrerequisites({env,requested:request,fetcher});
  assert.equal(report.allowed,false);assert.ok(report.reasons.includes(reason),JSON.stringify(report.reasons));assert.equal(report.checks.inventory.ok,true);
 }
});
test("unknown secret mapping and non-owner ref deny without leakage",async()=>{
 assert.equal(requiredSecretVerdict({...release,secrets:[{name:"UNKNOWN",wrangler:"wrangler.toml"}]},env,{}).status,"invalid-contract");
 const {calls,fetcher}=fixture();
 const report=await inspectPrerequisites({env:{...env,GITHUB_REF:"refs/heads/feature"},requested,fetcher});
 assert.equal(report.allowed,false);assert.equal(calls.length,0);
});

test("stale intent preserves source and contract while missing Worker secret remains independently denied",async()=>{
 const {fetcher}=fixture({video:false});
 const report=await inspectPrerequisites({env,requested:{...requested,source_sha:old},fetcher});
 assert.equal(report.allowed,false);
 assert.equal(report.checks.source.sha,sha);
 assert.equal(report.checks.contract.status,"read");
 assert.ok(report.reasons.includes("release intent unavailable or invalid"));
 assert.ok(report.reasons.includes("required Worker secret unavailable KISH_VIDEO_PASSWORD"));
});
test("missing GitHub authority cannot mask independently observed exposure, ownership or unavailable health",async()=>{
 const {fetcher}=fixture({exposed:true,healthUnavailable:true,missingZone:true});
 const report=await inspectPrerequisites({env:{...env,GH_PAT:""},requested,fetcher});
 assert.equal(report.allowed,false);
 assert.equal(report.checks.live.protected.kish.assets["kish-js-unauth"],200);
 assert.ok(report.reasons.includes("protected surface kish asset kish-js-unauth not denied as declared"));
 assert.ok(report.reasons.includes("Cloudflare Worker/D1/R2/zone resources not verified as OpenTamin-owned"));
 assert.ok(report.reasons.includes("existing monitor health is not readable; unknown scope cannot be adopted"));
});
