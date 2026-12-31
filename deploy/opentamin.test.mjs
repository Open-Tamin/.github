import {test} from "node:test";
import assert from "node:assert/strict";
import {smoke,awaitReleaseIdentity,CONFIG,inspectLive,estateProblems,rollbackProblems,sealedPageProblems} from "./opentamin.mjs";
import {inspectCloudflare,inspectRollback} from "./inventory.mjs";
import {releaseWorkers,releaseDatabases} from "./release-workers.mjs";
import {RELEASE,readFixture} from "./release-fixture.mjs";
const workers=releaseWorkers(RELEASE,readFixture),release={workers,databases:releaseDatabases(RELEASE,workers)};
const names=workers.map(w=>w.name);
const sha="a".repeat(40),KISH=CONFIG.protectedSurfaces.find(s=>s.id==="kish").anonymous;
function mocked(url){
 const path=new URL(url).pathname;
 if(path==="/api/build")return new Response(JSON.stringify({commit:sha,services:{messages:{commit:sha},delivery:{commit:sha},"kish-review":{commit:sha}}}),{status:200,headers:{"content-type":"application/json"}});
 if(path==="/api/health")return new Response(JSON.stringify({ok:true,monitor:{status:"passing",last:new Date().toISOString()}}),{status:200,headers:{"content-type":"application/json"}});
 if(path===KISH.path)return new Response('<form><input name="password"></form>',{status:KISH.status,headers:{"content-type":"text/html; charset=utf-8"}});
 if(path==="/kish/assets/client.js")return new Response("Denied",{status:403});
 if(path===CONFIG.customer_acceptance.anonymous_entry.path)return new Response('<form method="post" '+CONFIG.customer_acceptance.anonymous_entry.required_marker+'></form>',{status:CONFIG.customer_acceptance.anonymous_entry.status,headers:{"content-type":"text/html; charset=utf-8"}});
 if(path==="/")return new Response(CONFIG.smoke.find(c=>c.id==="root").requiredIds.map(id=>'<div id="'+id+'"></div>').join("")+CONFIG.smoke.find(c=>c.id==="root").requiredLinks.map(h=>'<a href="'+h+'">entry</a>').join(""),{headers:{"content-type":"text/html"}});
 if(path==="/site.webmanifest")return new Response(JSON.stringify({name:"OpenTamin",display:"browser",icons:[{src:"/favicon.svg"}]}),{headers:{"content-type":"application/manifest+json"}});
 if(path==="/project-intake/")return new Response(CONFIG.smoke.find(c=>c.id==="tagged-project-intake").requiredIds.map(id=>'<div id="'+id+'"></div>').join(""),{headers:{"content-type":"text/html"}});
 const contract=CONFIG.smoke.find(c=>new URL(c.path,CONFIG.origin).pathname===path);
 if(contract?.requiredIds)return new Response(contract.requiredIds.map(id=>'<div id="'+id+'"></div>').join(""),{headers:{"content-type":contract.contentType}});
 if(contract?.requiredText)return new Response(contract.requiredText.join(""),{status:contract.status,headers:{"content-type":contract.contentType}});
 if(contract?.requiredJson)return Response.json(contract.requiredJson);
 if(path.startsWith("/fonts/"))return new Response(new Uint8Array([0,1,0,0,0,15]),{status:200,headers:{"content-type":"font/ttf"}});
 return new Response("missing",{status:404});
}
test("post-production smoke binds all declared routes to exact tested SHA",async()=>{
 const doc=await smoke(sha,mocked,{workers,activatedAt:0});
 assert.equal(doc.identity.unified,true);
 assert.equal(Object.keys(doc.responses).length,CONFIG.smoke.length+2+CONFIG.smoke.find(c=>c.id==="root").requiredLinks.length);
 assert.deepEqual([doc.responses["kish-unauth"].path,doc.responses["kish-unauth"].status],["/kish/portal/",401],"the password form stands at the portal; /kish/ only leads there");
});
test("an unreachable declared origin fails smoke by the Worker's name",async()=>{
 const signer=workers.find(w=>w.origin&&!w.site&&w.name.endsWith("backup-signer"));
 await assert.rejects(()=>smoke(sha,async url=>{if(url===signer.origin+"/api/build")throw Error("getaddrinfo ENOTFOUND");return mocked(url);},{workers,activatedAt:0}),
  e=>e.message==="T=0 DENIED: all declared Workers must serve the tested source HEAD: "+signer.name+" unreachable at "+signer.origin);
});
test("smoke denies an unverifiable build",async()=>{
 await assert.rejects(()=>smoke("b".repeat(40),mocked,{workers,activatedAt:0}),/T=0 DENIED/);
});
test("read-only inventory includes build, health and denied Kish before any write",async()=>{
 const x=await inspectLive(mocked,{workers});
 assert.equal(x.health.json.ok,true);
 assert.equal(x.protected.kish.entry.status,KISH.status);
});

