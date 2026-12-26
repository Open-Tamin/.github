import {test} from "node:test";
import assert from "node:assert/strict";
import {provision,resourcesOf} from "./provision.mjs";
import {releaseWorkers,releaseDatabases} from "./release-workers.mjs";
import {projectedWorkers,projection} from "./release-set.mjs";
import {RELEASE,readFixture} from "./release-fixture.mjs";

const NAME="opentamin-backups",ID="11111111-2222-4333-8444-555555555555",ZERO="00000000-0000-0000-0000-000000000000";
const release={buckets:[{name:NAME,create:true,lock:"backup"},{name:"opentamin-kish-media"}]};
const BACKUP_CONFIG="workers/backup/wrangler.toml";
const backup={runner:"cloudflare",worker:BACKUP_CONFIG,scratch_database:"opentamin-backup-restore",destinations:[{bucket:NAME,prefix:"nightly/",object_lock_days:7}]};
const databases=id=>[{name:"opentamin-backup-restore",id}];
const rule=(prefix,condition,enabled="Yes")=>"name:       kit-release-lock\nenabled:    "+enabled+"\nprefix:     "+prefix+"\ncondition:  "+condition;
const listing=rules=>"Listing lock rules for bucket '"+NAME+"'...\n"+(rules.length?rules.join("\n\n"):"There are no lock rules for bucket '"+NAME+"'.")+"\n";
function estate({exists=true,rules=[],d1={uuid:ID,name:"opentamin-backup-restore"},deaf=false,unmarkable=false,tables=[]}={}){
  const calls=[];
  const wr=async args=>{
    const line=args.join(" "); calls.push(line);
    assert.doesNotMatch(line,/delete|remove|lock set/);
    if(line.startsWith("d1 execute")){
      if(line.includes("CREATE TABLE")){ if(!unmarkable&&!tables.includes("_kit_scratch"))tables.push("_kit_scratch"); return ""; }
      return JSON.stringify([{results:line.includes("FROM sqlite_master")?tables.map(name=>({name})):[{name:"opentamin-backup-restore"}]}]);
    }
    if(line.startsWith("d1 info")){ if(!d1)throw Error("Couldn't find DB"); return JSON.stringify(d1); }
    if(line.startsWith("r2 bucket info")){ if(!exists)throw Error("The specified bucket does not exist. [code: 10006]"); return JSON.stringify({name:NAME}); }
    if(line.startsWith("r2 bucket create")){ if(!deaf)exists=true; return ""; }
    if(line.startsWith("r2 bucket lock add")){ if(!deaf)rules.push(rule("nightly/","after 7 days")); return ""; }
    if(line.startsWith("r2 bucket lock list"))return listing(rules);
    assert.fail("unexpected "+line);
  };
  return {wr,calls,writes:()=>calls.filter(c=>/ (create|add)\b/.test(c)),marks:()=>calls.filter(c=>c.includes("CREATE TABLE"))};
}
const go=(e,{allowCreate=[],id=ID,doc=backup,evidence={}}={})=>provision({resources:resourcesOf(release,doc,databases(id)),allowCreate,wr:e.wr,evidence,save(){}});

