import {test} from "node:test";
import assert from "node:assert/strict";
import {reviewedSource} from "./checkout-source.mjs";
const sha="a".repeat(40),token="fixture-not-a-secret";
const pr=()=>({number:34,state:"closed",merged_at:"2026-12-10T17:33:23Z",merge_commit_sha:sha,base:{ref:"main",repo:{full_name:"Open-Tamin/platform"}}});
const mock=(rows=[pr()],ref={ref:"refs/heads/main",object:{type:"commit",sha}},status=200)=>async(url,options)=>{
 assert.ok(url.startsWith("https://api.github.com/repos/Open-Tamin/platform/"));
 assert.equal(options.headers.authorization,"Bearer "+token);
 assert.equal(options.method,"GET");assert.equal(options.redirect,"error");
 return new Response(JSON.stringify(url.includes("/git/ref/")?ref:rows),{status});
};
test("source proof is independent of title and carries exact immutable main and PR",async()=>{
 assert.deepEqual(await reviewedSource(token,{fetcher:mock(),expectedSha:sha,expectedPr:"34"}),{sha,pr:"34"});
});
test("wrong repo, branch, state, SHA, missing PR or ambiguous PR fails closed",async()=>{
 for(const rows of [[],[pr(),pr()],[{...pr(),merged_at:null}],[{...pr(),merge_commit_sha:"b".repeat(40)}],[{...pr(),base:{ref:"feature",repo:{full_name:"Open-Tamin/platform"}}}],[{...pr(),base:{ref:"main",repo:{full_name:"other/platform"}}}]]){
  await assert.rejects(()=>reviewedSource(token,{fetcher:mock(rows)}),/merged source PR required/);
 }
});
test("credential, API, ref and moved-main failures never admit",async()=>{
 await assert.rejects(()=>reviewedSource("",{fetcher:mock()}),/GH_PAT unavailable/);
 await assert.rejects(()=>reviewedSource(token,{fetcher:mock(undefined,undefined,403)}),/HTTP 403/);
 await assert.rejects(()=>reviewedSource(token,{fetcher:mock(undefined,{ref:"refs/heads/feature",object:{type:"commit",sha}})}),/invalid private main/);
 await assert.rejects(()=>reviewedSource(token,{fetcher:mock(),expectedSha:"b".repeat(40)}),/HEAD changed/);
 await assert.rejects(()=>reviewedSource(token,{fetcher:mock(),expectedPr:"35"}),/PR identity changed/);
});
