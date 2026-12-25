// The declared resources of a release, checked before any upload: the locked backup bucket and the restore test's scratch D1.
// Declared once: release.json buckets[] (create, lock) and backup.config.json (prefix, object_lock_days, scratch_database).
// It creates a bucket and adds a lock rule only for a name passed with --allow-create; it never deletes or shortens anything.
const deny=message=>{ throw Error("T=0 DENIED: "+message); };
export const PLACEHOLDER_D1="00000000-0000-0000-0000-000000000000";
const LOCK_RULE="kit-release-lock";

export function resourcesOf(release,backup,databases){
  const buckets=(release.buckets||[]).filter(b=>b.create||b.lock).map(b=>{
    if(b.lock===undefined)return {name:b.name,create:true};
    if(b.lock==="indefinite")return {name:b.name,create:b.create===true,prefix:"",days:null};
    if(b.lock!=="backup")deny("R2 bucket "+b.name+": unknown lock "+b.lock);
    const d=(backup?.destinations||[]).find(x=>x.bucket===b.name);
    if(!d?.prefix||!Number.isInteger(d.object_lock_days)||d.object_lock_days<1)
      deny('R2 bucket '+b.name+': lock "backup" needs a destination with this bucket, a prefix and object_lock_days in backup.config.json');
    return {name:b.name,create:b.create===true,prefix:d.prefix,days:d.object_lock_days};
  });
  const name=backup?.scratch_database;
  const scratch=name?databases.find(d=>d.name===name)??deny("scratch_database "+name+" is not a released D1"):null;
  return {buckets,scratch:scratch&&{name:scratch.name,id:scratch.id}};
}

// `wrangler r2 bucket lock list` prints labelled blocks; anything else is not taken as "no rule".
function lockRules(out,name){
  if(out.includes("There are no lock rules"))return [];
  const rules=out.split(/\n\s*\n/).map(block=>Object.fromEntries([...block.matchAll(/^(name|enabled|prefix|condition):[ \t]+(.*?)[ \t]*$/gm)].map(m=>[m[1],m[2]]))).filter(r=>r.enabled&&r.prefix&&r.condition);
  return rules.length?rules:deny("cannot read the lock rules of "+name);
}
const covers=(rule,{prefix,days})=>rule.enabled==="Yes"&&rule.prefix===(prefix||"(all prefixes)")&&
  (rule.condition==="indefinitely"||(days!==null&&Number(/^after ([0-9.]+) days?$/.exec(rule.condition)?.[1])>=days));

export async function provision({resources,allowCreate=[],wr,evidence,save,signal}){
  if(!resources)deny("no declared resources were given to the release");
  for(const n of allowCreate)if(!resources.buckets.some(b=>b.name===n))deny("--allow-create "+n+" is not a declared bucket");
  const read=args=>wr(args,{mutating:false});
  const write=args=>{ if(signal?.aborted)throw Error("interrupted by "+signal.reason); return wr(args); };
  const scratch=resources.scratch;
  if(scratch){
    if(scratch.id===PLACEHOLDER_D1)deny("D1 "+scratch.name+" has the placeholder database_id: the owner creates it once (wrangler d1 create "+scratch.name+") and commits its id in the wrangler config");
    let info;
    try{ info=JSON.parse(await read(["d1","info",scratch.name,"--json"])); }
    catch(e){ deny("D1 "+scratch.name+" does not exist or cannot be read: "+String(e.message).slice(0,200)); }
    if(info.name!==undefined&&info.name!==scratch.name)deny("the D1 of "+scratch.name+" is named "+info.name);
    if(info.uuid!==scratch.id)deny("the D1 named "+scratch.name+" is not the id in the wrangler config");
  }
  const exists=async name=>{
    try{ await read(["r2","bucket","info",name,"--json"]); return true; }
    catch(e){ if(/code: 10006|does not exist/.test(String(e.message)+String(e.stderr||"")))return false; throw e; }
  };
  for(const b of resources.buckets){
    const allowed=allowCreate.includes(b.name);
    if(!(await exists(b.name))){
      if(!b.create||!allowed)deny("R2 bucket "+b.name+" does not exist: creating it needs create in release.json and --allow-create "+b.name);
      await write(["r2","bucket","create",b.name]);
      if(!(await exists(b.name)))deny("R2 bucket "+b.name+" does not exist after create");
    }
    if(b.days===undefined)continue;
    const locked=async()=>lockRules(await read(["r2","bucket","lock","list",b.name]),b.name).some(r=>covers(r,b));
    if(!(await locked())){
      const what="R2 bucket "+b.name+" is not locked on "+(b.prefix||"every key")+(b.days===null?" indefinitely":" for "+b.days+" days");
      if(!allowed)deny(what+": --allow-create "+b.name+" adds the rule; nothing is removed or shortened");
      await write(["r2","bucket","lock","add",b.name,LOCK_RULE,b.prefix,...(b.days===null?["--retention-indefinite"]:["--retention-days",String(b.days)]),"--force"]);
      if(!(await locked()))deny(what+" after adding the rule");
    }
    (evidence.locked??=[]).push({bucket:b.name,prefix:b.prefix,days:b.days}); save();
  }
}