test("declared resources are read from the release declaration and the backup config, once",()=>{
  assert.deepEqual(resourcesOf(release,backup,databases(ID)),{buckets:[{name:NAME,create:true,prefix:"nightly/",days:7}],scratch:{name:"opentamin-backup-restore",id:ID}});
  assert.throws(()=>resourcesOf(release,null,databases(ID)),/lock "backup".*backup\.config\.json/);
  assert.throws(()=>resourcesOf(release,{destinations:[{bucket:NAME,prefix:"nightly/"}]},databases(ID)),/object_lock_days/);
});
test("a new bucket is created and locked only with --allow-create, and both are read back",async()=>{
  const no=estate({exists:false});
  await assert.rejects(go(no),/R2 bucket opentamin-backups does not exist.*--allow-create opentamin-backups/);
  assert.deepEqual(no.writes(),[]);
  const yes=estate({exists:false});
  await go(yes,{allowCreate:[NAME]});
  assert.deepEqual(yes.writes(),["r2 bucket create "+NAME,"r2 bucket lock add "+NAME+" kit-release-lock nightly/ --retention-days 7 --force"]);
  await assert.rejects(go(estate({exists:false,deaf:true}),{allowCreate:[NAME]}),/does not exist after create|not locked/);
});
test("a missing, shorter, disabled or differently prefixed lock refuses every release",async()=>{
  for(const rules of [[],[rule("nightly/","after 6 days")],[rule("other/","after 7 days")],[rule("(all prefixes)","after 7 days")],[rule("nightly/","after 7 days","No")]]){
    const e=estate({rules:[...rules]});
    await assert.rejects(go(e),/opentamin-backups is not locked on nightly\/ for 7 days/,JSON.stringify(rules));
    assert.deepEqual(e.writes(),[]);
  }
  for(const rules of [[rule("nightly/","after 7 days")],[rule("nightly/","after 30 days")],[rule("nightly/","indefinitely")]])await go(estate({rules}));
  await go(estate({rules:[]}),{allowCreate:[NAME]});
  const odd=estate(),base=odd.wr;
  odd.wr=async a=>a.join(" ").startsWith("r2 bucket lock list")?"something else":base(a);
  await assert.rejects(go(odd),/cannot read the lock rules/);
});
test("the scratch D1 must exist under the declared name; a placeholder id refuses with what is missing",async()=>{
  const ok=()=>[rule("nightly/","after 7 days")];
  await assert.rejects(go(estate({rules:ok()}),{id:ZERO}),/opentamin-backup-restore has the placeholder database_id.*the owner creates it once.*commits its id/);
  await assert.rejects(go(estate({rules:ok(),d1:null})),/D1 opentamin-backup-restore does not exist/);
  await assert.rejects(go(estate({rules:ok(),d1:{uuid:"22222222-2222-4222-8222-222222222222",name:"opentamin-backup-restore"}})),/is not the id in the wrangler config/);
  await assert.rejects(go(estate({rules:ok(),d1:{uuid:ID,name:"opentamin-web"}})),/is named opentamin-web/);
  await assert.rejects(go(estate({rules:ok()}),{allowCreate:["opentamin-other"]}),/--allow-create opentamin-other is not a declared bucket/);
});

