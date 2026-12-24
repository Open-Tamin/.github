// The release runner's decisions: what each Worker can return to, and the prepare, migrate, activate, smoke, rollback order.
// Cloudflare, wrangler and the live site are injected; a runner only wires them.
import {assertDeclared,priorDeployment} from "./release-workers.mjs";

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

/** Writes evidence.outcome on every path (released, failed-before-activation, rolled-back, rollback-failed, interrupted); after a failure evidence.left_deployed names what `wrangler deploy` ran for. */
export async function rollout({workers,databases,prior,bundles,sha,handoff,wr,smoke,evidence,step,save,signal}){
  assertDeclared(workers,Object.keys(prior));
  const first=w=>prior[w.name].first_deployment===true;
  const versioned=workers.filter(w=>!first(w)),deployed=[],prepared={};
  const activate=(w,id,why)=>wr(["versions","deploy",id+"@100%","-c",w.config,"--yes","--message",why]);
  const upload=w=>[bundles[w.name],"--no-bundle","-c",w.config,"--var","BUILD_COMMIT:"+sha,"--tag",sha.slice(0,12),"--message","release "+sha+" handoff "+handoff];
  const versionId=out=>/(?:Worker|Current) Version ID:\s*([0-9a-f-]{36})/.exec(out)?.[1];
  // wrangler runs synchronously: yield before each step so that a signal is delivered, and stop there.
  const proceed=async()=>{await yieldToSignals(); if(signal?.aborted)throw Error("interrupted by "+signal.reason);};
  const prepare=async w=>{
    await proceed();
    const out=wr(["versions","upload",...upload(w)]);
    prepared[w.name]=versionId(out)??deny("no version id for "+w.name+"\n"+out.slice(-800));
    evidence.prepared={...prepared}; save();
  };
  // A Worker that does not exist has no version to prepare (and Durable Object migrations cannot be uploaded): it is deployed.
  const create=async w=>{
    await proceed();
    deployed.push(w.name); evidence.left_deployed=[...deployed]; save();
    const out=wr(["deploy",...upload(w)]);
    step("first deployment "+w.name,{first_deployment:true,version:versionId(out)??null}); save();
  };
  // `wrangler versions upload` cannot create a Worker (nor apply Durable Object migrations), so a first deployment is never
  // uploaded ahead, and an upload that binds a Worker which does not exist yet is refused by Cloudflare. Everything else is
  // uploaded before anything activates. A first deployment that can serve or run by itself waits for the migrations.
  const waits=w=>first(w)&&(w.databases.length>0||w.routes||w.crons?.length>0);
  const exists=new Set(versioned.map(w=>w.name)),changed=[];
  const bound=w=>w.services.every(n=>exists.has(n)||!workers.some(x=>x.name===n));
  evidence.first_deployment=workers.filter(first).map(w=>w.name);
  try{
    for(const w of workers){
      if(!bound(w)||waits(w))continue;
      if(first(w)){ await create(w); exists.add(w.name); }
      else await prepare(w);
    }
    step("versions prepared (inactive)",prepared); save();
    // Additive migrations; the backups taken before are the restore path.
    for(const db of databases){
      await proceed();
      const out=wr(["d1","migrations","apply",db.name,"--remote","-c",db.config]);
      step("migrated "+db.name,{tail:out.trim().split("\n").slice(-4).join(" | ")});
    }
    save();
    const activatedAt=Date.now(); // health counts only from a monitor run at or after this instant (Open-Tamin/.github#37)
    for(const w of workers){
      if(first(w)){ if(!deployed.includes(w.name))await create(w); continue; }
      if(!prepared[w.name])await prepare(w);
      await proceed();
      changed.push(w); evidence.activated=changed.map(x=>x.name); save(); // attempted counts as changed
      activate(w,prepared[w.name],"release "+sha);
    }
    step("activated",{at:new Date(activatedAt).toISOString()});
    await proceed();
    const interrupted=new Promise((_,reject)=>signal?.addEventListener("abort",()=>reject(Error("interrupted by "+signal.reason)),{once:true}));
    const result=await Promise.race([smoke(sha,{workers,activatedAt,priorCommits:Object.fromEntries(workers.map(w=>[w.name,prior[w.name].commit]))}),interrupted]);
    evidence.smoke=result; evidence.outcome="released"; delete evidence.left_deployed;
    step("converged and smoke passed",{identity:result.identity,observations:result.convergence?.observations,monitorRun:result.health?.monitorRun});
  }catch(e){
    await yieldToSignals(); // the signal that ended a wrangler child may still be pending
    evidence.failure=String(e.message||e);
    evidence.left_deployed=deployed;
    evidence.outcome="failed-before-activation";
    if(changed.length){
      const unrestored=[];
      for(const w of changed){
        try{ activate(w,prior[w.name].version,"rollback from "+sha+": "+evidence.failure.slice(0,80)); }
        catch(err){ unrestored.push({worker:w.name,version:prior[w.name].version,error:String(err.message||err)}); }
      }
      evidence.outcome=unrestored.length?"rollback-failed":"rolled-back";
      if(unrestored.length)evidence.unrestored=unrestored;
    }
    if(signal?.aborted&&evidence.outcome!=="rollback-failed")evidence.outcome="interrupted";
    step(evidence.outcome,{failure:evidence.failure,left_deployed:deployed});
  }
  save();
  return evidence.outcome;
}

/** The runner's flags; anything it does not know is refused, so a mistyped --verify-only never becomes a release. */
export function parseFlags(argv,{values=[],repeated=[],switches=[]}){
  const out=Object.fromEntries(repeated.map(n=>[n,[]]));
  for(let i=0;i<argv.length;i++){
    const name=/^--(.+)$/.exec(argv[i])?.[1];
    if(switches.includes(name)){ out[name]=true; continue; }
    if(!values.includes(name)&&!repeated.includes(name))deny("unknown argument "+argv[i]);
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
    if(signal?.aborted&&!["rollback-failed","released"].includes(evidence.outcome))evidence.outcome="interrupted";
    evidence.outcome??="failed-before-activation";
    evidence.left_deployed??=[];
    save();
  }
}
