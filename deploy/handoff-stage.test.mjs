import {test,before} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {generateKeyPairSync,sign,createHash} from "node:crypto";
import {gzipSync} from "node:zlib";
import {readFileSync} from "node:fs";
import {stageHandoff} from "./handoff-stage.mjs";
import {artifactAudience} from "./handoff.mjs";
const now=1797000000,source="a".repeat(40),workflow="b".repeat(40),payload=gzipSync(Buffer.from("private fixture"));
const sha=b=>createHash("sha256").update(b).digest("hex"),digest=sha(payload);
let pair,jwk;
before(()=>{pair=generateKeyPairSync("rsa",{modulusLength:2048});jwk={...pair.publicKey.export({format:"jwk"}),kid:"test",alg:"RS256",use:"sig"};});
const enc=x=>Buffer.from(JSON.stringify(x)).toString("base64url");
function token(hash=digest,changes={}){
 const claims={iss:"https://token.actions.githubusercontent.com",aud:artifactAudience(hash),repository:"Open-Tamin/platform",repository_id:"1450720403",repository_owner_id:"350848052",repository_visibility:"private",ref:"refs/heads/main",ref_type:"branch",event_name:"push",sha:source,workflow_sha:source,job_workflow_sha:workflow,job_workflow_ref:"Open-Tamin/.github/.github/workflows/release-handoff.yml@"+workflow,run_id:"123",run_attempt:"1",iat:now-1,nbf:now-1,exp:now+300,jti:"fixture-token-123456",sub:"repo:Open-Tamin/platform:ref:refs/heads/main",...changes};
 const text=enc({alg:"RS256",kid:"test"})+"."+enc(claims);
 return text+"."+sign("RSA-SHA256",Buffer.from(text),pair.privateKey).toString("base64url");
}
const options={clock:()=>now,fetcher:async()=>new Response(JSON.stringify({keys:[jwk]}))};
function world(t,kind="source"){
 const raw=new DatabaseSync(":memory:");raw.exec("PRAGMA foreign_keys=ON;");raw.exec(readFileSync(new URL("./migrations/0001_handoff.sql",import.meta.url),"utf8"));raw.exec(readFileSync(new URL("./migrations/0002_handoff_worm.sql",import.meta.url),"utf8"));raw.exec(readFileSync(new URL("./migrations/0003_handoff_artifact_kind.sql",import.meta.url),"utf8"));raw.exec("PRAGMA recursive_triggers=OFF;");
 raw.prepare("INSERT INTO handoff_approvals(source_sha,workflow_sha,run_id,run_attempt,expires_at,evidence_ref,artifact_kind) VALUES(?,?,?,?,?,?,?)").run(source,workflow,"123","1",now+600,"fixture-ci",kind);
 t.after(()=>raw.close());
 let failCheckpoint=false,failPut=false,puts=0;
 const db={prepare(sql){return{bind(...args){return{async first(){return raw.prepare(sql).get(...args)??null;},async run(){if(failCheckpoint&&sql.startsWith("INSERT INTO handoff_staged"))throw Error("injected");raw.prepare(sql).run(...args);return {success:true};}}}}}};
 const objects=new Map();
 const bucket={async put(key,bytes,opts){puts++;if(failPut)throw Error("injected");assert.equal(opts.onlyIf.get("if-none-match"),"*");assert.equal(sha(bytes),opts.sha256);if(objects.has(key))return null;const data={size:bytes.byteLength,checksums:{sha256:Buffer.from(sha(bytes),"hex")}};objects.set(key,data);return data;},async head(key){return objects.get(key)??null;}};
 return {raw,env:{DB:db,ARTIFACTS:bucket},objects,puts:()=>puts,failCheckpoint:v=>{failCheckpoint=v},failPut:v=>{failPut=v}};
}
function request({body=payload,hash=digest,jwt=token(hash),headers={},path="/v1/handoff",method="POST"}={}){
 return new Request("https://release-ingress.opentamin.com"+path,{method,headers:{"content-type":"application/gzip","content-length":String(body.byteLength),"x-run-id":"123","x-run-attempt":"1","x-artifact-sha256":hash,authorization:"Bearer "+jwt,...headers},...(method==="POST"?{body}:{})});
}
const count=(w,table)=>w.raw.prepare("SELECT COUNT(*) AS n FROM "+table).get().n;
test("signed exact archive is reserved before immutable private storage and returns only staged evidence",async t=>{
 const w=world(t),r=await stageHandoff(request(),w.env,options);
 assert.equal(r.status,200);const receipt=await r.json();assert.equal(receipt.deployment_allowed,false);assert.equal(receipt.artifact_sha256,digest);
 assert.equal(count(w,"handoff_receipts"),1);assert.equal(count(w,"handoff_staged"),1);assert.equal(w.objects.size,1);
 assert.throws(()=>w.raw.exec("DELETE FROM handoff_receipts"),/immutable/);
 assert.throws(()=>w.raw.exec("UPDATE handoff_staged SET staged_at=0"),/immutable/);
 const retry=await stageHandoff(request(),w.env,options);assert.equal(retry.status,200);assert.equal(w.objects.size,1);assert.equal(count(w,"handoff_staged"),1);
});
test("bad source, bytes, method, expiry, size, and unapproved attempts cannot write any artifact",async t=>{
 const w=world(t);
 for(const req of [request({jwt:token(digest,{sha:"d".repeat(40)})}),request({body:gzipSync("other")}),request({headers:{"x-run-attempt":"2"}}),request({headers:{"content-length":"8388609"}}),request({headers:{"content-length":"1"}}),request({jwt:token(digest,{exp:now})}),request({path:"/v1/handoff?x=1"}),request({method:"GET"})]){
  const r=await stageHandoff(req,w.env,options);assert.ok(r.status>=400);
 }
 assert.equal(w.puts(),0);assert.equal(count(w,"handoff_receipts"),0);assert.equal(count(w,"handoff_staged"),0);
});
test("interrupted put or staged checkpoint recovers identically, changed artifact cannot overwrite",async t=>{
 const w=world(t);w.failPut(true);
 assert.equal((await stageHandoff(request(),w.env,options)).status,403);assert.equal(count(w,"handoff_receipts"),1);assert.equal(w.objects.size,0);
 w.failPut(false);w.failCheckpoint(true);
 assert.equal((await stageHandoff(request(),w.env,options)).status,403);assert.equal(w.objects.size,1);assert.equal(count(w,"handoff_staged"),0);
 const other=gzipSync("different"),hash=sha(other);
 assert.equal((await stageHandoff(request({body:other,hash,jwt:token(hash,{jti:"fixture-other-token"})}),w.env,options)).status,403);
 w.failCheckpoint(false);
 const res=await stageHandoff(request({jwt:token(digest,{jti:"fixture-retry-token"})}),w.env,options);
 assert.equal(res.status,200);assert.equal(count(w,"handoff_receipts"),1);assert.equal(count(w,"handoff_staged"),1);assert.equal(w.objects.size,1);
});
test("two concurrent submissions cannot create duplicate receipts or staged objects",async t=>{
 const w=world(t);const r=await Promise.all([stageHandoff(request(),w.env,options),stageHandoff(request(),w.env,options)]);
 assert.ok(r.every(x=>x.status===200));assert.equal(count(w,"handoff_receipts"),1);assert.equal(count(w,"handoff_staged"),1);assert.equal(w.objects.size,1);
});

