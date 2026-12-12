// One private staging rail. All durable effects follow verified exact-run admission.
// No deployment credential, executable artifact evaluation, public read or approval route.
import {verifyHandoff} from "./handoff.mjs";
const CAP=8*1024*1024;
const isSha=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const decimal=v=>typeof v==="string"&&/^[1-9][0-9]{0,19}$/.test(v);
const hex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,"0")).join("");
const deny=()=>{throw Error("HANDOFF_STAGE_DENIED");};
const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"}});
async function bytes(request){
 const raw=request.headers.get("content-length");
 if(!raw||!decimal(raw)||Number(raw)>CAP||!request.body)deny();
 const n=Number(raw),data=new Uint8Array(n),reader=request.body.getReader();let pos=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;if(pos+value.byteLength>n){await reader.cancel();deny();}data.set(value,pos);pos+=value.byteLength;}}finally{reader.releaseLock();}
 if(pos!==n)deny();return data;
}
function match(row,p){return row?.source_sha===p.source_sha&&row?.workflow_sha===p.workflow_sha&&row?.artifact_sha256===p.artifact_sha256;}
async function approval(db,id,attempt){
 return db.prepare("SELECT source_sha,workflow_sha,run_id,run_attempt,expires_at FROM handoff_approvals WHERE run_id=? AND run_attempt=?").bind(id,attempt).first();
}
export async function stageHandoff(request,{DB:db,ARTIFACTS:bucket},{clock=()=>Math.floor(Date.now()/1000),fetcher=fetch}={}){
 const url=new URL(request.url);
 if(request.method!=="POST"||url.pathname!=="/v1/handoff"||url.search)return json(404,{ok:false});
 try{
  const id=request.headers.get("x-run-id"),attempt=request.headers.get("x-run-attempt"),digest=request.headers.get("x-artifact-sha256"),auth=request.headers.get("authorization");
  if(!decimal(id)||!decimal(attempt)||!isSha(digest)||!auth?.startsWith("Bearer ")||auth.length>16400||request.headers.get("content-type")!=="application/gzip")deny();
  const approved=await approval(db,id,attempt),now=clock();
  if(!approved||!Number.isSafeInteger(approved.expires_at)||approved.expires_at<=now)deny();
  const policy={sourceSha:approved.source_sha,workflowSha:approved.workflow_sha,runId:id,runAttempt:attempt};
  // Authenticate the claimed content digest before accepting any bytes, then verify actual bytes.
  const proof=await verifyHandoff({jwt:auth.slice(7),verifiedDigest:digest,policy,clock,fetcher});
  const content=await bytes(request);
  if(hex(await crypto.subtle.digest("SHA-256",content))!==digest)deny();
  if(content[0]!==31||content[1]!==139)deny();
  const time=clock();if(time>=proof.expires_at||time>=approved.expires_at)deny();
  // Conditional reservation is one statement, binds current approval and verifies the proof is still live.
  const inserted=await db.prepare("INSERT INTO handoff_receipts(run_id,run_attempt,source_sha,workflow_sha,artifact_sha256,token_id,reserved_at) SELECT run_id,run_attempt,source_sha,workflow_sha,?,?,? FROM handoff_approvals WHERE run_id=? AND run_attempt=? AND source_sha=? AND workflow_sha=? AND expires_at>? AND ?>? ON CONFLICT DO NOTHING").bind(digest,proof.token_id,time,id,attempt,proof.source_sha,proof.workflow_sha,time,proof.expires_at,time).run();
  if(inserted?.success!==true)deny();
  const receipt=await db.prepare("SELECT source_sha,workflow_sha,artifact_sha256 FROM handoff_receipts WHERE run_id=? AND run_attempt=?").bind(id,attempt).first();
  if(!match(receipt,proof))deny();
  // Content-addressed immutable object. If interrupted after put, retry recovers via head and matching checksum.
  const key="source/"+proof.source_sha+"/"+id+"/"+attempt+"/"+digest+".tar.gz";
  const current=clock();if(current>=proof.expires_at||current>=approved.expires_at)deny();
  const object=await bucket.put(key,content,{onlyIf:new Headers({"if-none-match":"*"}),sha256:digest,httpMetadata:{contentType:"application/gzip"}});
  const observed=object??await bucket.head(key);
  if(!observed||!observed.checksums?.sha256||hex(observed.checksums.sha256)!==digest||observed.size!==content.byteLength)deny();
  const finished=clock();
  // No deployment permission, even after readback. One immutable checkpoint per approved run.
  const stored=await db.prepare("INSERT INTO handoff_staged(run_id,run_attempt,artifact_sha256,staged_at) SELECT run_id,run_attempt,artifact_sha256,? FROM handoff_receipts WHERE run_id=? AND run_attempt=? AND artifact_sha256=? ON CONFLICT DO NOTHING").bind(finished,id,attempt,digest).run();
  if(stored?.success!==true)deny();
  const checkpoint=await db.prepare("SELECT artifact_sha256 FROM handoff_staged WHERE run_id=? AND run_attempt=?").bind(id,attempt).first();
  if(checkpoint?.artifact_sha256!==digest)deny();
  return json(200,{ok:true,stage:"staged",source_sha:proof.source_sha,artifact_sha256:digest,run_id:id,run_attempt:attempt,deployment_allowed:false});
 }catch{ // Deliberately no private bytes, JWT, storage errors or identity details in response.
  return json(403,{ok:false,error:"handoff_denied"});
 }
}
export default {fetch:(request,env)=>stageHandoff(request,env)};
