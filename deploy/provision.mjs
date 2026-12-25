// The declared resources of a release, checked before any upload: the locked backup bucket and the restore test's scratch D1.
// Declared once: release.json buckets[] (create, lock) and backup.config.json (prefix, object_lock_days, scratch_database).
// It creates a bucket and adds a lock rule only for a name passed with --allow-create; it never deletes or shortens anything.
const deny=message=>{ throw Error("T=0 DENIED: "+message); };
export const PLACEHOLDER_D1="00000000-0000-0000-0000-000000000000";
const LOCK_RULE="kit-release-lock";
// The Worker empties only a database whose marker names it. This adds the row to an EMPTY database only (the kit's backup/scratch.js).
const MARK=name=>"CREATE TABLE IF NOT EXISTS _kit_scratch (name TEXT PRIMARY KEY); INSERT OR IGNORE INTO _kit_scratch SELECT '"+name+"' WHERE NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name <> '_kit_scratch' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\');";

export function resourcesOf(release,backup,databases,workers=[]){
  const destinations=backup?.destinations||[];
  const buckets=(release.buckets||[]).filter(b=>b.create||b.lock).flatMap(b=>{
    if(b.lock===undefined)return {name:b.name,create:true};
    if(b.lock==="indefinite")return {name:b.name,create:b.create===true,prefix:"",days:null};
    if(b.lock!=="backup")deny("R2 bucket "+b.name+": unknown lock "+b.lock);
    const own=destinations.filter(x=>x.bucket===b.name); // each one is checked: a lock on one prefix says nothing about the next
    if(!own.length||own.some(d=>!d.prefix||!Number.isInteger(d.object_lock_days)||d.object_lock_days<1))
      deny('R2 bucket '+b.name+': lock "backup" needs a destination with this bucket, a prefix and object_lock_days in backup.config.json');
    return own.map(d=>({name:b.name,create:b.create===true,prefix:d.prefix,days:d.object_lock_days}));
  });
  // A platform that runs its own backup promises the lock; with another runner (before the backup Worker) this release provisions nothing.
  if(backup?.runner==="cloudflare")for(const d of destinations)
    if(d.object_lock_days&&!(release.buckets||[]).some(b=>b.name===d.bucket&&b.lock))
      deny("R2 bucket "+d.bucket+' has object_lock_days in backup.config.json and no lock "backup" in release.json: the lock would never be checked');
  const name=backup?.scratch_database;
  if(name&&!/^[a-z0-9][a-z0-9-]*$/.test(name))deny("scratch_database name is not a plain database name");
  const scratch=name?databases.find(d=>d.name===name)??deny("scratch_database "+name+" is not a released D1"):null;
  // the restore test empties it: it may not be backed up, shared, bound elsewhere or migrated
  if(scratch){
    if((backup.sources||[]).some(s=>s.kind==="d1"&&(s.name===scratch.name||s.database_id===scratch.id)))deny("scratch_database "+scratch.name+" is a backup source: the restore test would empty it");
    const bound=workers.filter(w=>w.databases.some(d=>d.name===scratch.name||d.id===scratch.id));
    if(databases.some(d=>d.name!==scratch.name&&d.id===scratch.id)||bound.length>1||bound.some(w=>w.config!==backup.worker||w.databases.some(d=>d.id===scratch.id&&d.migrations_named)))
      deny("scratch_database "+scratch.name+" is a live database: it is shared, bound by another Worker or has migrations");
  }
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
    const names=async sql=>{
      const rows=JSON.parse(await read(["d1","execute",scratch.name,"--remote","--yes","--json","--command",sql]))?.[0]?.results;
      return Array.isArray(rows)?rows.map(r=>r.name):deny("cannot read D1 "+scratch.name);
    };
    const tables=()=>names("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'");
    const marked=async()=>(await tables()).includes("_kit_scratch")&&(await names("SELECT name FROM _kit_scratch")).includes(scratch.name);
    if(!(await marked())){
      // looked at before it is written to: a database with tables of its own is refused untouched
      const refuse=()=>deny("D1 "+scratch.name+" holds tables and no marker: it is not taken as a scratch database");
      if((await tables()).some(t=>t!=="_kit_scratch"))refuse();
      await write(["d1","execute",scratch.name,"--remote","--yes","--command",MARK(scratch.name)]);
      if(!(await marked()))refuse();
      evidence.marked_scratch=scratch.name; save();
    }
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
      (evidence.created_buckets??=[]).push(b.name); save();
      if(!(await exists(b.name)))deny("R2 bucket "+b.name+" does not exist after create");
    }
    if(b.days===undefined)continue;
    const rules=async()=>lockRules(await read(["r2","bucket","lock","list",b.name]),b.name);
    const locked=async()=>(await rules()).some(r=>covers(r,b));
    if(!(await locked())){
      // `lock add` appends to the live list; a second rule under our name is never added
      const what="R2 bucket "+b.name+" is not locked on "+(b.prefix||"every key")+(b.days===null?" indefinitely":" for "+b.days+" days");
      if(!allowed)deny(what+": --allow-create "+b.name+" adds the rule; nothing is removed or shortened");
      if(allowCreate.includes(b.name)&&(await rules()).some(r=>r.name===LOCK_RULE))deny("R2 bucket "+b.name+" is not locked as declared and a rule "+LOCK_RULE+" already exists (shorter, disabled or another prefix): the owner resolves it");
      await write(["r2","bucket","lock","add",b.name,LOCK_RULE,b.prefix,...(b.days===null?["--retention-indefinite"]:["--retention-days",String(b.days)]),"--force"]);
      if(!(await locked()))deny(what+" after adding the rule");
    }
    (evidence.locked??=[]).push({bucket:b.name,prefix:b.prefix,days:b.days}); save();
  }
}