test("WORM forbids replacement even without recursive triggers and preserves retry",async t=>{
 const w=world(t);
 assert.equal((await stageHandoff(request(),w.env,options)).status,200);
 for(const table of ["handoff_approvals","handoff_receipts","handoff_staged"]){
  assert.throws(()=>w.raw.exec("INSERT OR REPLACE INTO "+table+" SELECT * FROM "+table),/immutable/);
  assert.equal(count(w,table),1);
 }
 assert.equal((await stageHandoff(request(),w.env,options)).status,200);
});
test("denial diagnostics distinguish missing admission, verified claim mismatch and storage failure without disclosure",async t=>{
 const w=world(t),events=[],opt={...options,diagnostic:e=>events.push(e)};
 for(const [req,phase,code] of [
  [request({headers:{"x-run-attempt":"2"}}),"approval","approval_missing_or_expired"],
  [request({jwt:token(digest,{sha:"d".repeat(40)})}),"verification","source_run"],
  [request({headers:{"content-length":"1"}}),"body","body_overflow"],
  [request({headers:{"authorization":"Bearer private-test-value"}}),"verification","jwt_format"]
 ]){
  const r=await stageHandoff(req,w.env,opt);
  assert.equal(r.status,403);assert.deepEqual(await r.json(),{ok:false,error:"handoff_denied"});
  assert.deepEqual(events.at(-1),{event:"opentamin.handoff.denied",phase,code});
 }
 w.failPut(true);
 assert.equal((await stageHandoff(request(),w.env,opt)).status,403);
 assert.deepEqual(events.at(-1),{event:"opentamin.handoff.denied",phase:"object",code:"dependency_or_internal_failure"});
 assert.ok(!JSON.stringify(events).includes("private-test-value"));
 assert.ok(!JSON.stringify(events).includes(source));
});


