// The release runner's decisions: what each Worker can return to, and the prepare, migrate, activate, smoke, rollback order.
// Cloudflare, wrangler and the live site are injected; a runner only wires them.
import {provision} from "./provision.mjs";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync,readFileSync,realpathSync} from "node:fs";
import {dirname,join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {assertDeclared,priorDeployment,releaseLabels,rollbackLabel} from "./release-workers.mjs";
import {inspectReleaseSource} from "./source-evidence.mjs";
import {verifyActivation} from "./inventory.mjs";
import {recoveryFor} from "./recovery.mjs";
import {CONFIG,awaitReleaseIdentity} from "./opentamin.mjs";

const HEX40=/^[a-f0-9]{40}$/;
const deny=message=>{ throw Error("T=0 DENIED: "+message); };
// A signal that arrived while a child command blocked the process is read in the event loop's poll phase. One setImmediate can
// run before the next poll (when scheduled from an I/O callback), so two: the second is always past a poll.
export const yieldToSignals=()=>new Promise(resolve=>setImmediate(()=>setImmediate(resolve)));

/** Per Worker: {first_deployment:true,version:null,commit:null} or {version,commit}; commit null only for a recovered first deployment. */
export async function priorInventory(workers,{live,getDeployments,readOrigin,allowFirst=[],recoverFirst=[]}){
  const declared=workers.map(w=>w.name);
  for(const n of [...allowFirst,...recoverFirst]){
    if(!declared.includes(n))deny("Worker not declared in release.json: "+n);
    if(!workers.find(w=>w.name===n).first_deployment_possible)deny("the site Worker "+n+" cannot be named for a first deployment or a recovery");
  }
  const prior={};
  for(const w of workers){
    const dep=await priorDeployment(w,getDeployments);
    const commit=live.identity.commits[w.name];
    if(dep.first_deployment){
      if(commit!==null)deny("a Worker that does not exist answers an identity: "+w.name);
      // A deleted or renamed Worker must never be silently re-created: creating one is always the owner's act.
      if(!allowFirst.includes(w.name))
        deny(w.name+" does not exist: a first deployment needs --allow-first "+w.name+
          (w.durable?". It has a Durable Object: a re-creation starts with a new empty one, so any keys or state the old one held are lost":""));
      prior[w.name]={first_deployment:true,version:null,commit:null};
      continue;
    }
    if(HEX40.test(commit||"")){ prior[w.name]={version:dep.version,commit}; continue; }
    // Left by an earlier first deployment whose release did not complete: it exists but nothing shows its identity.
    let unseen=false;
    if(w.first_deployment_possible&&w.behind)
      unseen=live.build?.status===200&&!!live.build.json?.services&&!Object.hasOwn(live.build.json.services,w.behind.role);
    else if(w.first_deployment_possible){
      const status=await readOrigin(w.origin);
      if(status===404||status===null){
        if(!recoverFirst.includes(w.name))deny("no live identity "+w.name+" at its origin: if an earlier first deployment left it, pass --recover-first "+w.name);
        unseen=true;
      }
    }
    if(!unseen)deny("no live identity "+w.name);
    prior[w.name]={version:dep.version,commit:null};
  }
  return prior;
}

/** The names of the secrets a Worker holds, asked through the runner's wrangler caller. `secret list` returns no value. */
export const secretNames=wr=>async worker=>{
  const out=await wr(["secret","list","--format","json","-c",worker.config],{mutating:false});
  let list;
  try{ list=JSON.parse(out); }catch{ deny("the secret listing of "+worker.name+" is not JSON"); }
  if(!Array.isArray(list)||!list.every(s=>typeof s?.name==="string"))deny("the secret listing of "+worker.name+" is not a list of secrets");
  return list.map(s=>s.name);
};

// Refuses when one of these (existing) Workers lacks a declared secret. Reads names only; records the names checked.
async function requireSecrets(list,{wr,evidence,save,signal}){
  const held=secretNames(wr),missing=[];
  for(const w of list.filter(x=>x.secrets.length)){
    await yieldToSignals(); if(signal?.aborted)throw Error("interrupted by "+signal.reason);
    const names=await held(w);
    const known=evidence.secrets_checked??=[];
    for(const name of w.secrets)if(!known.some(k=>k.worker===w.name&&k.name===name))known.push({worker:w.name,name});
    save();
    missing.push(...w.secrets.filter(n=>!names.includes(n)).map(n=>w.name+"/"+n));
  }
  if(missing.length)deny("declared_secret_missing: "+missing.join(", ")+
    ". The owner sets it on that Worker with `wrangler secret put <name> --name <worker>`; if Cloudflare refuses that with code 10215"+
    " (the latest uploaded version is not the deployed one), with `wrangler versions secret put <name> --name <worker>`, which creates an"+
    " undeployed version. Then release again; the release never writes one");
}

/** The declared-secret check of every Worker that already exists. A runner calls it after priorInventory() and before its first write. */
export const checkSecrets=(workers,{prior,...io})=>requireSecrets(workers.filter(w=>prior[w.name].first_deployment!==true),io);

/** Writes evidence.outcome on every path (released, failed-before-activation, rolled-back, rollback-failed, interrupted; evidence.interrupted marks a signal); after a failure evidence.left_deployed names what `wrangler deploy` ran for. */
export async function rollout({workers,databases,prior,bundles,sha,handoff,wr,smoke,evidence,step,save,signal,resources,connection,fetcher=fetch,sleep,allowCreate=[]}){
  const saved=evidence.activation;
  if(evidence.outcome||evidence.rollbackStarted)deny("reconcile completed release or rollback before retry");
  if(!saved&&(evidence.recovery||evidence.prepared||evidence.activated||evidence.triggers||evidence.left_deployed?.length))
    deny("incomplete rollout evidence, reconcile before retry");
  if(saved){
    if(saved.sha!==sha||saved.handoff!==handoff||saved.account!==connection?.account||!resources?.recovery||
       saved.workflow!==resources.recovery.workflow||!Number.isSafeInteger(saved.at)||saved.at>Date.now()||
       saved.at<=0||!saved.prior||!saved.versions)deny("different recovery checkpoint");
    // A new inventory sees the candidate. Keep the rollback target from before the first write.
    prior=structuredClone(saved.prior);
    assertDeclared(workers,Object.keys(saved.versions));
    const r=evidence.recovery;
    if(r&&(r.id!=="release-"+sha+"-"+handoff.replace("/","-")||r.workflow!==saved.workflow||
       r.activatedAt!==saved.at||!["requesting","waiting","verified"].includes(r.phase)))deny("recovery attempt mismatch");
  }
  assertDeclared(workers,Object.keys(prior));
  const first=w=>prior[w.name].first_deployment===true;
  const versioned=workers.filter(w=>!first(w)),deployed=[],prepared={};
  const created={};
  const activate=(w,id,why,options)=>wr(["versions","deploy",id+"@100%","-c",w.config,"--yes","--message",why],options);
  const labels=releaseLabels(sha,handoff);
  const upload=w=>[bundles[w.name],"--no-bundle","-c",w.config,"--var","BUILD_COMMIT:"+sha,"--tag",labels.tag,"--message",labels.upload];
  const versionId=out=>/(?:Worker|Current) Version ID:\s*([0-9a-f-]{36})/.exec(out)?.[1];
  // wrangler runs synchronously: yield before each step so that a signal is delivered, and stop there.
  const proceed=async()=>{await yieldToSignals(); if(signal?.aborted)throw Error("interrupted by "+signal.reason);};
  const prepare=async w=>{
    await proceed();
    const out=await wr(["versions","upload",...upload(w)]);
    prepared[w.name]=versionId(out)??deny("no version id for "+w.name+"\n"+out.slice(-800));
    evidence.prepared={...prepared}; save();
  };
  // A Worker that does not exist has no version to prepare (and Durable Object migrations cannot be uploaded): it is deployed.
  const create=async w=>{
    await proceed();
    deployed.push(w.name); evidence.left_deployed=[...deployed]; save();
    const out=await wr(["deploy",...upload(w)]);
    created[w.name]=versionId(out)??null;
    step("first deployment "+w.name,{first_deployment:true,version:created[w.name]}); save();
    await requireSecrets([w],{wr,evidence,save,signal}); // a Worker must exist to hold a secret: checked now, before it counts as released
  };
  // `wrangler versions upload` cannot create a Worker (nor apply Durable Object migrations), so a first deployment is never
  // uploaded ahead, and an upload that binds a Worker which does not exist yet is refused by Cloudflare. Everything else is
  // uploaded before anything activates. A first deployment that can serve or run by itself waits for the migrations.
  const waits=w=>first(w)&&(w.databases.length>0||w.routes||w.crons?.length>0);
  const exists=new Set(versioned.map(w=>w.name)),changed=[];
  const bound=w=>w.services.every(n=>exists.has(n)||!workers.some(x=>x.name===n));
  const triggers=versioned.filter(w=>w.routes||w.crons);
  const reconcile=()=>verifyActivation(connection,{workers,databases,sha,handoff,prior,prepared:saved.versions});
  const recoverAttempt=()=>recoveryFor({plan:resources.recovery,connection,sha,handoff,evidence,save,signal,sleep});
  let activatedAt,recover=null;
  if(saved){
    const names=list=>list.map(w=>w.name);
    if(JSON.stringify(evidence.activated)!==JSON.stringify(names(versioned))||
       JSON.stringify(evidence.triggers??[])!==JSON.stringify(names(triggers))||
       JSON.stringify(evidence.first_deployment)!==JSON.stringify(names(workers.filter(first)))||
       versioned.some(w=>evidence.prepared?.[w.name]!==saved.versions[w.name]))deny("partial recovery checkpoint");
    await proceed();
    recover=recoverAttempt();
    await reconcile();
    await proceed();
    activatedAt=saved.at;
    deployed.push(...names(workers.filter(first)));
    changed.push(...versioned);
  }else evidence.first_deployment=workers.filter(first).map(w=>w.name);
  try{
    if(!saved){
      if(workers.some(w=>w.workflows?.length)&&!resources.recovery)deny("missing backup recovery plan");
      // Capture the incident before migration. An ordinary healthy release must
      // not start another expensive backup. A pending recovery always resumes.
      if(resources.recovery){
        const health=await fetcher(CONFIG.origin+"/api/health",{redirect:"error",cache:"no-store",signal:AbortSignal.timeout(12000)});
        const report=await health.json();
        if(![200,503].includes(health.status)||!Array.isArray(report?.monitor?.failed))deny("missing monitor failure set");
        if(report.monitor.failed.includes("backup"))
          recover=recoverAttempt();
      }
      await checkSecrets(workers,{prior,wr,evidence,save,signal});
      await provision({resources,allowCreate,wr,evidence,save,signal}); // bucket, lock and scratch D1, read back, every release
      // before anything is uploaded, deployed, migrated or activated
      for(const w of workers){
        if(!bound(w)||waits(w))continue;
        if(first(w)){ await create(w); exists.add(w.name); }
        else await prepare(w);
      }
      step("versions prepared (inactive)",prepared); save();
      // Additive migrations; the backups taken before are the restore path.
      for(const db of databases){
        if(db.name===resources.scratch?.name)continue; // emptied by each restore test: it has no schema of its own
        await proceed();
        const out=await wr(["d1","migrations","apply",db.name,"--remote","-c",db.config]);
        step("migrated "+db.name,{tail:out.trim().split("\n").slice(-4).join(" | ")});
      }
      save();
      for(const w of workers){
        if(first(w)){ if(!deployed.includes(w.name))await create(w); continue; }
        if(!prepared[w.name])await prepare(w);
        await proceed();
        changed.push(w); evidence.activated=changed.map(x=>x.name); save(); // attempted counts as changed
        await activate(w,prepared[w.name],labels.activation);
      }
      activatedAt=Date.now(); // A monitor run during a mixed rollout never counts.
      step("activated",{at:new Date(activatedAt).toISOString()});
      // An uploaded version carries neither routes nor crons (only a first `wrangler deploy` applies them): the declared ones are applied
      // here, after every activation, so a new route never reaches a version that does not know it. A rollback leaves them in place.
      for(const w of triggers){
        await proceed();
        (evidence.triggers??=[]).push(w.name); save(); // attempted counts as changed
        await wr(["triggers","deploy","-c",w.config]);
      }
      step("triggers applied",{workers:evidence.triggers??[]});
      if(recover){
        evidence.activation={sha,handoff,account:connection.account,at:activatedAt,workflow:resources.recovery.workflow,
          prior:structuredClone(prior),versions:{...prepared,...created}};
        save();
      }
    }
    await proceed();
    const interrupted=new Promise((_,reject)=>signal?.addEventListener("abort",()=>reject(Error("interrupted by "+signal.reason)),{once:true}));
    const priorCommits=Object.fromEntries(workers.map(w=>[w.name,prior[w.name].commit]));
    let after=activatedAt;
    if(recover){
      await Promise.race([awaitReleaseIdentity(sha,priorCommits,fetcher,{workers,sleep}),interrupted]);
      await proceed();
      if(saved)await reconcile();
      after=await recover(activatedAt);
      step("verified backup and restore outcomes",{instance:evidence.recovery.id,finished:evidence.recovery.finished});
      await proceed();
    }
    const result=await Promise.race([smoke(sha,{workers,activatedAt:after,priorCommits}),interrupted]);
    if(saved)await reconcile();
    evidence.smoke=result; evidence.outcome="released"; delete evidence.left_deployed;
    step("converged and smoke passed",{identity:result.identity,observations:result.convergence?.observations,monitorRun:result.health?.monitorRun});
  }catch(e){
    await yieldToSignals(); // the signal that ended a wrangler child may still be pending
    // Before restoring an interrupted release, make sure it still owns every activation.
    if(saved)await reconcile();
    evidence.failure=String(e.message||e);
    evidence.left_deployed=deployed;
    evidence.outcome="failed-before-activation";
    if(changed.length){
      if(evidence.activation){evidence.rollbackStarted=true;save();}
      const unrestored=[];
      for(const w of changed){
        try{ await activate(w,prior[w.name].version,rollbackLabel(sha,prior[w.name].version),{rollback:true}); }
        catch(err){ unrestored.push({worker:w.name,version:prior[w.name].version,error:String(err.message||err)}); }
      }
      evidence.outcome=unrestored.length?"rollback-failed":"rolled-back";
      if(unrestored.length)evidence.unrestored=unrestored;
    }
    // With something restored the outcome says what production is now; "interrupted" means nothing had been activated.
    if(signal?.aborted){ evidence.interrupted=true; if(!changed.length)evidence.outcome="interrupted"; }
    step(evidence.outcome,{failure:evidence.failure,left_deployed:deployed});
  }
  save();
  return evidence.outcome;
}

/** The runner's flags; anything it does not know is refused, so a mistyped --verify-only never becomes a release. */
export function parseFlags(argv,{values=[],optional=[],repeated=[],switches=[]}){
  const out=Object.fromEntries(repeated.map(n=>[n,[]]));
  for(let i=0;i<argv.length;i++){
    const name=/^--(.+)$/.exec(argv[i])?.[1];
    if(switches.includes(name)){ out[name]=true; continue; }
    if(!values.includes(name)&&!optional.includes(name)&&!repeated.includes(name))deny("unknown argument "+argv[i]);
    const value=argv[++i];
    if(value===undefined||value.startsWith("--"))deny("missing value for --"+name);
    if(repeated.includes(name))out[name].push(value);
    else if(Object.hasOwn(out,name))deny("repeated --"+name);
    else out[name]=value;
  }
  for(const n of values)if(!Object.hasOwn(out,n))deny("missing --"+n);
  return out;
}

/** The whole run of a runner: whatever step fails or is interrupted, evidence.outcome and left_deployed are written. */
export async function recorded({evidence,save,signal},body){
  try{ await body(); }
  catch(e){
    evidence.failure=String(e.message||e);
    evidence.outcome=evidence.outcome==="released"?"failed-after-release":evidence.outcome??"failed-before-activation";
  }finally{
    // A signal that ended a child command is delivered only when the event loop turns.
    await yieldToSignals();
    if(signal?.aborted){
      evidence.interrupted=true;
      if([undefined,"failed-before-activation"].includes(evidence.outcome))evidence.outcome="interrupted";
    }
    evidence.outcome??="failed-before-activation";
    evidence.left_deployed??=[];
    save();
  }
}

// Time limits of one wrangler call. A mutating call (upload, deploy, migrate, activate) gets 15 minutes; a read gets 5.
export const MUTATING_TIMEOUT_MS=15*60_000,READ_TIMEOUT_MS=5*60_000;

/** One child process. `detached` puts it in its own process group, so a terminal signal does not reach it. */
export function runChild(command,args,{cwd,env,timeout,detached=false,onStderr}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{cwd,env,detached,stdio:["ignore","pipe","pipe"]});
    let stdout="",stderr="";
    const fail=message=>reject(Object.assign(Error(message+"\n"+(stderr||stdout).slice(-800)),{stdout,stderr}));
    const timer=setTimeout(()=>{
      try{ detached?process.kill(-child.pid,"SIGKILL"):child.kill("SIGKILL"); }catch{}
      fail(command+" timed out after "+timeout+" ms");
    },timeout??MUTATING_TIMEOUT_MS);
    child.stdout.on("data",d=>{stdout+=d;});
    child.stderr.on("data",d=>{stderr+=d;onStderr?.(String(d));});
    child.on("error",e=>{clearTimeout(timer);fail(e.message);});
    child.on("close",(code,signal)=>{clearTimeout(timer);code===0?resolve(stdout):fail(command+" ended with "+(signal??code));});
  });
}

