// Credential-free source handoff verifier. An admission receipt is NOT deployment permission.
// Trusted controller supplies approved source + pinned reusable workflow policy, never the uploader.
const ISSUER="https://token.actions.githubusercontent.com";
const JWKS=ISSUER+"/.well-known/jwks";
const sha40=v=>typeof v==="string"&&/^[a-f0-9]{40}$/.test(v);
const sha64=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const decimal=v=>typeof v==="string"&&/^[1-9][0-9]{0,19}$/.test(v);
const b64=v=>typeof v==="string"&&/^[A-Za-z0-9_-]+$/.test(v);
class HandoffDenied extends Error {
 constructor(reason){super("HANDOFF_DENIED: "+reason);this.name="HandoffDenied";this.reason=reason;}
}
const deny=reason=>{throw new HandoffDenied(reason);};
// All reasons originate in this verifier's fixed strings; never return claims or raw exceptions.
export function handoffDiagnostic(error){
 if(!(error instanceof HandoffDenied))return "dependency_or_internal_failure";
 const codes={
  "invalid JWT encoding":"jwt_encoding","noncanonical JWT encoding":"jwt_encoding","invalid JWT object":"jwt_object",
  "artifact digest":"digest_format","approved exact run and workflow required":"approval_policy",
  "issuer or artifact audience mismatch":"issuer_or_audience","source identity or ref mismatch":"source_identity",
  "unapproved source run":"source_run","unpinned reusable attestor":"attestor_pin",
  "expired or invalid JWT time":"jwt_time","missing token identity":"token_identity",
  "issuer keys unavailable":"issuer_keys_unavailable","issuer keys too large":"issuer_keys_size","invalid issuer keys":"issuer_keys_invalid",
  "missing or oversized proof":"jwt_size","invalid JWT":"jwt_format","unsupported JWT header":"jwt_header",
  "issuer key missing or ambiguous":"issuer_key_match","invalid issuer key":"issuer_key_invalid","weak issuer key":"issuer_key_weak",
  "signature verification failed":"jwt_signature","proof expired during verification":"jwt_expiry",
  "durable atomic receipt store required":"reservation_store","replay or durable reservation failed":"reservation_refused"
 };
 return codes[error.reason]??"verifier_refusal";
}
const decode=s=>{
 if(!b64(s))deny("invalid JWT encoding");
 const bytes=Uint8Array.from(atob(s.replaceAll("-","+").replaceAll("_","/")),c=>c.charCodeAt(0));
 const encoded=btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
 if(encoded!==s)deny("noncanonical JWT encoding");
 return bytes;
};
const object=s=>{try{const v=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(decode(s)));if(!v||Array.isArray(v)||typeof v!=="object")deny("invalid JWT object");return v;}catch{deny("invalid JWT object");}};
export const artifactKind=v=>v==="source"||v==="release-build";
export const artifactAudience=(digest,kind="source")=>{
 if(!sha64(digest)||!artifactKind(kind))deny("artifact digest");
 return "urn:opentamin:release-handoff:v1:"+(kind==="source"?"":kind+":")+"sha256:"+digest;
};
function trustedPolicy(policy){
 if(!policy||!sha40(policy.sourceSha)||!sha40(policy.workflowSha)||!decimal(policy.runId)||!decimal(policy.runAttempt)||!artifactKind(policy.artifactKind??"source"))deny("approved exact run and workflow required");
 // Immutable GitHub identifiers, not names alone; source remains private.
 return Object.freeze({sourceSha:policy.sourceSha,workflowSha:policy.workflowSha,runId:policy.runId,runAttempt:policy.runAttempt,artifactKind:policy.artifactKind??"source"});
}
function validateClaims(c,p,digest,now){
 if(c.iss!==ISSUER||c.aud!==artifactAudience(digest,p.artifactKind))deny("issuer or artifact audience mismatch");
 if(c.repository!=="Open-Tamin/platform"||c.repository_id!=="1450720403"||c.repository_owner_id!=="350848052"||c.ref!=="refs/heads/main"||c.ref_type!=="branch"||c.repository_visibility!=="private")deny("source identity or ref mismatch");
 if(!["push","workflow_dispatch"].includes(c.event_name)||c.sha!==p.sourceSha||c.workflow_sha!==p.sourceSha||c.run_id!==p.runId||c.run_attempt!==p.runAttempt)deny("unapproved source run");
 if(c.job_workflow_sha!==p.workflowSha||c.job_workflow_ref!=="Open-Tamin/.github/.github/workflows/release-handoff.yml@"+p.workflowSha)deny("unpinned reusable attestor");
 if(!Number.isSafeInteger(now)||![c.iat,c.nbf,c.exp].every(Number.isSafeInteger)||c.iat>now+30||c.nbf>now||c.exp<=now||c.exp<=c.iat||c.exp-c.iat>600||c.iat<now-600)deny("expired or invalid JWT time");
 if(typeof c.jti!=="string"||c.jti.length<16||c.jti.length>128||!c.sub||typeof c.sub!=="string")deny("missing token identity");
 return Object.freeze({schema:"opentamin.release-handoff-proof.v1",source_sha:p.sourceSha,workflow_sha:p.workflowSha,run_id:p.runId,run_attempt:p.runAttempt,artifact_sha256:digest,artifact_kind:p.artifactKind,token_id:c.jti,expires_at:c.exp,stage:p.artifactKind==="source"?"verified-source-handoff":"verified-build-handoff",deployment_allowed:false});
}
async function fetchKeys(fetcher){
 let response;
 try{response=await fetcher(JWKS,{method:"GET",redirect:"error",signal:AbortSignal.timeout(8000)});}catch{deny("issuer keys unavailable");}
 if(!response.ok||!response.body)deny("issuer keys unavailable");
 const reader=response.body.getReader(),chunks=[];let size=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();deny("issuer keys too large");}chunks.push(value);}}finally{reader.releaseLock();}
 const data=new Uint8Array(size);let at=0;for(const chunk of chunks){data.set(chunk,at);at+=chunk.length;}
 let doc;try{doc=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(data));}catch{deny("invalid issuer keys");}
 if(!Array.isArray(doc?.keys)||doc.keys.length>32)deny("invalid issuer keys");
 return doc.keys;
}
// verifiedDigest is calculated by the trusted staging reader over the actual immutable artifact bytes.
// reserve must atomically enforce unique token ID AND unique source/run/attempt receipt in durable storage.
// This function only verifies the proof. Never expose it as an unguarded deploy endpoint.
export async function verifyHandoff({jwt,verifiedDigest,policy,clock=()=>Math.floor(Date.now()/1000),fetcher=fetch}={}){
 const p=trustedPolicy(policy);
 if(!sha64(verifiedDigest)||typeof jwt!=="string"||jwt.length>16384)deny("missing or oversized proof");
 const parts=jwt.split(".");if(parts.length!==3)deny("invalid JWT");
 const [h,c,s]=parts,header=object(h),claims=object(c);
 if(header.alg!=="RS256"||typeof header.kid!=="string"||!header.kid||header.kid.length>128||["jku","x5u","jwk","crit"].some(k=>Object.hasOwn(header,k)))deny("unsupported JWT header");
 const now=clock();const proof=validateClaims(claims,p,verifiedDigest,now);
 const keys=await fetchKeys(fetcher),matching=keys.filter(k=>k.kid===header.kid);
 if(matching.length!==1)deny("issuer key missing or ambiguous");
 const key=matching[0];
 if(key.kty!=="RSA"||(key.alg&&key.alg!=="RS256")||(key.use&&key.use!=="sig")||!b64(key.n)||!b64(key.e))deny("invalid issuer key");
 const modulus=decode(key.n);if(modulus.length<256||(modulus.length===256&&modulus[0]<128))deny("weak issuer key");
 let verified=false;
 try{const publicKey=await crypto.subtle.importKey("jwk",key,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);verified=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",publicKey,decode(s),new TextEncoder().encode(h+"."+c));}catch{deny("signature verification failed");}
 if(!verified)deny("signature verification failed");
 const after=clock();if(!Number.isSafeInteger(after)||after<now||after>=proof.expires_at)deny("proof expired during verification");
 return proof;
}
export async function reserveHandoff(input,store){
 if(typeof store?.reserve!=="function")deny("durable atomic receipt store required");
 const receipt=await verifyHandoff(input);
 // Store must recheck expiry atomically against its own clock. Never persist JWT or source bytes here.
 const result=await store.reserve(receipt);
 if(result!==true)deny("replay or durable reservation failed");
 return receipt;
}