test("only read-only Cloudflare list operations can establish an owner resource receipt",async()=>{
 const account="a".repeat(32),calls=[];
 const mock=async(url,options)=>{
  calls.push({url,method:options.method});
  const path=new URL(url).pathname;
  let result;
  if(path.endsWith("/workers/scripts"))result=[...names,...CONFIG.protectedSurfaces.map(s=>s.worker)].map(id=>({id}));
  else if(path.endsWith("/d1/database"))result=[{name:new URL(url).searchParams.get("name")}];
  else if(path.includes("/r2/buckets/"))result={name:path.split("/").at(-1)};
  else if(path.endsWith("/zones"))result=[{id:"b".repeat(32),name:"opentamin.com",account:{id:account}}];
  else if(path.endsWith("/workers/routes"))result=CONFIG.protectedSurfaces.map(s=>({pattern:s.route,script:s.worker}));
  else throw Error("Unexpected inventory endpoint");
  return new Response(JSON.stringify({success:true,result}),{status:200,headers:{"content-type":"application/json"}});
 };
 const proof=await inspectCloudflare({account,get:async path=>(await mock("https://api.cloudflare.com/client/v4"+path,{method:"GET"})).json()},release);
 assert.equal(proof.ok,true);
 assert.equal(proof.accountVerified,true);
 assert.equal(calls.length,8);
 assert.ok(calls.some(c=>c.url.endsWith("/r2/buckets/opentamin-backups")));
 assert.ok(calls.some(c=>c.url.endsWith("/r2/buckets/opentamin-kish-media")));
 assert.ok(calls.some(c=>c.url.endsWith("/r2/buckets/opentamin-seal-witness")));
 assert.ok(calls.every(c=>!c.url.endsWith("/r2/buckets")));
 assert.ok(calls.every(x=>x.method==="GET"));
 assert.equal(JSON.stringify(proof).includes("test-token"),false);
});
test("missing or cross-account Cloudflare inventory is a constitutional denial",async()=>{
 await assert.rejects(()=>inspectCloudflare({account:"wrong"},release),/T=0 DENIED/);
 const account="a".repeat(32);
 const mock=async()=>new Response(JSON.stringify({success:true,result:[]}),{status:200});
 const verdict=await inspectCloudflare({account,get:async path=>(await mock("https://api.cloudflare.com/client/v4"+path,{method:"GET"})).json()},release);
 assert.equal(verdict.ok,false);
 assert.ok(verdict.missing.workers.length>0);
});


test("estate protection independently denies exposed assets, missing form and route drift",()=>{
 const live={build:{status:200,json:{commit:sha}},health:{status:503,json:{ok:false}},protected:{kish:{entry:{status:KISH.status,contentType:"text/html",hasPasswordInput:true},assets:{"kish-js-unauth":{status:403}}}}};
 const inventory={ok:true,accountVerified:true,routeMatched:{kish:true}};
 assert.deepEqual(estateProblems({live,inventory}),[]);
 live.protected.kish.assets["kish-js-unauth"].status=200;
 assert.ok(estateProblems({live,inventory}).some(x=>x.includes("asset")));
 assert.ok(estateProblems({live,inventory:undefined}).some(x=>x.includes("ownership")));
});
test("rollback needs complete exact version and matching live SHA",()=>{
 const live={build:{status:200,json:{commit:sha}},identity:{site:"opentamin-web",commits:Object.fromEntries(names.map(w=>[w,sha]))}};
 const rollback={ok:true,workers:Object.fromEntries(names.map(w=>[w,{commit:sha,version:"12345678-1234-1234-1234-123456789012"}]))};
 assert.deepEqual(rollbackProblems(live,rollback,workers),[]);
 rollback.workers[names.at(-1)].commit="b".repeat(40);
 assert.ok(rollbackProblems(live,rollback,workers).length);
});

