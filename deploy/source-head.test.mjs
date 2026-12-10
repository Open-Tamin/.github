import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {verifySource} from "./source-head.mjs";
const sha="a".repeat(40),other="b".repeat(40);
const env={GITHUB_REPOSITORY:"Open-Tamin/.github",GITHUB_REF:"refs/heads/main",GH_PAT:"fixture-only",TESTED_SHA:sha};
const git=args=>({"remote":"https://github.com/Open-Tamin/platform","rev-parse":sha,"rev-list":sha+" "+other+" "+"c".repeat(40),"log":"Merge pull request #33 from feature"}[args[0]]);
const fetcher=async(url,options)=>{assert.equal(url,"https://api.github.com/repos/Open-Tamin/platform/git/ref/heads/main");assert.equal(options.method,"GET");assert.equal(options.redirect,"error");assert.equal(options.headers.Authorization,"Bearer fixture-only");return Response.json({ref:"refs/heads/main",object:{type:"commit",sha}});};
test("native source check binds API, reviewed merge, checkout and tested SHA; returns no token",async()=>{
 for(const operation of ["source","head-api"])assert.deepEqual(await verifySource({env,operation,git,fetcher}),{repository:"Open-Tamin/platform",sha});
});
test("deny missing or wrong authority, drift, unreviewed commit and API failure",async()=>{
 const good={env,operation:"head-api",git,fetcher};
 for(const bad of [{env:{...env,GH_PAT:""}},{env:{...env,TESTED_SHA:other}},{env:{...env,GITHUB_REF:"refs/heads/feature"}},{git:args=>args[0]==="remote"?"https://github.com/other/platform":git(args)},{git:args=>args[0]==="log"?"unreviewed":git(args)},{fetcher:async()=>new Response("",{status:403})},{fetcher:async()=>Response.json({ref:"refs/heads/main",object:{type:"commit",sha:other}})}])await assert.rejects(()=>verifySource({...good,...bad}),/T=0 SOURCE DENIED/);
});
test("the owner workflow uses native checkout without persistence, source token scoped to read steps, final re-read directly before ship",()=>{
 const w=readFileSync(new URL("../.github/workflows/opentamin-production.yml",import.meta.url),"utf8");
 assert.ok(!w.includes("SOURCE_DEPLOY_"+"KEY"));assert.ok(!w.includes("checkout-source.sh"));assert.ok(w.includes("persist-credentials: false"));
 const step=w.slice(w.indexOf("run: node deploy/source-head.mjs head-api"));
 assert.match(step,/^run: node deploy\/source-head\.mjs head-api\n      - name: Governed/);
 const ship=step.slice(step.indexOf("- name: Governed"),step.indexOf("- name: Bind drill"));
 assert.ok(!ship.includes("GH_PAT"));assert.ok(!ship.includes("SOURCE_"+"DEPLOY_KEY"));
});
