// Owner-only recovery of missing monitor credentials. This is not release admission,
// a new deployer, or an exception to healthy-production gates. No code or D1 migration.
// The existing production workflow owns the same concurrency lock and environment.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { CONFIG } from "./opentamin.mjs";

const sha=v=>/^[a-f0-9]{40}$/.test(v||"");
const hex=v=>/^[a-f0-9]{32}$/.test(v||"");
const digest=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const deny=m=>{throw Error("T=0 DENIED: "+m)};
const M=CONFIG.monitor;
const required=()=>[M.manualCredential,...Object.values(M.channels).flat()].sort();
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const sorted=a=>[...a].sort();
const secretOK=(n,v)=>typeof v==="string"&&v.length>0&&v===v.trim()&&
  (n.endsWith("_CHAT_ID")?/^(?:-?\d{3,}|@[A-Za-z][A-Za-z0-9_]{4,})$/.test(v):
    n===M.manualCredential?v.length>=32&&!/\s/.test(v):! /\s/.test(v));
const uniq=a=>new Set(a).size===a.length;

export function sourceContract(root){
  const release=JSON.parse(readFileSync(join(root,"release.json"),"utf8"));
  const resilience=JSON.parse(readFileSync(join(root,"resilience.json"),"utf8"));
  const wrangler=readFileSync(join(root,M.wrangler),"utf8");
  const mon=resilience.monitors?.find(x=>x.id===M.id);
  const channels=(mon?.routes||[]).map(id=>resilience.routes?.find(r=>r.id===id)).filter(r=>r&&!r.deferred).map(r=>r.channel);
  const name=wrangler.match(/^name\s*=\s*"([^"]+)"\s*$/m)?.[1];
  const db=wrangler.match(/^MONITOR_DB_ID\s*=\s*"([^"]+)"\s*$/m)?.[1];
  const watched=(wrangler.match(/^MONITOR_WATCHED_DB_IDS\s*=\s*"([^"]+)"\s*$/m)?.[1]||"").split(",").map(s=>s.trim()).filter(Boolean);
  const cron=wrangler.match(/^crons\s*=\s*\["([^"]+)"\]\s*$/m)?.[1];
  const declared=(wrangler.match(/^MONITOR_ROUTES\s*=\s*"([^"]+)"\s*$/m)?.[1]||"").split(",").map(s=>s.trim()).filter(Boolean);
  if(release.project!==CONFIG.project||release.deployer?.repository!==CONFIG.owner||
     release.deployer?.environment!==CONFIG.environment||
     !["bootstrap","ready"].includes(release.state)||
     !eq(release.workers?.map(w=>w.wrangler),CONFIG.wranglers)||
     !/^[a-z0-9-]+$/.test(release.workers_dev||"")||
     resilience.project!==CONFIG.project||name!==M.worker||
     mon?.kind!=="worker"||mon.worker?.wrangler!==M.wrangler||
     mon.database_binding!=="MONITOR_DB"||mon.dead_man?.provider!=="github-actions"||
     !cron||!uniq(channels)||!eq(sorted(channels),sorted(Object.keys(M.channels)))||
     !eq(sorted(channels),sorted(declared))||
     !/^[a-f0-9-]{36}$/.test(db||"")||watched.length===0||watched.includes(db))
     deny("source monitor/authority contract is not the reviewed scope");
  return {worker:name,db,watched,cron,channels:sorted(channels),state:release.state,
    origin:"https://"+name+"."+release.workers_dev+".workers.dev",
    contractDigest:digest({release,resilience,wrangler})};
}
export function admission({source,sourceSha,inventory,env,reason}){
  const problems=[];
  if(env.GITHUB_ACTIONS!=="true"||env.GITHUB_REPOSITORY!==CONFIG.owner||
     env.GITHUB_REF!=="refs/heads/main"||env.RECOVERY_OPERATION!=="recover-monitor"||
     !/^\d+$/.test(env.GITHUB_RUN_ID||"")||typeof reason!=="string"||reason.trim().length<8)
     problems.push("missing owner main recovery authority");
  if(!sha(sourceSha)||source?.worker!==M.worker)problems.push("invalid immutable source/scope");
  if(!hex(env.CLOUDFLARE_ACCOUNT_ID)||!env.CLOUDFLARE_API_TOKEN)problems.push("protected Cloudflare authority missing");
  if(inventory?.zoneOwned!==true||inventory?.dbOwned!==true||inventory?.worker!==M.worker||
     !sha(inventory?.commit)||!inventory?.rollbackVersion||
     inventory?.currentBuild!==inventory?.commit||inventory?.scheduleOK!==true||
     inventory?.bindingsOK!==true||inventory?.ownerEnvironmentOK!==true||inventory?.origin!==source?.origin||
     !Array.isArray(inventory?.secrets)||!uniq(inventory.secrets))
     problems.push("live ownership/build/rollback/binding inventory incomplete");
  const missing=required().filter(n=>!inventory?.secrets?.includes(n));
  const absent=missing.filter(n=>!secretOK(n,env[n]));
  if(!secretOK(M.manualCredential,env[M.manualCredential])&&!absent.includes(M.manualCredential))
     absent.push(M.manualCredential);
  if(absent.length)problems.push("missing or malformed protected values: "+absent.join(", "));
  return {allowed:problems.length===0,problems,missing};
}
function client(env,fetcher){
  const account=env.CLOUDFLARE_ACCOUNT_ID,token=env.CLOUDFLARE_API_TOKEN;
  if(!hex(account)||!token)deny("protected Cloudflare authority missing");
  const prefix="https://api.cloudflare.com/client/v4";
  const base="/accounts/"+account+"/workers/scripts/"+M.worker;
  const call=async(method,path,body)=>{
    let res;
    try{res=await fetcher(prefix+path,{method,redirect:"error",headers:{authorization:"Bearer "+token,accept:"application/json",...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});}
    catch{deny("Cloudflare request failed ("+method+")")}
    if(!res.ok)deny("Cloudflare HTTP "+res.status+" ("+method+")");
    let data;try{data=await res.json()}catch{deny("Cloudflare response not JSON")}
    if(data.success!==true)deny("Cloudflare rejected "+method);
    return data.result;
  };
  return {base,account,get:path=>call("GET",path),putSecret:(name,value)=>call("PUT",base+"/secrets",{name,type:"secret_text",text:value})};
}
async function getJSON(fetcher,url,init={}){
  let r;try{r=await fetcher(url,{...init,redirect:"error",signal:AbortSignal.timeout(init.method==="POST"?180000:15000),headers:{accept:"application/json","cache-control":"no-cache",...init.headers}})}catch{deny("monitor request unavailable")}
  if(!r.ok)deny("monitor HTTP "+r.status);
  try{return await r.json()}catch{deny("monitor response not JSON")}
}
async function environmentPolicy(env,fetcher){
  if(!env.GH_TOKEN)deny("protected environment policy credential missing");
  const base="https://api.github.com/repos/"+CONFIG.owner+"/environments/"+encodeURIComponent(CONFIG.environment);
  const get=async url=>{
    let r;try{r=await fetcher(url,{method:"GET",redirect:"error",headers:{authorization:"Bearer "+env.GH_TOKEN,accept:"application/vnd.github+json"},signal:AbortSignal.timeout(12000)})}catch{deny("environment policy unavailable")}
    if(!r.ok)deny("environment policy HTTP "+r.status);
    try{return await r.json()}catch{deny("environment policy not JSON")}
  };
  const [policy,branches]=await Promise.all([get(base),get(base+"/deployment-branch-policies")]);
  return policy?.deployment_branch_policy?.custom_branch_policies===true&&
    branches?.total_count===1&&branches.branch_policies?.length===1&&
    branches.branch_policies[0]?.name==="main"&&(branches.branch_policies[0]?.type??"branch")==="branch";
}
export async function inspect(source,env,fetcher=fetch){
  const cf=client(env,fetcher),base=cf.base;
  const [zones,db,settings,deployments,schedules,secrets,build,status,ownerEnvironmentOK]=await Promise.all([
    cf.get("/zones?name="+new URL(CONFIG.origin).hostname+"&account.id="+cf.account),
    cf.get("/accounts/"+cf.account+"/d1/database/"+source.db),
    cf.get(base+"/settings"),cf.get(base+"/deployments"),cf.get(base+"/schedules"),cf.get(base+"/secrets"),
    getJSON(fetcher,source.origin+"/api/build"),getJSON(fetcher,source.origin+"/status"),environmentPolicy(env,fetcher)
  ]);
  const bindings=settings?.bindings||[],by=n=>bindings.find(b=>b.name===n);
  const deployed=deployments?.deployments?.[0];
  const versions=deployed?.versions||[];
  const rollbackVersion=versions.length===1&&versions[0].percentage===100?versions[0].version_id:null;
  const database=by("MONITOR_DB");
  const zoneOwned=Array.isArray(zones)&&zones.some(z=>z.name===new URL(CONFIG.origin).hostname&&z.account?.id===cf.account);
  const bindingsOK=database?.type==="d1"&&(database.id||database.database_id)===source.db&&
    by("MONITOR_DB_ID")?.text===source.db&&
    eq(sorted((by("MONITOR_WATCHED_DB_IDS")?.text||"").split(",").filter(Boolean)),sorted(source.watched))&&
    eq(sorted((by("MONITOR_ROUTES")?.text||"").split(",").filter(Boolean)),source.channels)&&
    by("RUNNER")?.type==="durable_object_namespace"&&by("BROWSER")?.type==="browser";
  return {worker:M.worker,zoneOwned,dbOwned:db?.uuid===source.db&&db?.name===M.database,
    origin:source.origin,commit:by("BUILD_COMMIT")?.text??null,currentBuild:build?.commit??null,
    rollbackVersion,deploymentId:deployed?.id??null,bindingsOK,ownerEnvironmentOK,
    scheduleOK:Array.isArray(schedules?.schedules)&&schedules.schedules.length===1&&schedules.schedules[0].cron===source.cron,
    secrets:Array.isArray(secrets)?secrets.map(s=>s.name).sort():null,
    status:{state:status?.status??null,last:status?.last?.started_at??null}};
}
const write=(path,x)=>{mkdirSync(resolve(path,".."),{recursive:true});writeFileSync(path,JSON.stringify(x,null,2)+"\n")};
export async function plan({source,sourceSha,env,fetcher=fetch,reason=env.RECOVERY_REASON,path}){
  const inventory=await inspect(source,env,fetcher);
  const verdict=admission({source,sourceSha,inventory,env,reason});
  const receipt={schema:"opentamin.monitor-recovery.v1",phase:"pre-effect",sourceSha,
    run:env.GITHUB_RUN_ID,contractDigest:source.contractDigest,inventory,verdict};
  if(path)write(path,receipt);
  if(!verdict.allowed)deny(verdict.problems.join("; "));
  return receipt;
}
export async function recover({source,sourceSha,env,receipt,fetcher=fetch,record=()=>{},reason=env.RECOVERY_REASON}){
  const current=await inspect(source,env,fetcher);
  const verdict=admission({source,sourceSha,inventory:current,env,reason});
  if(!verdict.allowed)deny(verdict.problems.join("; "));
  if(receipt?.schema!=="opentamin.monitor-recovery.v1"||receipt.phase!=="pre-effect"||
     receipt.verdict?.allowed!==true||receipt.run!==env.GITHUB_RUN_ID||
     receipt.sourceSha!==sourceSha||receipt.contractDigest!==source.contractDigest||
     !eq(receipt.inventory,current)||!eq(receipt.verdict.missing,verdict.missing))
     deny("pre-effect receipt missing or live state changed; replan");
  const cf=client(env,fetcher),effects=[];
  const proof={schema:"opentamin.monitor-recovery.v1",phase:"executing",sourceSha,
    run:env.GITHUB_RUN_ID,priorVersion:current.rollbackVersion,priorCommit:current.commit,effects};
  record(proof);
  // Add missing names only. Read back before each mutation; never rotate an existing
  // credential or infer provider credentials from another application.
  for(const name of verdict.missing){
    const names=await cf.get(cf.base+"/secrets");
    if(!Array.isArray(names)||names.some(s=>s.name===name))deny("secret inventory changed; replan");
    effects.push({name,state:"intent"});record(proof);
    await cf.putSecret(name,env[name]);
    const after=await cf.get(cf.base+"/secrets");
    if(!Array.isArray(after)||!after.some(s=>s.name===name))deny("secret read-back failed");
    effects[effects.length-1].state="verified-binding";record(proof);
  }
  const installed=await inspect(source,env,fetcher);
  if(installed.commit!==current.commit||installed.currentBuild!==current.commit||
     !installed.bindingsOK||!installed.zoneOwned||!installed.dbOwned||
     !installed.scheduleOK||!installed.ownerEnvironmentOK||!installed.rollbackVersion||
     required().some(n=>!installed.secrets?.includes(n)))
    deny("post-binding integrity not proven");
  proof.currentVersion=installed.rollbackVersion;proof.phase="drill-intent";record(proof);
  const out=await getJSON(fetcher,source.origin+"/run?mode=drill",{method:"POST",headers:{authorization:"Bearer "+env[M.manualCredential]}});
  const status=await getJSON(fetcher,source.origin+"/status");
  const routes=Object.fromEntries(source.channels.map(c=>[c,out?.drill?.[c]?.ok===true]));
  proof.drill={started:out?.started??null,ok:out?.ok===true,routes,
    status:status?.status??null,recorded:status?.last?.started_at===out?.started&&status?.last?.ok===true};
  proof.phase=proof.drill.ok&&proof.drill.recorded&&Object.values(routes).every(Boolean)&&status?.status==="passing"?"verified":"failed";
  record(proof);
  if(proof.phase!=="verified")deny("real monitor run or route drill did not pass");
  return proof;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const [mode,root,sourceSha]=process.argv.slice(2),source=sourceContract(root),env=process.env;
    const path="evidence/monitor-recovery-plan.json",result="evidence/monitor-recovery-result.json";
    if(mode==="plan")await plan({source,sourceSha,env,path});
    else if(mode==="apply")await recover({source,sourceSha,env,receipt:JSON.parse(readFileSync(path,"utf8")),record:x=>write(result,x)});
    else deny("unknown recovery operation");
    console.log("Monitor recovery "+mode+" passed");
  }catch(e){console.error(e.message?.startsWith("T=0 DENIED:")?e.message:"T=0 DENIED: recovery could not be verified");process.exitCode=1}
}