test("post-release identity fails closed on stale or absent dependencies",async()=>{
 for(const role of ["messages","delivery","monitor","kish-review"])for(const commit of [undefined,"f".repeat(40),[sha]]){
  const fetcher=async url=>{
   if(!url.endsWith("/api/build"))return mocked(url);
   const data=await mocked(url).json();
   if(role==="monitor"&&url.startsWith(CONFIG.monitorOrigin))data.commit=commit;
   if(role!=="monitor")data.services[role].commit=commit;
   return Response.json(data);
  };
  await assert.rejects(()=>smoke(sha,fetcher,{workers,activatedAt:0}),/all declared Workers/);
 }
 await assert.rejects(()=>smoke([sha],mocked,{workers,activatedAt:0}),/immutable SHA/);
});

test("rollback reconciles each actual service without endorsing an old mixed baseline",async()=>{
 const live=await inspectLive(mocked,{workers});
 const rollback={ok:true,workers:Object.fromEntries(names.map(w=>[w,{commit:sha,version:"12345678-1234-1234-1234-123456789012"}]))};
 for(const w of names){
  const row=rollback.workers[w];
  for(const bad of ["b".repeat(40),[sha],null]){
   row.commit=bad;
   assert.ok(rollbackProblems(live,rollback,workers).length);
  }
  row.commit=sha;
  const saved=row.version;
  row.version="-".repeat(36);
  assert.ok(rollbackProblems(live,rollback,workers).length);
  row.version=saved;
 }
 const name="opentamin-mail-sender";
 live.identity.commits[name]="b".repeat(40);
 live.identity.unified=false;
 assert.ok(rollbackProblems(live,rollback,workers).length);
 rollback.workers[name].commit=live.identity.commits[name];
 assert.deepEqual(rollbackProblems(live,rollback,workers),[]);
 delete live.identity.commits[name];
 assert.ok(rollbackProblems(live,rollback,workers).length);
});

test("bounded convergence observes old, mixed and stable candidate revisions without treating activation as health",async()=>{
 const prior=Object.fromEntries(names.map(w=>[w,"b".repeat(40)]));let ms=0;
 const fetcher=async url=>{const data=await mocked(url).json();if(ms<5000)data.commit=prior["opentamin-web"];if(url.includes(".workers.dev"))data.commit=ms<5000?prior["opentamin-web"]:sha;if(ms<10000)data.services.delivery.commit=prior["opentamin-mail-sender"];return Response.json(data);};
 const result=await awaitReleaseIdentity(sha,prior,fetcher,{workers,clock:()=>ms,sleep:async n=>{ms+=n;}});
 assert.equal(result.identity.unified,true);assert.equal(result.elapsedMs,15000);
 ms=0;await assert.rejects(()=>awaitReleaseIdentity(sha,prior,async()=>Response.json({commit:"c".repeat(40)}),{workers,clock:()=>ms,sleep:async n=>{ms+=n;}}),/unexpected runtime identity/);
 ms=0;await assert.rejects(()=>awaitReleaseIdentity(sha,prior,async()=>Response.json({commit:prior["opentamin-web"],services:{messages:{commit:prior["opentamin-web"]},delivery:{commit:prior["opentamin-web"]},"kish-review":{commit:prior["opentamin-web"]}}}),{workers,clock:()=>ms,sleep:async n=>{ms+=n;}}),/deadline exceeded/);
});
test("rollback inventory uses the exact deployed version, not latest settings, and detects concurrent drift",async()=>{
 const account="a".repeat(32),version="12345678-1234-1234-1234-123456789012";let reads={};
 const get=async path=>{const worker=names.find(w=>path.includes("/scripts/"+w+"/"));let result;
  if(path.endsWith("/deployments")){reads[worker]=(reads[worker]??0)+1;result={deployments:[{id:"fixed",versions:[{version_id:version,percentage:100}]}]};}
  else if(path.endsWith("/versions/"+version))result={id:version,annotations:{"workers/commit_sha":sha},resources:{bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:sha}]}};
  else throw Error("unexpected or latest settings read");
  return {success:true,result};
 };
 assert.equal((await inspectRollback({account,get},release)).ok,true);
 reads={};const drift=async path=>{const r=await get(path),w=names.find(w=>path.includes("/scripts/"+w+"/"));if(path.endsWith("/deployments")&&reads[w]>1)r.result.deployments[0].id="changed";return r;};
 assert.equal((await inspectRollback({account,get:drift},release)).ok,false);
});
test("smoke fails for bad manifest MIME and missing mobile wizard",async()=>{
 for(const path of ["/site.webmanifest","/project-intake/"])await assert.rejects(()=>smoke(sha,async url=>new URL(url).pathname===path?new Response("bad",{headers:{"content-type":"text/plain"}}):mocked(url),{workers,activatedAt:0}),/MIME mismatch/);
});