test("deployed Cloudflare runtime explicitly enables the redirect refusal used by verifier",()=>{
 const config=readFileSync(new URL("./wrangler.toml",import.meta.url),"utf8");
 assert.match(config,/^compatibility_flags\s*=\s*\["fetch_redirect_error"\]\s*$/m);
});
test("issuer transport exception is a typed fail-closed refusal, not an opaque internal failure",async t=>{
 const w=world(t),events=[];
 const response=await stageHandoff(request(),w.env,{...options,fetcher:async()=>{throw new TypeError("private runtime exception");},diagnostic:e=>events.push(e)});
 assert.equal(response.status,403);assert.deepEqual(events,[{event:"opentamin.handoff.denied",phase:"verification",code:"issuer_keys_unavailable"}]);
 assert.equal(count(w,"handoff_receipts"),0);assert.equal(w.objects.size,0);
});

test("build and source approvals cannot be interchanged; build has separate audience and object key",async t=>{
 const w=world(t,"release-build");
 assert.equal((await stageHandoff(request(),w.env,options)).status,403);
 assert.equal((await stageHandoff(request({headers:{"x-artifact-kind":"release-build"}}),w.env,options)).status,403);
 assert.equal(w.puts(),0);
 const args={headers:{"x-artifact-kind":"release-build"},jwt:token(digest,{aud:artifactAudience(digest,"release-build")})};
 const r=await stageHandoff(request(args),w.env,options);
 assert.equal(r.status,200);assert.equal((await r.json()).artifact_kind,"release-build");
 assert.ok([...w.objects.keys()][0].startsWith("release-build/"));
 assert.equal((await stageHandoff(request(args),w.env,options)).status,200);
 assert.equal(count(w,"handoff_receipts"),1);
 const old=world(t);
 assert.equal((await stageHandoff(request(args),old.env,options)).status,403);
 assert.equal(old.puts(),0);
});

