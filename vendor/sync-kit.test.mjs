import { test } from "node:test";
import assert from "node:assert/strict";
import { mirrorDocument, validateSource, OWNER_REPO, download, requireSupplyFloor, acquire, SOURCE } from "./sync-kit.mjs";
const H = "4d846e2cfc2f71ea8e2822b9933ee10c707b2008";
const D = "7536ba1ea64a9be2a5f3ce21e829ffa346a5983d764241a770351ed76bd772fd";
function source() {
 return {v:1,repository:"https://github.com/Iran-Open-Finance/kit",ref:"main",sha:H,
  archive:{key:"kit-"+H+".tar.gz",
  url:"https://pub-0606a30e9cbf48169d4823ebeaec8395.r2.dev/kit-"+H+".tar.gz",
  sha256:D,bytes:31818737}};
}
test("mirror is solely served by Open-Tamin but preserves upstream SHA and digest",()=>{
 const sourceDoc=source();
 const mirror=mirrorDocument(sourceDoc);
 assert.equal(mirror.sha,H);
 assert.equal(mirror.archive.sha256,D);
 assert.equal(mirror.archive.bytes,sourceDoc.archive.bytes);
 assert.ok(mirror.archive.url.startsWith("https://github.com/"+OWNER_REPO+"/releases/download/kit-"+H+"/"));
 assert.equal(sourceDoc.archive.url,"https://pub-0606a30e9cbf48169d4823ebeaec8395.r2.dev/kit-"+H+".tar.gz");
});
test("refuses redirected, unsigned or unbounded supply chains",()=>{
 const redirected=source();redirected.archive.url="https://example.org/unverified.tgz";
 assert.throws(()=>validateSource(redirected));
 const branch=source();branch.ref="unreviewed";
 assert.throws(()=>validateSource(branch));
 const overflow=source();overflow.archive.bytes=200000000;
 assert.throws(()=>validateSource(overflow));
 const poison=source();poison.repository="https://github.com/bad/kit";
 assert.throws(()=>validateSource(poison));
});

test("public mirror source download is bounded and does not follow redirects",async()=>{
 const data=await download("https://example.invalid/head",3,async(url,opts)=>{
  assert.equal(opts.redirect,"error");assert.equal(opts.headers["cache-control"],"no-cache");return new Response("abc");
 });
 assert.equal(data.toString(),"abc");
 await assert.rejects(download("https://example.invalid/head",3,async()=>new Response("abcd")),/larger than bound/);
 await assert.rejects(download("https://example.invalid/head",3,async()=>new Response("abc",{headers:{"content-length":"4"}})),/declared too large/);
 await assert.rejects(download("https://example.invalid/head",3,async()=>new Response(null,{status:302})),/source refused/);
});


test("required reviewed floor cannot be lost through stale or malformed head; descendants continue automatically",()=>{
 const floor={"schema":"opentamin.kit-supply-floor.v1","minimum_sha":"a129f489aa0540f0a8e92665e7b959e9258db5f9","evidence":{"reviewed_sha":"82b3763ba787895c74919b852e4f2d6acb72d050","identical_tree_sha":"d10c23c7c37263e6ea9b582f582e6a1b8202d8c2","successful_pr_run_id":48978627199,"published_head_run_id":48981829025,"reason":"Canonical reusable workflow timeout ownership required by OpenTamin #53"}};
 const current={...source(),sha:floor.minimum_sha,recent:[{sha:floor.minimum_sha}]};
 current.archive.url="https://pub-0606a30e9cbf48169d4823ebeaec8395.r2.dev/kit-"+current.sha+".tar.gz";
 assert.equal(requireSupplyFloor(current,floor),current);
 const descendant={...source(),recent:[{sha:H},{sha:floor.minimum_sha}]};
 assert.equal(requireSupplyFloor(descendant,floor),descendant);
 assert.throws(()=>requireSupplyFloor({...descendant,recent:[{sha:H}]},floor),/required reviewed supply floor/);
 assert.throws(()=>requireSupplyFloor({...descendant,recent:[{sha:floor.minimum_sha}]},floor),/head must match/);
 assert.throws(()=>requireSupplyFloor({...descendant,recent:[{sha:H},{sha:H},{sha:floor.minimum_sha}]},floor),/duplicate/);
 assert.throws(()=>requireSupplyFloor({...descendant,recent:undefined},floor),/bounded first-parent history/);
 assert.throws(()=>requireSupplyFloor(descendant,{...floor,evidence:{}}));
});

test("an upstream head that moves during acquisition is followed to the new head, within a bound",async()=>{
 const F=JSON.parse((await import("node:fs")).readFileSync(new URL("./supply-floor.json",import.meta.url),"utf8")).minimum_sha;
 const { createHash }=await import("node:crypto");
 const bytes=s=>Buffer.alloc(20000,s);
 const head=(sha,body)=>({v:1,repository:"https://github.com/Iran-Open-Finance/kit",ref:"main",sha,
  archive:{url:"https://pub-0606a30e9cbf48169d4823ebeaec8395.r2.dev/kit-"+sha+".tar.gz",
   sha256:createHash("sha256").update(body).digest("hex"),bytes:body.length},
  recent:[{sha},{sha:F}]});
 const A="a".repeat(40),B="b".repeat(40),C="c".repeat(40);
 const body={[A]:bytes("a"),[B]:bytes("b"),[C]:bytes("c")};
 const fetcherFor=(heads)=>{let reads=0;return async(url)=>{
  if(url===SOURCE)return new Response(JSON.stringify(head(heads[Math.min(reads++,heads.length-1)],body[heads[Math.min(reads-1,heads.length-1)]])));
  const sha=url.match(/kit-([a-f0-9]{40})\.tar\.gz$/)[1];return new Response(body[sha]);
 };};
 // A is published, B lands while A downloads: the run mirrors B, not a red run
 const moved=await acquire(fetcherFor([A,B,B]));
 assert.equal(moved.canonical.sha,B);
 assert.deepEqual(moved.artifact,body[B]);
 // a head that never settles inside the bound still refuses: no unbounded chase
 await assert.rejects(acquire(fetcherFor([A,B,C,A,B,C,A]),3),/did not settle/);
});