test("the manifest names the icon by its file: a cache version after it is the same icon, another file is not",async()=>{
 const manifest=src=>async url=>new URL(url).pathname==="/site.webmanifest"?new Response(JSON.stringify({name:"OpenTamin",display:"browser",icons:[{src}]}),{headers:{"content-type":"application/manifest+json"}}):mocked(url);
 assert.equal((await smoke(sha,manifest("/favicon.svg?v=0ebd175b40"),{workers,activatedAt:0})).identity.unified,true);
 for(const src of ["/other.svg?v=/favicon.svg","/favicon.svg.png",undefined])await assert.rejects(()=>smoke(sha,manifest(src),{workers,activatedAt:0}),/smoke manifest content mismatch/,String(src));
});
test("one release rejects missing public feature routes or stale landing links even at a matching SHA",async()=>{
 for(const path of ["/","/participate/","/portfolio/","/documentless/","/api/finance/catalogue"]){
  await assert.rejects(()=>smoke(sha,async url=>new URL(url).pathname===path?new Response("missing",{status:404}):mocked(url),{workers,activatedAt:0}),/T=0 DENIED/);
 }
 await assert.rejects(()=>smoke(sha,async url=>new URL(url).pathname==="/"?new Response("old landing",{headers:{"content-type":"text/html"}}):mocked(url),{workers,activatedAt:0}),/missing declared controls or links/);
 await assert.rejects(()=>smoke(sha,async url=>new URL(url).pathname==="/api/finance/catalogue"?Response.json({external_effects_allowed:true}):mocked(url),{workers,activatedAt:0}),/JSON boundary mismatch/);
});

test("the smoke's demands on pages are asked of the sealed site before anything is written (a landing without a demanded link was found only live, 2026-12-26)",()=>{
 const page=c=>[...(c.requiredIds||[]).map(id=>'<i id="'+id+'">'),...(c.requiredLinks||[]).map(h=>'<a href="'+h+'">'),...(c.requiredText||[])].join("");
 const file=c=>new URL(c.path,CONFIG.origin).pathname.slice(1)+"index.html";
 const asked=CONFIG.smoke.filter(c=>c.requiredIds||c.requiredLinks||c.requiredText),site=Object.fromEntries(asked.map(c=>[file(c),page(c)]));
 const read=s=>f=>s[f]??null;
 assert.deepEqual(sealedPageProblems(read(site)),[]);
 for(const c of asked)for(const m of [...(c.requiredIds||[]),...(c.requiredLinks||[])]){
  const found=sealedPageProblems(read({...site,[file(c)]:site[file(c)].replace('"'+m+'"','"gone"')}));
  assert.equal(found.length,1,c.id+" "+m);assert.ok(found[0].endsWith(":"+m),found[0]);
 }
 for(const c of asked)for(const t of c.requiredText||[])assert.deepEqual(sealedPageProblems(read({...site,[file(c)]:site[file(c)].replace(t,"")})),[new URL(c.path,CONFIG.origin).pathname+" lacks text:"+t]);
 assert.ok(asked.some(c=>c.requiredText));
 assert.deepEqual(sealedPageProblems(read({...site,"index.html":undefined})),["the sealed site has no landing"]);
 assert.deepEqual(sealedPageProblems(read({"index.html":site["index.html"]})),[],"a page the Worker writes has no file: the live smoke asks it");
});
test("the landing is asked for pages, never for a JSON address: the sample tools are opened from /sandbox/ and each API is its own check",()=>{
 const links=CONFIG.smoke.find(c=>c.id==="root").requiredLinks;
 assert.ok(links.includes("/sandbox/"));assert.deepEqual(links.filter(h=>h.startsWith("/api/")),[]);
 for(const p of ["/api/finance/catalogue","/api/finance/sandbox/project","/api/finance/sandbox/invoice"]){assert.ok(CONFIG.smoke.some(c=>c.path===p&&c.requiredJson),p);assert.ok(CONFIG.smoke.find(c=>c.id==="sandbox").requiredText.includes('data-sandbox-run="'+p+'"'),p);}
});