test("authenticated readiness is read-only, rejects unapproved and cross-kind attempts, then allows the exact stage",async t=>{
 const w=world(t,"release-build"),events=[],opt={...options,diagnostic:e=>events.push(e)};
 const jwt=token(digest,{aud:artifactAudience(digest,"release-build")});
 const headers={"x-run-id":"123","x-run-attempt":"1","x-artifact-sha256":digest,"x-artifact-kind":"release-build",authorization:"Bearer "+jwt};
 const ready=(overrides={},body=undefined)=>new Request("https://release-ingress.opentamin.com/v1/handoff/readiness",{method:"POST",headers:{...headers,...overrides},...(body===undefined?{}:{body})});
 for(const req of [ready({"x-run-attempt":"2"}),ready({"x-artifact-kind":"source"}),ready({authorization:"Bearer invalid"}),ready({},payload),ready({authorization:"Bearer "+token(digest,{aud:artifactAudience(digest,"release-build"),exp:now+119})})]){
  assert.equal((await stageHandoff(req,w.env,opt)).status,403);
 }
 assert.ok(!events.some(e=>e.code==="approval_missing_or_expired"));
 const response=await stageHandoff(ready(),w.env,opt);assert.equal(response.status,200);
 assert.deepEqual(await response.json(),{ok:true,stage:"ready-to-stage",source_sha:source,artifact_sha256:digest,artifact_kind:"release-build",run_id:"123",run_attempt:"1",deployment_allowed:false});
 assert.equal(count(w,"handoff_receipts"),0);assert.equal(count(w,"handoff_staged"),0);assert.equal(w.puts(),0);
 const final=await stageHandoff(request({jwt,headers:{"x-artifact-kind":"release-build"}}),w.env,opt);
 assert.equal(final.status,200);assert.equal(count(w,"handoff_receipts"),1);assert.equal(count(w,"handoff_staged"),1);
});
test("attestor waits boundedly for exact readiness before one private payload upload",()=>{
 const yaml=readFileSync(new URL("../.github/workflows/release-handoff.yml",import.meta.url),"utf8");
 const at=yaml.indexOf("  attest:\n");assert.ok(at>0);const job=yaml.slice(at);
 assert.match(job,/timeout-minutes: 15/);
 assert.match(job,/deadline=\$\(\(SECONDS\+480\)\)/);
 assert.match(job,/while \[ "\$SECONDS" -lt "\$deadline" \]/);
 assert.match(job,/ready-to-stage/);
 assert.ok(job.indexOf('"$HANDOFF_URL/readiness"')<job.indexOf('--data-binary "@$file"'));
 assert.equal((job.match(/--data-binary "@\$file"/g)||[]).length,1);
 assert.match(job,/test "\$ready" = yes/);
 assert.doesNotMatch(job,/--location|--insecure/);
});


test("archive proves exact main CI itself and never re-runs the caller's tests",()=>{
 const yaml=readFileSync(new URL("../.github/workflows/release-handoff.yml",import.meta.url),"utf8");
 const job=yaml.slice(yaml.indexOf("  archive:\n"),yaml.indexOf("  attest:\n"));assert.ok(job.length>0);
 assert.match(job,/actions: read/);
 assert.match(job,/actions\/workflows\/test\.yml\/runs/);
 assert.match(job,/head_sha="\$GITHUB_SHA"/);
 assert.match(job,/test \(ubuntu-24\.04\)/);assert.match(job,/visual \(ubuntu-24\.04\)/);
 assert.ok(job.indexOf("Prove the exact candidate")<job.indexOf("Compile every canonical release Worker"));
 assert.doesNotMatch(job,/npm test|qa:visual|playwright install|sleep /);
});

test("runtime empty POST stream is accepted, but nonempty, stalled or contradictory body is denied",async t=>{
 const w=world(t,"release-build"),events=[],opt={...options,diagnostic:e=>events.push(e)};
 const jwt=token(digest,{aud:artifactAudience(digest,"release-build")});
 const headers={"x-run-id":"123","x-run-attempt":"1","x-artifact-sha256":digest,"x-artifact-kind":"release-build",authorization:"Bearer "+jwt};
 const stream=chunks=>new ReadableStream({start(c){for(const chunk of chunks)c.enqueue(chunk);c.close();}});
 const ready=(body,extra={})=>new Request("https://release-ingress.opentamin.com/v1/handoff/readiness",{method:"POST",headers:{...headers,...extra},body,duplex:"half"});
 for(const req of [ready(stream([]),{"content-length":"0"}),ready(stream([])),ready(stream([new Uint8Array(0)]),{"content-length":"0"})]){
  assert.equal((await stageHandoff(req,w.env,opt)).status,200);
 }
 for(const req of [ready(stream([new Uint8Array([1])]),{"content-length":"0"}),ready(stream([new Uint8Array([1])])),ready(stream([]),{"content-length":"1"}),ready(stream([new Uint8Array(0),new Uint8Array(0),new Uint8Array([1])])),ready(new ReadableStream({start(){}}),{"content-length":"0"})]){
  assert.equal((await stageHandoff(req,w.env,opt)).status,403);assert.equal(events.at(-1).code,"readiness_body");
 }
 assert.equal(count(w,"handoff_receipts"),0);assert.equal(count(w,"handoff_staged"),0);assert.equal(w.puts(),0);
});
