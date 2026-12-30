// Use only the Workflow of the released backup Worker. A POST is never a
// receipt. On an ambiguous response reconcile the same deterministic id.
const deny=reason=>{throw Error("T=0 DENIED: backup recovery "+reason);};
const stamp=value=>typeof value==="string"&&Number.isFinite(Date.parse(value))?Date.parse(value):deny("missing timestamp");
const busy=["queued","running","paused","waitingForPause","waiting","rollingBack","unknown"];

export function backupPlan(backup,workers){
 if(backup?.runner!=="cloudflare")return null;
 const owner=workers.find(w=>w.config===backup.worker);
 const flows=owner?.workflows??[];
 if(flows.length!==1||!/^[a-z0-9-]+$/.test(flows[0].name)||!flows[0].class_name||!owner.origin)
  deny("requires one declared backup Workflow");
 const sources=backup.sources.map(s=>s.id).sort();
 if(!sources.length||sources.some(x=>typeof x!=="string"||!/^[a-z0-9-]+$/.test(x))||new Set(sources).size!==sources.length)
  deny("source set");
 return {worker:owner.name,workflow:flows[0].name,entry:flows[0].class_name,sources};
}

function verified(run,plan,sha,activatedAt,clock){
 if(run.status!=="complete"||run.success!==true||run.error)deny("Workflow did not complete successfully");
 const start=stamp(run.start),end=stamp(run.end);
 const {commit,checked_at,restores}=run.output??{};
 const check=stamp(checked_at);
 if(commit!==sha||start<activatedAt||check<start||check>end||end>clock()+5000)deny("stale or foreign evidence");
 if(!Array.isArray(restores)||restores.length!==plan.sources.length)deny("missing restore evidence");
 const rows=plan.sources.map(source=>{
  const row=restores.find(r=>r?.source===source);
  if(!row||!["pass","empty"].includes(row.result)||stamp(row.at)>check)deny("invalid restore for "+source);
  return {source,result:row.result,at:row.at};
 });
 return {commit,checked_at,finished:run.end,restores:rows};
}

// connection uses the protected writer's existing Cloudflare API identity.
// It returns Cloudflare envelopes. Only an explicit instance-not-found permits creation.
export function recoveryFor({plan,connection,sha,handoff,evidence,save,signal,clock=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}){
 if(!plan)return null;
 if(!/^[a-f0-9]{32}$/i.test(connection?.account??"")||typeof connection.get!=="function"||typeof connection.post!=="function")
  deny("requires the protected Workflow client");
 if(!/^[a-f0-9]{40}$/.test(sha)||!/^\d{1,20}\/\d{1,12}$/.test(handoff))deny("invalid release attempt");
 const id="release-"+sha+"-"+handoff.replace("/","-");
 const root="/accounts/"+connection.account+"/workflows/"+plan.workflow;
 const path=root+"/instances/"+id;
 const read=async(url,allowMissing=false)=>{
  signal?.throwIfAborted();
  const res=await connection.get(url);
  if(res?.success===true&&res.result)return res.result;
  if(allowMissing&&res?.success===false&&res.errors?.length===1&&res.errors[0].code===10400&&
    res.errors[0].message==="workflows.api.error.instance.not_found")return null;
  deny("read refused");
 };
 // Cloudflare's instance counters trail a finished run by some seconds (release bf965f4, 2026-12-30: complete, still counted as running),
 // so they are read until they settle, 24 reads 5 seconds apart. A run that stays counted, or a counter that is missing, still refuses.
 const idle=async()=>{
  for(let left=24;;left--){
   const w=await read(root);
   if(w.name!==plan.workflow||w.class_name!==plan.entry||w.script_name!==plan.worker)deny("wrong Workflow owner");
   if(!busy.some(k=>w.instances?.[k]!==0))return;
   if(left<=1||busy.some(k=>!Number.isSafeInteger(w.instances?.[k])))deny("active or unknown backup");
   await sleep(5000);
  }
 };
 return async activatedAt=>{
  if(!Number.isFinite(activatedAt)||activatedAt>clock())deny("activation timestamp");
  const prior=evidence.recovery;
  if(prior&&(prior.id!==id||prior.workflow!==plan.workflow||prior.activatedAt!==activatedAt))deny("attempt mismatch");
  const checkpoint=phase=>{evidence.recovery={id,workflow:plan.workflow,activatedAt,phase};save();};
  let run=await read(path,true);
  if(!run){
   if(prior)deny("previous request not visible, reconcile before proceeding");
   await idle();
   signal?.throwIfAborted();
   checkpoint("requesting");
   try{await connection.post(root+"/instances",{instance_id:id,params:{source_sha:sha}});}
   catch{ /* May have been accepted. Read back this id only. */ }
  }
  const deadline=clock()+20*60_000;
  while(!run||["queued","running","waiting"].includes(run.status)){
   if(clock()>=deadline)deny("timed out waiting for "+id);
   if(run||evidence.recovery?.phase==="waiting")await sleep(5000);
   if(evidence.recovery?.phase!=="waiting")checkpoint("waiting");
   run=await read(path,true);
  }
  const proof=verified(run,plan,sha,activatedAt,clock);
  await idle();
  evidence.recovery={id,workflow:plan.workflow,activatedAt,phase:"verified",...proof};
  save();
  return stamp(proof.finished);
 };
}
