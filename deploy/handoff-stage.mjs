// One private staging rail. All durable effects follow verified exact-run admission.
// No deployment credential, executable artifact evaluation, public read or approval route.
import {verifyHandoff,handoffDiagnostic,artifactKind} from "./handoff.mjs";
const CAPS=Object.freeze({source:8*1024*1024,"release-build":32*1024*1024});
const isSha=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const decimal=v=>typeof v==="string"&&/^[1-9][0-9]{0,19}$/.test(v);
const hex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,"0")).join("");
class StageDenied extends Error {constructor(code){super("HANDOFF_STAGE_DENIED");this.code=code;}}
const deny=(code="stage_refusal")=>{throw new StageDenied(code);};
const logDiagnostic=event=>console.warn(JSON.stringify(event));
const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"}});
// Workers may expose a stream for an empty POST (Content-Length: 0).
// Inspect only a bounded prefix, never buffer a readiness payload or trust its header alone.
async function assertEmptyReadiness(request){
 if(![null,"0"].includes(request.headers.get("content-length")))deny("readiness_body");
 if(!request.body)return;
 const reader=request.body.getReader();let timer;
 try{
  const empty=await Promise.race([(async()=>{
   for(let i=0;i<2;i++){const part=await reader.read();if(part.done)return true;if(part.value?.byteLength!==0)return false;}
   return false;
  })(),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),2000);})]);
  if(!empty)deny("readiness_body");
 }finally{clearTimeout(timer);void reader.cancel().catch(()=>{});reader.releaseLock();}
}
async function bytes(request,cap){
 const raw=request.headers.get("content-length");
 if(!raw||!decimal(raw)||Number(raw)>cap||!request.body)deny("body_length");
 const n=Number(raw),data=new Uint8Array(n),reader=request.body.getReader();let pos=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;if(pos+value.byteLength>n){await reader.cancel();deny("body_overflow");}data.set(value,pos);pos+=value.byteLength;}}finally{reader.releaseLock();}
 if(pos!==n)deny("body_truncated");return data;
}
function match(row,p){return row?.source_sha===p.source_sha&&row?.workflow_sha===p.workflow_sha&&row?.artifact_sha256===p.artifact_sha256;}
async function approval(db,id,attempt){
 return db.prepare("SELECT source_sha,workflow_sha,run_id,run_attempt,expires_at,artifact_kind FROM handoff_approvals WHERE run_id=? AND run_attempt=?").bind(id,attempt).first();
}
export async function stageHandoff(request,{DB:db,ARTIFACTS:bucket},{clock=()=>Math.floor(Date.now()/1000),fetcher=fetch,diagnostic=logDiagnostic}={}){
 const url=new URL(request.url);
 const readiness=url.pathname==="/v1/handoff/readiness";
 if(request.method!=="POST"||(!readiness&&url.pathname!=="/v1/handoff")||url.search)return json(404,{ok:false});
 let phase="request";
 try{
  const id=request.headers.get("x-run-id"),attempt=request.headers.get("x-run-attempt"),digest=request.headers.get("x-artifact-sha256"),auth=request.headers.get("authorization");
  if(!decimal(id)||!decimal(attempt)||!isSha(digest))deny("request_identity");
  if(!auth?.startsWith("Bearer ")||auth.length>16400)deny("authorization_header");
  if(readiness)await assertEmptyReadiness(request);
  else if(request.headers.get("content-type")!=="application/gzip")deny("content_type");
  phase="approval";
  const approved=await approval(db,id,attempt),now=clock();
  if(!approved||!Number.isSafeInteger(approved.expires_at)||approved.expires_at<=now)deny("approval_missing_or_expired");
  const kind=request.headers.get("x-artifact-kind")??"source";
  if(!artifactKind(kind)||approved.artifact_kind!==kind)deny("artifact_kind_mismatch");
  const policy={sourceSha:approved.source_sha,workflowSha:approved.workflow_sha,runId:id,runAttempt:attempt,artifactKind:kind};
  // Authenticate the claimed content digest before accepting any bytes, then verify actual bytes.
  phase="verification";
  const proof=await verifyHandoff({jwt:auth.slice(7),verifiedDigest:digest,policy,clock,fetcher});
  if(readiness){
   // Pure observation: same signed proof and exact independent approval, no bytes, no writes.
   const at=clock();if(Math.min(approved.expires_at,proof.expires_at)<=at+120)deny("readiness_expiry");
   return json(200,{ok:true,stage:"ready-to-stage",source_sha:proof.source_sha,artifact_sha256:digest,artifact_kind:kind,run_id:id,run_attempt:attempt,deployment_allowed:false});
  }
  phase="body";
  const content=await bytes(request,CAPS[kind]);
  if(hex(await crypto.subtle.digest("SHA-256",content))!==digest)deny("digest_mismatch");
  if(content[0]!==31||content[1]!==139)deny("gzip_format");
  const time=clock();if(time>=proof.expires_at||time>=approved.expires_at)deny("approval_expired");
  // Conditional reservation is one statement, binds current approval and verifies the proof is still live.
  phase="reservation";
  const inserted=await db.prepare("INSERT INTO handoff_receipts(run_id,run_attempt,source_sha,workflow_sha,artifact_sha256,token_id,reserved_at) SELECT run_id,run_attempt,source_sha,workflow_sha,?,?,? FROM handoff_approvals WHERE run_id=? AND run_attempt=? AND source_sha=? AND workflow_sha=? AND artifact_kind=? AND expires_at>? AND ?>? AND NOT EXISTS(SELECT 1 FROM handoff_receipts WHERE run_id=? AND run_attempt=?) ON CONFLICT DO NOTHING").bind(digest,proof.token_id,time,id,attempt,proof.source_sha,proof.workflow_sha,kind,time,proof.expires_at,time,id,attempt).run();
  if(inserted?.success!==true)deny("receipt_write");
  const receipt=await db.prepare("SELECT source_sha,workflow_sha,artifact_sha256 FROM handoff_receipts WHERE run_id=? AND run_attempt=?").bind(id,attempt).first();
  if(!match(receipt,proof))deny("receipt_conflict");
  // Content-addressed immutable object. If interrupted after put, retry recovers via head and matching checksum.
  phase="object";
  const key=kind+"/"+proof.source_sha+"/"+id+"/"+attempt+"/"+digest+".tar.gz";
  const current=clock();if(current>=proof.expires_at||current>=approved.expires_at)deny("approval_expired");
  const object=await bucket.put(key,content,{onlyIf:new Headers({"if-none-match":"*"}),sha256:digest,httpMetadata:{contentType:"application/gzip"}});
  const observed=object??await bucket.head(key);
  if(!observed||!observed.checksums?.sha256||hex(observed.checksums.sha256)!==digest||observed.size!==content.byteLength)deny("object_readback");
  const finished=clock();
  // No deployment permission, even after readback. One immutable checkpoint per approved run.
  phase="checkpoint";
  const stored=await db.prepare("INSERT INTO handoff_staged(run_id,run_attempt,artifact_sha256,staged_at) SELECT run_id,run_attempt,artifact_sha256,? FROM handoff_receipts WHERE run_id=? AND run_attempt=? AND artifact_sha256=? AND NOT EXISTS(SELECT 1 FROM handoff_staged WHERE run_id=? AND run_attempt=?) ON CONFLICT DO NOTHING").bind(finished,id,attempt,digest,id,attempt).run();
  if(stored?.success!==true)deny("checkpoint_write");
  const checkpoint=await db.prepare("SELECT artifact_sha256 FROM handoff_staged WHERE run_id=? AND run_attempt=?").bind(id,attempt).first();
  if(checkpoint?.artifact_sha256!==digest)deny();
  return json(200,{ok:true,stage:"staged",source_sha:proof.source_sha,artifact_sha256:digest,artifact_kind:kind,run_id:id,run_attempt:attempt,deployment_allowed:false});
 }catch(error){ // Fixed operational evidence only; no raw exception, token, claim, bytes or untrusted header.
  const code=error instanceof StageDenied?error.code:handoffDiagnostic(error);
  // An absent approval during readiness polling is expected, not a failed transfer.
  if(!(readiness&&code==="approval_missing_or_expired"))try{diagnostic({event:"opentamin.handoff.denied",phase,code});}catch{ /* A diagnostic sink failure must not alter the fail-closed response. */ }
  return json(403,{ok:false,error:"handoff_denied"});
 }
}
export default {fetch:(request,env)=>stageHandoff(request,env)};
