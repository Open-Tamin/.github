// The one commit a caller pins the handoff workflow to, read from the caller's own workflow file. Anything but exactly one plain
// pinned `uses:` line is refused.   node deploy/handoff-pin.mjs <caller workflow> <commit the running workflow is at>
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";

const REF="release-handoff.yml@";
export function handoffPin(text){
  const found=text.split(/\r?\n/).filter(line=>line.includes(REF));
  const pin=found.length===1?/^[ \t]*uses: Open-Tamin\/\.github\/\.github\/workflows\/release-handoff\.yml@([0-9a-f]{40})[ \t]*$/.exec(found[0])?.[1]:undefined;
  if(!pin)throw Error("T=0 DENIED: handoff pin: exactly one plain `uses:` line pinned by full SHA is required, found "+found.length+" reference(s)");
  return pin;
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  const [file,running]=process.argv.slice(2);
  try{
    const pin=handoffPin(readFileSync(file,"utf8"));
    if(pin!==running)throw Error("T=0 DENIED: handoff pin "+pin+" is not the running workflow's commit "+running);
    console.log(pin);
  }catch(e){ console.error(e.message); process.exit(1); }
}