/**
 * The runner's `wr`: waits out a Cloudflare rate limit (code 971) twice at most. A signal ends the wait and stops every further
 * call, except a rollback call: that one ignores it and runs detached.
 */
export function retrying(once,{signal,sleep=(ms,abort)=>delay(ms,undefined,{signal:abort}),log=()=>{}}={}){
  return async(args,{rollback=false,mutating=true}={})=>{
    const stopped=()=>{ if(!rollback&&signal?.aborted)throw Error("interrupted by "+signal.reason); };
    for(let attempt=0;;attempt+=1){
      stopped();
      try{ return await once(args,{detached:rollback,timeout:mutating?MUTATING_TIMEOUT_MS:READ_TIMEOUT_MS}); }
      catch(e){
        const text=String(e.stderr||"")+String(e.stdout||"");
        const wait=/code: 971/.test(text)?Number(/wait (\d+) second/.exec(text)?.[1]||0):0;
        if(!wait||wait>600||attempt>=2)throw e;
        stopped();
        log("rate limited on "+args.slice(0,2).join(" ")+": waiting "+(wait+5)+"s");
        try{ await sleep((wait+5)*1000,rollback?undefined:signal); }catch(aborted){ stopped(); throw aborted; }
      }
    }
  };
}

/** SIGINT, SIGTERM and SIGHUP all ask the run to stop; a second one changes nothing. */
export function onSignals(stop,proc=process){
  for(const name of ["SIGINT","SIGTERM","SIGHUP"])proc.on(name,()=>stop.abort(name));
  // After a hang-up the terminal is gone; writing to it must not end the run.
  for(const stream of [proc.stdout,proc.stderr])stream?.on("error",()=>{});
}

