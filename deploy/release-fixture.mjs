// Test data only: the platform's release.json shape (six Workers, 2026-12) and the parts of its wrangler configs the controller reads.
const WEB="wrangler.toml",COMMS="workers/comms-engine/wrangler.toml",MONITOR="workers/monitor/wrangler.toml";
export const RELEASE={workers_dev:"tcommerce",
 owner:{secret:"OPS_NOTIFY_TO",targets:[{wrangler:COMMS,name:"OPS_NOTIFY_TO"},{wrangler:WEB,name:"WORKSPACE_OWNER_ADDRESS"},{wrangler:MONITOR,name:"MONITOR_NOTIFY_TO"}]},
 secrets:[{name:"KISH_VIDEO_PASSWORD",wrangler:WEB},{name:"COMMS_RECIPIENT_KEY",wrangler:COMMS},{name:"SIGN_IN_ADDRESS_PEPPER",wrangler:WEB},{name:"SIGN_IN_SESSION_KEY",wrangler:WEB}],
 optional_secrets:[{name:"NOTIFICATION_EMAIL_KEY",wrangler:WEB},{name:"NOTIFICATION_EMAIL_PREVIOUS_KEY",wrangler:WEB}],
 databases:[{name:"opentamin-web"},{name:"opentamin-monitor"}],workers:[
  {wrangler:"workers/backup-signer/wrangler.toml",workers_dev:true},
  {wrangler:"workers/mail-sender/wrangler.toml",behind:{worker:"wrangler.toml",role:"delivery"}},
  {wrangler:"workers/comms-engine/wrangler.toml",behind:{worker:"wrangler.toml",role:"messages"}},
  {wrangler:"workers/monitor/wrangler.toml",workers_dev:true},
  {wrangler:"workers/kish-review/wrangler.toml",behind:{worker:"wrangler.toml",role:"kish-review"}},
  {wrangler:"wrangler.toml",build:"https://opentamin.com/api/build"}
]};
export const D1_IDS={"opentamin-web":"622ef5a6-14a2-467b-a57c-06a5b676e52d","opentamin-monitor":"899cb9a9-c2bd-4a36-a517-1b281461d6c9"};
const d1=(name,dir)=>'\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "'+name+'"\ndatabase_id = "'+D1_IDS[name]+'"\nmigrations_dir = "'+dir+'"\n';
const r2=name=>'\n[[r2_buckets]]\nbinding = "B"\nbucket_name = "'+name+'"\n';
const toml=(name,dev,top,...rest)=>'# '+name+'\nname = "'+name+'"\nmain = "src/index.js"\ncompatibility_date = "2026-11-01"\nworkers_dev = '+dev+'\npreview_urls = false\n'+top+rest.join("")+'\n[observability]\nenabled = true\n';
const services=(...names)=>names.map(n=>'\n[[services]]\nbinding = "S"\nservice = "opentamin-'+n+'"\n').join("");
const durable=cls=>'\n[[durable_objects.bindings]]\nname = "X"\nclass_name = "'+cls+'"\n\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["'+cls+'"]\n';
const flags='compatibility_flags = ["nodejs_compat"]\n';
const routes=pattern=>'routes = [\n  { pattern = "'+pattern+'", zone_name = "opentamin.com" },\n]\n';
const crons=c=>'\n[triggers]\ncrons = ["'+c+'"]\n';
const mail=name=>'\n[[send_email]]\nname = "'+name+'"\nremote = true\nallowed_sender_addresses = ["noreply@opentamin.com"]\n';
const vars='\n[vars]\nA = "1"\n';
// Signer: a Durable Object and a bucket. Mail sender: none of D1, routes, crons, Durable Objects. The others mix them.
export const CONFIGS={
  "workers/backup-signer/wrangler.toml":toml("opentamin-backup-signer",true,flags,durable("HeadsSigner"),r2("opentamin-backups")),
  "workers/mail-sender/wrangler.toml":toml("opentamin-mail-sender",false,flags,mail("MAIL")),
  "workers/comms-engine/wrangler.toml":toml("opentamin-comms-engine",false,flags,vars,d1("opentamin-web","../../migrations"),services("mail-sender")),
  "workers/monitor/wrangler.toml":toml("opentamin-monitor",true,flags,'\n[browser]\nbinding = "BROWSER"\n',durable("MonitorRunner"),d1("opentamin-monitor","migrations"),d1("opentamin-web","../../migrations"),r2("opentamin-seal-witness"),services("comms-engine"),vars,crons("17 * * * *")),
  "workers/kish-review/wrangler.toml":toml("opentamin-kish-review",false,routes("opentamin.com/kish*"),d1("opentamin-web","../../migrations"),mail("KISH_MAIL")),
  "wrangler.toml":toml("opentamin-web",false,flags+routes("opentamin.com"),'\n[assets]\ndirectory = "./site"\nrun_worker_first = ["/api/*"]\n',d1("opentamin-web","migrations"),r2("opentamin-kish-media"),services("comms-engine","kish-review","monitor"),crons("*/15 * * * *"),vars,'\n[previews.vars]\nMODE = "synthetic"\n')
};
export const readFixture=path=>{if(!(path in CONFIGS))throw Error("no config "+path);return CONFIGS[path];};
// The platform as it is released from 2026-12-26: the six above and the backup Worker, with its scratch D1, its standby secret and its key store.
const BACKUP="workers/backup/wrangler.toml",[SIGNER,...REST]=RELEASE.workers;
export const NOW={...RELEASE,secrets:[{name:"BACKUP_ENCRYPTION_KEY_STANDBY",wrangler:BACKUP},...RELEASE.secrets],databases:[...RELEASE.databases,{name:"opentamin-backup-restore"}],
 workers:[SIGNER,{wrangler:BACKUP,workers_dev:true},...REST]};
const bound=(name,id)=>'\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "'+name+'"\ndatabase_id = "'+id+'"\n';
const NOW_CONFIGS={...CONFIGS,[BACKUP]:toml("opentamin-backup",true,flags,crons("17 1 * * *"),services("backup-signer"),...Object.entries(D1_IDS).map(([n,id])=>bound(n,id)),bound("opentamin-backup-restore","de0d1158-26b5-416c-8da8-18a137351a40"),r2("opentamin-backups"),
 '\n[[secrets_store_secrets]]\nbinding = "BACKUP_ENCRYPTION_KEY"\nstore_id = "578e043aefc342f7916fe274697cc1f9"\nsecret_name = "opentamin-backup-key-1"\n')};
export const readNow=path=>{if(!(path in NOW_CONFIGS))throw Error("no config "+path);return NOW_CONFIGS[path];};
