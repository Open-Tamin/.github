// Test data only: the platform's release.json shape (six Workers, 2026-12) and the parts of its wrangler configs the controller reads.
export const RELEASE={workers_dev:"tcommerce",databases:[{name:"opentamin-web"},{name:"opentamin-monitor"}],workers:[
  {wrangler:"workers/backup-signer/wrangler.toml",workers_dev:true},
  {wrangler:"workers/mail-sender/wrangler.toml",behind:{worker:"wrangler.toml",role:"delivery"}},
  {wrangler:"workers/comms-engine/wrangler.toml",behind:{worker:"wrangler.toml",role:"messages"}},
  {wrangler:"workers/monitor/wrangler.toml",workers_dev:true},
  {wrangler:"workers/kish-review/wrangler.toml",behind:{worker:"wrangler.toml",role:"kish-review"}},
  {wrangler:"wrangler.toml",build:"https://opentamin.com/api/build"}
]};
const d1=(name,dir)=>'\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "'+name+'"\nmigrations_dir = "'+dir+'"\n';
const toml=(name,...rest)=>'# '+name+'\nname = "'+name+'"\nmain = "src/index.js"\n'+rest.join("")+'\n[observability]\nenabled = true\n';
const services=(...names)=>names.map(n=>'\n[[services]]\nbinding = "S"\nservice = "opentamin-'+n+'"\n').join("");
const durable=cls=>'\n[[durable_objects.bindings]]\nname = "X"\nclass_name = "'+cls+'"\n\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["'+cls+'"]\n';
const routes=pattern=>'routes = [\n  { pattern = "'+pattern+'", zone_name = "opentamin.com" },\n]\n';
const crons=c=>'\n[triggers]\ncrons = ["'+c+'"]\n';
// Signer: a Durable Object only. Mail sender: none of D1, routes, crons, Durable Objects. The others mix D1, routes and crons.
export const CONFIGS={
  "workers/backup-signer/wrangler.toml":toml("opentamin-backup-signer",durable("HeadsSigner")),
  "workers/mail-sender/wrangler.toml":toml("opentamin-mail-sender",'\n[[send_email]]\nname = "MAIL"\n'),
  "workers/comms-engine/wrangler.toml":toml("opentamin-comms-engine",d1("opentamin-web","../../migrations"),services("mail-sender")),
  "workers/monitor/wrangler.toml":toml("opentamin-monitor",durable("MonitorRunner"),d1("opentamin-monitor","migrations"),d1("opentamin-web","../../migrations"),services("comms-engine"),crons("17 * * * *")),
  "workers/kish-review/wrangler.toml":toml("opentamin-kish-review",routes("opentamin.com/kish*"),d1("opentamin-web","../../migrations")),
  "wrangler.toml":toml("opentamin-web",routes("opentamin.com"),d1("opentamin-web","migrations"),services("comms-engine","kish-review","monitor"),crons("*/15 * * * *"))
};
export const readFixture=path=>{if(!(path in CONFIGS))throw Error("no config "+path);return CONFIGS[path];};
