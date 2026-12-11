import {test,before} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign} from "node:crypto";
import {artifactAudience,verifyHandoff,reserveHandoff} from "./handoff.mjs";
const now=1797000000,source="a".repeat(40),workflow="b".repeat(40),digest="c".repeat(64);
const policy={sourceSha:source,workflowSha:workflow,runId:"123",runAttempt:"1"};
let pair,jwk;
before(()=>{pair=generateKeyPairSync("rsa",{modulusLength:2048});jwk={...pair.publicKey.export({format:"jwk"}),kid:"test-key",alg:"RS256",use:"sig"};});
const claims=()=>({iss:"https://token.actions.githubusercontent.com",aud:artifactAudience(digest),repository:"Open-Tamin/platform",repository_id:"1450720403",repository_owner_id:"350848052",repository_visibility:"private",ref:"refs/heads/main",ref_type:"branch",event_name:"push",sha:source,workflow_sha:source,job_workflow_sha:workflow,job_workflow_ref:"Open-Tamin/.github/.github/workflows/release-handoff.yml@"+workflow,run_id:"123",run_attempt:"1",iat:now-1,nbf:now-1,exp:now+300,jti:"fixture-unique-token-1234",sub:"repo:Open-Tamin/platform:ref:refs/heads/main"});
const enc=v=>Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt(change={},header={}){
 const payload=enc({alg:"RS256",kid:"test-key",...header})+"."+enc({...claims(),...change});
 return payload+"."+sign("RSA-SHA256",Buffer.from(payload),pair.privateKey).toString("base64url");
}
const fetcher=async(url,options)=>{
 assert.equal(url,"https://token.actions.githubusercontent.com/.well-known/jwks");assert.equal(options.redirect,"error");assert.equal(options.method,"GET");
 return new Response(JSON.stringify({keys:[jwk]}));
};
const input=(change={},header={})=>({jwt:jwt(change,header),verifiedDigest:digest,policy,clock:()=>now,fetcher});
test("real RSA signature, exact approved private source, pinned attestor and artifact digest",async()=>{
 const r=await verifyHandoff(input());
 assert.equal(r.source_sha,source);assert.equal(r.artifact_sha256,digest);assert.equal(r.deployment_allowed,false);
 assert.ok(Object.isFrozen(r));assert.ok(!JSON.stringify(r).includes(input().jwt));
});
test("every cross-repo, branch, stale run, digest, workflow and expiry substitution denies",async()=>{
 for(const change of [{repository_id:"9"},{repository_owner_id:"9"},{repository:"other/platform"},{repository_visibility:"public"},{ref:"refs/heads/feature"},{ref_type:"tag"},{event_name:"pull_request"},{sha:"d".repeat(40)},{workflow_sha:"d".repeat(40)},{job_workflow_sha:"d".repeat(40)},{job_workflow_ref:"Open-Tamin/.github/.github/workflows/release-handoff.yml@refs/heads/main"},{run_id:"124"},{run_attempt:"2"},{aud:artifactAudience("e".repeat(64))},{iss:"https://evil.test"},{exp:now},{nbf:now+1},{iat:now+100},{exp:now+10000},{jti:""}])await assert.rejects(verifyHandoff(input(change)),/HANDOFF_DENIED/);
 await assert.rejects(verifyHandoff({...input(),verifiedDigest:"e".repeat(64)}),/HANDOFF_DENIED/);
 await assert.rejects(verifyHandoff({...input(),policy:{...policy,workflowSha:"main"}}),/HANDOFF_DENIED/);
});
test("forged signature, unsigned or alternate key URL, missing keys and ambiguous keys deny",async()=>{
 const args=input();const parts=args.jwt.split(".");parts[2]=Buffer.alloc(256).toString("base64url");
 await assert.rejects(verifyHandoff({...args,jwt:parts.join(".")}),/signature/);
 for(const header of [{alg:"none"},{jku:"https://evil.test"},{kid:"missing"},{crit:["unknown"]}])await assert.rejects(verifyHandoff(input({},header)),/HANDOFF_DENIED/);
 await assert.rejects(verifyHandoff({...args,fetcher:async()=>new Response(JSON.stringify({keys:[jwk,jwk]}))}),/ambiguous/);
 await assert.rejects(verifyHandoff({...args,fetcher:async()=>new Response("failure",{status:503})}),/unavailable/);
 let reads=0;await assert.rejects(verifyHandoff({...args,clock:()=>reads++?now+300:now}),/expired during/);
});
test("no receipt without durable atomic reservation; replay cannot re-admit",async()=>{
 await assert.rejects(reserveHandoff(input(),{}),/durable/);
 const seen=new Set(),store={async reserve(r){if(seen.has(r.token_id))return false;seen.add(r.token_id);return true;}};
 assert.equal((await reserveHandoff(input(),store)).deployment_allowed,false);
 await assert.rejects(reserveHandoff(input(),store),/replay/);
});