test("every link the landing must carry is opened: a server error behind a required link fails the release even when the link is present (workspace 1101, 2026-12-19)",async()=>{
 const root=CONFIG.smoke.find(c=>c.id==="root");
 for(const href of root.requiredLinks){
  await assert.rejects(()=>smoke(sha,async url=>new URL(url).pathname===href?new Response("error code: 1101",{status:500,headers:{"content-type":"text/plain"}}):mocked(url),{workers,activatedAt:0}),/T=0 DENIED/,href);
 }
 const entry=CONFIG.customer_acceptance.anonymous_entry;
 await assert.rejects(()=>smoke(sha,async url=>new URL(url).pathname===entry.path?new Response("<p>no sign-in</p>",{status:entry.status,headers:{"content-type":"text/html"}}):mocked(url),{workers,activatedAt:0}),/anonymous entry/);
 await assert.rejects(()=>smoke(sha,async url=>new URL(url).pathname===entry.path?new Response("ok",{status:200,headers:{"content-type":"text/html"}}):mocked(url),{workers,activatedAt:0}),/anonymous entry/);
 const doc=await smoke(sha,mocked,{workers,activatedAt:0});
 for(const href of root.requiredLinks)assert.ok(doc.responses["link:"+href],href);
});
test("must-fail first: health is judged only by a monitor run of the candidate (a verdict from before activation never passes or fails a release)",async()=>{
 const at=Date.parse("2026-12-20T16:20:00Z");let now=at;const clock=()=>now,sleep=async ms=>{now+=ms;};
 const runs=[{ok:false,monitor:{status:"failing",last:"2026-12-20T15:17:21Z",failed:["landing"]}},{ok:false,monitor:{status:"failing",last:"2026-12-20T15:17:21Z",failed:["landing"]}},{ok:true,monitor:{status:"passing",last:"2026-12-20T17:17:30Z"}}];
 let n=0;const health=(body)=>async url=>new URL(url).pathname==="/api/health"?new Response(JSON.stringify(body()),{status:body().ok?200:503,headers:{"content-type":"application/json"}}):mocked(url);
 const doc=await smoke(sha,health(()=>runs[Math.min(n++,runs.length-1)]),{workers,activatedAt:at,clock,sleep});
 assert.equal(doc.health.monitorRun,"2026-12-20T17:17:30Z","the candidate's own run is the verdict");
 // the candidate's own run failing is a failed release at once
 now=at;await assert.rejects(()=>smoke(sha,health(()=>({ok:false,monitor:{status:"failing",last:"2026-12-20T16:21:00Z",failed:["landing"]}})),{workers,activatedAt:at,clock,sleep}),/monitor run of the candidate failed: landing/);
 // no run of the candidate inside the bound is a failed release, never an old verdict
 now=at;await assert.rejects(()=>smoke(sha,health(()=>({ok:true,monitor:{status:"passing",last:"2026-12-20T15:17:21Z"}})),{workers,activatedAt:at,clock,sleep}),/no monitor run of the candidate within/);
 // a smoke that does not say when the candidate was activated cannot judge health
 await assert.rejects(()=>smoke(sha,mocked,{workers}),/activatedAt/);
});
test("smoke opens each font: another type, or a page answered under the font's address, fails the release",async()=>{
 const fonts=CONFIG.smoke.filter(c=>c.path.startsWith("/fonts/"));
 assert.equal(fonts.length,2);
 const as=(path,body,type)=>async url=>new URL(url).pathname===path?new Response(body,{headers:{"content-type":type}}):mocked(url);
 for(const {path} of fonts){
  await assert.rejects(()=>smoke(sha,as(path,"<html></html>","text/html"),{workers,activatedAt:0}),/MIME mismatch/,path);
  await assert.rejects(()=>smoke(sha,as(path,"<html></html>","font/ttf"),{workers,activatedAt:0}),/is not the file it is named after/,path);
  await assert.rejects(()=>smoke(sha,as(path,"","font/ttf"),{workers,activatedAt:0}),/is not the file it is named after/,path);
 }
});