const BASE='name = "opentamin-backup"\nmain = "src/index.js"\ncompatibility_date = "2026-11-01"\nworkers_dev = true\n';
const derive=extra=>releaseWorkers({...RELEASE,workers:[{wrangler:"workers/backup/wrangler.toml",workers_dev:true},...RELEASE.workers]},p=>p==="workers/backup/wrangler.toml"?BASE+extra:readFixture(p));
const SERVICE='[[services]]\nbinding = "SIGNER"\nservice = "opentamin-backup-signer"\nentrypoint = "BackupDoor"\n';
const FLOW='[[workflows]]\nname = "opentamin-backup-nightly"\nbinding = "NIGHTLY"\nclass_name = "NightlyBackup"\n';
test("the parser takes a service's caller prop, one workflow shape and limits, and refuses their neighbours",()=>{
  derive("[limits]\ncpu_ms = 300000\nsubrequests = 50000\n"+FLOW+SERVICE+'props = { caller = "opentamin-backup" }\n');
  for(const bad of [SERVICE+'props = { caller = "opentamin-web" }\n',SERVICE+'props = { admin = true }\n',SERVICE+'props = { caller = "opentamin-backup", x = "y" }\n',SERVICE+'other = { caller = "opentamin-backup" }\n',
    'props = { caller = "opentamin-backup" }\n','[[r2_buckets]]\nbinding = "B"\nbucket_name = "opentamin-backups"\nprops = { caller = "opentamin-backup" }\n',
    "[limits]\nmemory = 5\n",'[limits]\ncpu_ms = "1"\n',"[[limits]]\ncpu_ms = 1\n",
    FLOW+'script_name = "opentamin-web"\n','[[workflows]]\nname = "other"\nbinding = "N"\nclass_name = "N"\n','[workflows]\nname = "opentamin-x"\n'])
    assert.throws(()=>derive(bad),/T=0 DENIED/,bad);
});
test("the parser takes a rate limit in its one shape, and refuses its neighbours",()=>{
  const limit=(simple,rest="")=>'[[ratelimits]]\nname = "MAP_LIMIT"\nnamespace_id = "1001"\nsimple = '+simple+"\n"+rest;
  derive(limit("{ limit = 60, period = 60 }"));
  derive(limit("{ limit = 5, period = 10 }"));
  for(const bad of [limit("{ limit = 60 }"),limit("{ limit = 60, period = 30 }"),limit("{ limit = 0, period = 60 }"),limit('{ limit = "60", period = 60 }'),limit("{ limit = 60, period = 60, x = 1 }"),limit("{ limit = 60, limit = 60 }"),limit("60"),
    limit("{ limit = 60, period = 60 }",'type = "x"\n'),'[[ratelimits]]\nname = "MAP_LIMIT"\nsimple = { limit = 60, period = 60 }\n','[ratelimits]\nname = "MAP_LIMIT"\n','[[ratelimits]]\nname = 5\nnamespace_id = "1001"\nsimple = { limit = 60, period = 60 }\n',
    '[[r2_buckets]]\nbinding = "B"\nbucket_name = "opentamin-backups"\nsimple = { limit = 60, period = 60 }\n'])
    assert.throws(()=>derive(bad),/T=0 DENIED/,bad);
});
test("the parser takes a Secrets Store binding in its one shape, with the project's name, and refuses its neighbours",()=>{
  const id="0123456789abcdef0123456789abcdef",store=(name,rest="",store_id=id)=>'[[secrets_store_secrets]]\nbinding = "BACKUP_ENCRYPTION_KEY"\nstore_id = "'+store_id+'"\nsecret_name = "'+name+'"\n'+rest;
  derive(store("opentamin-backup-key-1"));
  for(const bad of [store("other-backup-key-1"),store("opentamin-backup-key-1",'value = "x"\n'),store("opentamin-backup-key-1","","x"),'[[secrets_store_secrets]]\nbinding = "B"\nstore_id = "'+id+'"\n',
    '[secrets_store_secrets]\nbinding = "B"\n',store("opentamin-backup-key-1").replace("BACKUP_ENCRYPTION_KEY","lower")])
    assert.throws(()=>derive(bad),/T=0 DENIED/,bad);
});
test("a database's migrations belong to the config that names them, not to a copier of it",()=>{
  const w=(config,dir)=>({config,site:false,databases:[{name:"opentamin-monitor",id:ID,migrations_dir:dir??"migrations",migrations_named:dir!==undefined}]});
  assert.equal(releaseDatabases({databases:[{name:"opentamin-monitor"}]},[w("workers/backup/wrangler.toml"),w("workers/monitor/wrangler.toml","migrations")])[0].config,"workers/monitor/wrangler.toml");
});
test("a placeholder database id is never written into the reviewed projection",()=>{
  const workers=[{name:"opentamin-web",origin:"https://opentamin.com",secrets:[],store_secrets:[]},{name:"opentamin-monitor",origin:"https://opentamin-monitor.tcommerce.workers.dev",secrets:[],store_secrets:[]}];
  assert.throws(()=>projectedWorkers(projection(workers,"a".repeat(40),databases(ZERO)),"https://opentamin.com"),/not valid/);
});

test("the central nightly backup workflow is gone: the platform's backup Worker is the only runner", async()=>{
  const {existsSync}=await import("node:fs");
  assert.equal(existsSync(new URL("../.github/workflows/backup-opentamin.yml",import.meta.url)),false);
});

