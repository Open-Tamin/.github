// One immutable reviewed release request, consumed by the existing protected owner workflow.
// A push request is valid only for the exact reviewed source main SHA. No source write or production effect.
import { readFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
export function resolveRequest({event,sourceSha,requested,operation,reason}){
 if(!/^[a-f0-9]{40}$/.test(sourceSha||""))throw Error("invalid reviewed source SHA");
 if(event==="push"){
  if(requested?.schema!=="opentamin.release-request.v1"||requested.source_sha!==sourceSha)throw Error("release request source SHA differs from reviewed main");
  operation=requested.operation;reason=requested.reason;
 }else if(event!=="workflow_dispatch")throw Error("unsupported release trigger");
 if(!["release","adopt-existing"].includes(operation)||typeof reason!=="string"||reason.trim().length<8||reason.length>240||/[\r\n]/.test(reason))throw Error("invalid reviewed release intent");
 return {operation,reason};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 const e=process.env;
 if(e.GITHUB_REPOSITORY!=="Open-Tamin/.github"||e.GITHUB_REF!=="refs/heads/main"||!e.GITHUB_OUTPUT)throw Error("owner main required");
 const requested=e.GITHUB_EVENT_NAME==="push"?JSON.parse(readFileSync(new URL("./release-request.json",import.meta.url),"utf8")):null;
 const result=resolveRequest({event:e.GITHUB_EVENT_NAME,sourceSha:e.SOURCE_SHA,requested,operation:e.REQUEST_OPERATION,reason:e.REQUEST_REASON});
 appendFileSync(e.GITHUB_OUTPUT,`operation=${result.operation}\nreason=${result.reason}\n`);
}
