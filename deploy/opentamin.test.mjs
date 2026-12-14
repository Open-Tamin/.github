import {test} from "node:test";
import assert from "node:assert/strict";
import {smoke,CONFIG,inspectLive,estateProblems,rollbackProblems} from "./opentamin.mjs";
import {inspectCloudflare} from "./inventory.mjs";
const sha="a".repeat(40);
function mocked(url){
 const path=new URL(url).pathname;
 if(path==="/api/build")return new Response(JSON.stringify({commit:sha,services:{messages:{commit:sha},delivery:{commit:sha}}}),{status:200,headers:{"content-type":"application/json"}});
 if(path==="/api/health")return new Response(JSON.stringify({ok:true}),{status:200,headers:{"content-type":"application/json"}});
 if(path==="/kish/")return new Response('<form><input name="password"></form>',{status:200,headers:{"content-type":"text/html; charset=utf-8"}});
 if(path==="/kish/assets/client.js")return new Response("Denied",{status:403});
 if(path==="/")return new Response("Landing",{status:200});
 if(path.startsWith("/fonts/"))return new Response("font",{status:200,headers:{"content-type":"font/ttf"}});
 return new Response("missing",{status:404});
}
test("post-production smoke binds all seven routes to exact tested SHA",async()=>{
 const doc=await smoke(sha,mocked);
 assert.equal(doc.identity.unified,true);
 assert.equal(Object.keys(doc.responses).length,7);
 assert.equal(doc.responses["kish-unauth"].status,200);
});
test("smoke denies an unverifiable build",async()=>{
 await assert.rejects(()=>smoke("b".repeat(40),mocked),/T=0 DENIED/);
});
test("read-only inventory includes build, health and denied Kish before any write",async()=>{
 const x=await inspectLive(mocked);
 assert.equal(x.health.json.ok,true);
 assert.equal(x.protected.kish.entry.status,200);
});

test("only read-only Cloudflare list operations can establish an owner resource receipt",async()=>{
 const account="a".repeat(32),calls=[];
 const mock=async(url,options)=>{
  calls.push({url,method:options.method});
  const path=new URL(url).pathname;
  let result;
  if(path.endsWith("/workers/scripts"))result=[...CONFIG.workers,...CONFIG.protectedSurfaces.map(s=>s.worker)].map(id=>({id}));
  else if(path.endsWith("/d1/database"))result=[{name:new URL(url).searchParams.get("name")}];
  else if(path.includes("/r2/buckets/"))result={name:path.split("/").at(-1)};
  else if(path.endsWith("/zones"))result=[{id:"b".repeat(32),name:"opentamin.com",account:{id:account}}];
  else if(path.endsWith("/workers/routes"))result=CONFIG.protectedSurfaces.map(s=>({pattern:s.route,script:s.worker}));
  else throw Error("Unexpected inventory endpoint");
  return new Response(JSON.stringify({success:true,result}),{status:200,headers:{"content-type":"application/json"}});
 };
 const proof=await inspectCloudflare({account,get:async path=>(await mock("https://api.cloudflare.com/client/v4"+path,{method:"GET"})).json()});
 assert.equal(proof.ok,true);
 assert.equal(proof.accountVerified,true);
 assert.equal(calls.length,7);
 assert.ok(calls.some(c=>c.url.endsWith("/r2/buckets/opentamin-backups")));
 assert.ok(calls.some(c=>c.url.endsWith("/r2/buckets/opentamin-kish-media")));
 assert.ok(calls.every(c=>!c.url.endsWith("/r2/buckets")));
 assert.ok(calls.every(x=>x.method==="GET"));
 assert.equal(JSON.stringify(proof).includes("test-token"),false);
});
test("missing or cross-account Cloudflare inventory is a constitutional denial",async()=>{
 await assert.rejects(()=>inspectCloudflare({account:"wrong"}),/T=0 DENIED/);
 const account="a".repeat(32);
 const mock=async()=>new Response(JSON.stringify({success:true,result:[]}),{status:200});
 const verdict=await inspectCloudflare({account,get:async path=>(await mock("https://api.cloudflare.com/client/v4"+path,{method:"GET"})).json()});
 assert.equal(verdict.ok,false);
 assert.ok(verdict.missing.workers.length>0);
});


test("estate protection independently denies exposed assets, missing form and route drift",()=>{
 const live={build:{status:200,json:{commit:sha}},health:{status:503,json:{ok:false}},protected:{kish:{entry:{status:200,contentType:"text/html",hasPasswordInput:true},assets:{"kish-js-unauth":{status:403}}}}};
 const inventory={ok:true,accountVerified:true,routeMatched:{kish:true}};
 assert.deepEqual(estateProblems({live,inventory}),[]);
 live.protected.kish.assets["kish-js-unauth"].status=200;
 assert.ok(estateProblems({live,inventory}).some(x=>x.includes("asset")));
 assert.ok(estateProblems({live,inventory:undefined}).some(x=>x.includes("ownership")));
});
test("rollback needs complete exact version and matching live SHA",()=>{
 const live={build:{status:200,json:{commit:sha}},identity:{commits:Object.fromEntries(CONFIG.workers.map(w=>[w,sha]))}};
 const rollback={ok:true,workers:Object.fromEntries(CONFIG.workers.map(w=>[w,{commit:sha,version:"12345678-1234-1234-1234-123456789012"}]))};
 assert.deepEqual(rollbackProblems(live,rollback),[]);
 rollback.workers[CONFIG.workers.at(-1)].commit="b".repeat(40);
 assert.ok(rollbackProblems(live,rollback).length);
});

test("post-release identity fails closed on stale or absent dependencies",async()=>{
 for(const role of ["messages","delivery","monitor"])for(const commit of [undefined,"f".repeat(40),[sha]]){
  const fetcher=async url=>{
   if(!url.endsWith("/api/build"))return mocked(url);
   const data=await mocked(url).json();
   if(role==="monitor"&&url.startsWith(CONFIG.monitorOrigin))data.commit=commit;
   if(role!=="monitor")data.services[role].commit=commit;
   return Response.json(data);
  };
  await assert.rejects(()=>smoke(sha,fetcher),/all declared Workers/);
 }
 await assert.rejects(()=>smoke([sha],mocked),/immutable SHA/);
});

test("rollback reconciles each actual service without endorsing an old mixed baseline",async()=>{
 const live=await inspectLive(mocked);
 const rollback={ok:true,workers:Object.fromEntries(CONFIG.workers.map(w=>[w,{commit:sha,version:"12345678-1234-1234-1234-123456789012"}]))};
 for(const w of CONFIG.workers){
  const row=rollback.workers[w];
  for(const bad of ["b".repeat(40),[sha],null]){
   row.commit=bad;
   assert.ok(rollbackProblems(live,rollback).length);
  }
  row.commit=sha;
  const saved=row.version;
  row.version="-".repeat(36);
  assert.ok(rollbackProblems(live,rollback).length);
  row.version=saved;
 }
 const name="opentamin-mail-sender";
 live.identity.commits[name]="b".repeat(40);
 live.identity.unified=false;
 assert.ok(rollbackProblems(live,rollback).length);
 rollback.workers[name].commit=live.identity.commits[name];
 assert.deepEqual(rollbackProblems(live,rollback),[]);
 delete live.identity.commits[name];
 assert.ok(rollbackProblems(live,rollback).length);
});