test("a scratch database that is a backup source or a live database is refused", () => {
  const w=(name,dbs)=>({name,config:name==="opentamin-backup"?BACKUP_CONFIG:"wrangler.toml",databases:dbs});
  const scratchDb={name:"opentamin-backup-restore",id:ID,migrations_named:false};
  const of=(backupDoc,list,workers)=>resourcesOf(release,backupDoc,list,workers);
  of(backup,databases(ID),[w("opentamin-backup",[scratchDb])]);
  assert.throws(()=>of({...backup,sources:[{id:"x",kind:"d1",name:"opentamin-backup-restore"}]},databases(ID)),/is a backup source/);
  assert.throws(()=>of({...backup,sources:[{id:"x",kind:"d1",name:"opentamin-web",database_id:ID}]},databases(ID)),/is a backup source/);
  assert.throws(()=>of(backup,[...databases(ID),{name:"opentamin-web",id:ID}]),/live database/);
  assert.throws(()=>of(backup,databases(ID),[w("opentamin-backup",[scratchDb]),w("opentamin-web",[scratchDb])]),/live database/);
  assert.throws(()=>of(backup,databases(ID),[w("opentamin-web",[{...scratchDb,migrations_named:true}])]),/live database/);
});
test("the scratch database is marked at provisioning and refused when it holds tables without the marker", async () => {
  const ok=estate({rules:[rule("nightly/","after 7 days")]});
  await go(ok);
  assert.ok(ok.calls.some(c=>c.startsWith("d1 execute opentamin-backup-restore --remote")&&c.includes("_kit_scratch")));
  const live=estate({rules:[rule("nightly/","after 7 days")],tables:["accounts"]});
  await assert.rejects(go(live),/holds tables and no marker/);
  assert.deepEqual(live.marks(),[],"a database that is refused is not written to");
  const again=estate({rules:[rule("nightly/","after 7 days")],tables:["_kit_scratch","left_by_a_restore"]});
  await go(again);
  assert.deepEqual(again.marks(),[],"a marked scratch database is not written to again");
  await assert.rejects(go(estate({rules:[rule("nightly/","after 7 days")],unmarkable:true})),/no marker/);
});
test("only the backup Worker may bind the scratch database, and its name is a plain one", () => {
  const db={name:"opentamin-backup-restore",id:ID,migrations_named:false};
  assert.throws(()=>resourcesOf(release,backup,databases(ID),[{name:"opentamin-web",config:"wrangler.toml",databases:[db]}]),/live database/);
  assert.throws(()=>resourcesOf(release,{...backup,scratch_database:"x'; DROP TABLE a; --"},[{name:"x'; DROP TABLE a; --",id:ID}]),/scratch_database name/);
});
test("every backup destination of a bucket is checked, not only the first", async () => {
  const doc={...backup,destinations:[...backup.destinations,{bucket:NAME,prefix:"weekly/",object_lock_days:30}]};
  await assert.rejects(go(estate({rules:[rule("nightly/","after 7 days")]}),{doc}),/not locked on weekly\/ for 30 days/);
  await go(estate({rules:[rule("nightly/","after 7 days"),rule("weekly/","after 30 days")]}),{doc});
  assert.throws(()=>resourcesOf(release,{...backup,destinations:[...backup.destinations,{bucket:NAME,prefix:"weekly/"}]},databases(ID)),/object_lock_days/);
});
test("a platform that runs its own backup may not declare a locked destination and leave the lock out", () => {
  const open={buckets:[{name:NAME}]};
  assert.throws(()=>resourcesOf(open,backup,databases(ID)),/opentamin-backups.*object_lock_days.*no lock "backup"/);
  assert.throws(()=>resourcesOf({},backup,databases(ID)),/no lock "backup"/);
  // the release that was live before the backup Worker: another runner, nothing to provision
  assert.deepEqual(resourcesOf(open,{...backup,runner:undefined,worker:undefined,scratch_database:undefined},databases(ID)),{buckets:[],scratch:null});
});
test("the evidence names the bucket it created and the database it marked, before anything later can fail", async () => {
  const evidence={},e=estate({exists:false}),base=e.wr;
  e.wr=async a=>{ if(a.join(" ").startsWith("r2 bucket lock add"))throw Error("lost"); return base(a); };
  await assert.rejects(go(e,{allowCreate:[NAME],evidence}),/lost/);
  assert.deepEqual(evidence,{marked_scratch:"opentamin-backup-restore",created_buckets:[NAME]});
});
test("an existing lock rule of our name that does not cover the declaration refuses before lock add", async () => {
  for(const bad of [rule("nightly/","after 3 days"),rule("other/","after 30 days")]){
    const e=estate({rules:[bad]});
    await assert.rejects(go(e,{allowCreate:[NAME]}),/kit-release-lock already exists/);
    assert.deepEqual(e.writes(),[]);
  }
});