test("inventory recognises the runner's exact version and activation messages, rejects partial or conflicting evidence",async()=>{
 const account="a".repeat(32),version="12345678-1234-1234-1234-123456789012";
 const prove=async edit=>{
  const v={id:version,annotations:{"workers/tag":sha.slice(0,12),"workers/message":"release "+sha+" handoff 123456/2"},
   resources:{bindings:[{name:"BUILD_COMMIT",type:"plain_text",text:sha}]}};
  const d={id:"current",annotations:{"workers/message":"release "+sha},versions:[{version_id:version,percentage:100}]};
  edit(v,d);
  return (await inspectRollback({account,get:async path=>{
   if(path.endsWith("/deployments"))return {success:true,result:{deployments:[d]}};
   assert.ok(path.endsWith("/versions/"+version));
   return {success:true,result:v};
  }},release)).ok;
 };
 assert.equal(await prove(()=>{}),true);
 assert.equal(await prove((v,d)=>{d.annotations["workers/message"]=v.annotations["workers/message"];}),true);
 for(const change of [
  v=>{v.annotations["workers/tag"]="b".repeat(12);},
  v=>{delete v.annotations["workers/message"];},
  v=>{v.annotations["workers/commit_sha"]="b".repeat(40);},
  v=>{v.annotations["workers/message"]+="\n";},
  v=>{v.annotations["workers/message"]="release "+sha+" handoff 123456/0";},
  v=>{v.annotations["workers/message"]="release "+"b".repeat(40)+" handoff 123456/2";},
  v=>{v.resources.bindings[0].text="b".repeat(40);},
  v=>{v.resources.bindings.push({...v.resources.bindings[0]});},
  (v,d)=>{d.annotations["workers/message"]="release "+"b".repeat(40);},
  (v,d)=>{delete d.id;},
 ])assert.equal(await prove(change),false);
});

test("a complete release serves today's role guide, interactive landing and a private admin sign-in",async()=>{
 const replace=(path,reply)=>smoke(sha,async url=>new URL(url).pathname===path?reply():mocked(url),{workers,activatedAt:0});
 for(const id of ["lc-title","lc-lines","lc-notices","finance-studio","studio-figures","sector-packs","data-packs","widgets","desks"])
  await assert.rejects(()=>replace("/",async()=>new Response((await mocked(CONFIG.origin+"/").text()).replace('id="'+id+'"',""),{headers:{"content-type":"text/html"}})),new RegExp("id:"+id));
 await assert.rejects(()=>replace("/admin/",()=>new Response("internal page")),/admin-unauth/);
 await assert.rejects(()=>replace("/admin/",()=>new Response("denied",{status:401,headers:{"content-type":"text/html"}})),/missing declared/);
 await assert.rejects(()=>replace("/api/finance/participation",()=>Response.json({schema:"opentamin.participation-guide.v1",access_granted:true,external_effects_allowed:false})),/JSON boundary/);
 await assert.rejects(()=>replace("/api/finance/participation/seek-finance",()=>Response.json({id:"verify"})),/JSON boundary/);
});