/** A release needs verified source evidence about exactly this sha and attempt, and about the controller it runs. */
export function requireSourceEvidence(report,{sha,attempt,controller}){
  const wrong=report?.sourceEvidenceOk!==true?report?.blocker??"no result":report.sourceSha!==sha?"another source":
    report.runAttempt!==Number(attempt)?"another run attempt":controller&&report.controllerSha!==controller?"controller main moved":null;
  if(wrong)deny("source evidence is not verified: "+wrong);
}

// The protected operator supplies its own requested revision, App reader and staging-only
// D1 query function. No caller-supplied verdict, ingress route, workflow secret or production write.
export async function admitRequestedBuild({request,get,query,now=Date.now}={}){
  const {sha,controller,ciRunId,handoffRunId,attempt,mergedPr}=request??{};
  if(typeof sha!=="string"||!HEX40.test(sha)||typeof controller!=="string"||!HEX40.test(controller)||
     !Number.isSafeInteger(attempt)||attempt<1||typeof query!=="function")deny("invalid admission request");
  const report=await inspectReleaseSource({get,ciRunId,handoffRunId,mergedPr,now,requireActive:true});
  requireSourceEvidence(report,{sha,attempt,controller});
  const at=Math.floor(now()/1000),expires=Math.min(at+600,Math.floor(Date.parse(report.artifact.expiresAt)/1000));
  if(!Number.isSafeInteger(at)||!Number.isSafeInteger(expires)||expires<=at+120)deny("admission window unavailable");
  const ref="https://github.com/"+CONFIG.source+"/pull/"+mergedPr;
  const key=[sha,report.attestorSha,String(handoffRunId),String(attempt),ref];
  // WORM triggers reject REPLACE and even a duplicate INSERT OR IGNORE. Serialize the
  // decision in one statement. A retry can only read the original, unextended window.
  const unused="NOT EXISTS (SELECT 1 FROM handoff_receipts WHERE source_sha=?1)";
  let rows;
  try{
    await query(`INSERT INTO handoff_approvals(source_sha,workflow_sha,run_id,run_attempt,evidence_ref,artifact_kind,expires_at)
      SELECT ?1,?2,?3,?4,?5,'release-build',?6 WHERE ${unused}
      AND NOT EXISTS (SELECT 1 FROM handoff_approvals WHERE (run_id=?3 AND run_attempt=?4)
        OR (source_sha=?1 AND artifact_kind='release-build' AND expires_at>?7))`,[...key,expires,at]);
    rows=await query(`SELECT expires_at FROM handoff_approvals WHERE source_sha=?1 AND workflow_sha=?2
      AND run_id=?3 AND run_attempt=?4 AND evidence_ref=?5 AND artifact_kind='release-build' AND ${unused}`,key);
  }catch{deny("admission ledger unavailable, reconcile before retry");}
  const deadline=rows?.[0]?.expires_at;
  if(!Array.isArray(rows)||rows.length!==1||!Number.isSafeInteger(deadline)||
     deadline>expires||deadline<=Math.floor(now()/1000)+120)deny("admission conflict or expired, reconcile before retry");
  return {sourceSha:sha,controllerSha:controller,attestorSha:report.attestorSha,ciRunId,handoffRunId,
    runAttempt:attempt,artifact:report.artifact,expiresAt:deadline,deploymentAllowed:false};
}

/** The `get` that source-evidence.mjs takes: GitHub's REST API with the owner's token, which is never stored or printed. */
export function githubReader(fetcher,token){
  return async path=>{
    if(!path.startsWith("/"))deny("GitHub path "+path);
    const r=await fetcher("https://api.github.com"+path,{headers:{authorization:"Bearer "+token,accept:"application/vnd.github+json"},redirect:"error",signal:AbortSignal.timeout(30000)});
    if(!r.ok)throw Error("GitHub "+r.status+" "+path);
    return r.json();
  };
}

/** A tool the runner executes: the attested capsule's copy when its manifest lists one, else the local one, recorded either way. */
export function resolveTool({capsuleDir,files,relative,fallback}){
  const attested=Object.hasOwn(files,relative),path=realpathSync(attested?join(capsuleDir,relative):fallback);
  let version=null;
  for(let dir=dirname(path);dir!==dirname(dir)&&version===null;dir=dirname(dir))
    if(existsSync(join(dir,"package.json")))version=JSON.parse(readFileSync(join(dir,"package.json"),"utf8")).version??null;
  return {from:attested?"capsule":"local",path,version,sha256:createHash("sha256").update(readFileSync(path)).digest("hex")};
}
