import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
// The release build takes the kit of the commit it releases, never a newer one. The kit step works that out from the commit's runs and its
// pull request, so it needs a read token and the right to read both. Without them every handoff stops at its dependencies.
const text=readFileSync(new URL("../.github/workflows/release-handoff.yml",import.meta.url),"utf8").replace(/^ *#.*\n/gm,"");
const archive=text.slice(text.indexOf("\n  archive:"),text.indexOf("\n    steps:"));
const steps=text.slice(text.indexOf("\n    steps:")).split(/\n(?=      - )/).slice(1);
test("the first kit step of the release build can read the commit's runs and pull request",()=>{
 const permissions=archive.slice(archive.indexOf("    permissions:"));
 assert.deepEqual([...permissions.matchAll(/^      ([a-z-]+): (\w+)\b/gm)].map(m=>m[1]+":"+m[2]).sort(),["actions:read","contents:read","pull-requests:read"]);
 const first=steps.find(step=>/node scripts\/kit\.mjs/.test(step));
 assert.match(first,/^          GITHUB_TOKEN: \$\{\{ github\.token \}\}$/m);
});
test("no dependency's install script sees that token",()=>{
 const installs=steps.filter(step=>/^\s*(run: )?npm ci$/m.test(step));
 assert.equal(installs.length,1);
 for(const step of installs)assert.doesNotMatch(step,/token/i);
 // nor through the environment of the job or of the whole workflow
 assert.doesNotMatch(text.slice(0,text.indexOf("\n    steps:")),/^ *env:|github\.token|secrets\./mi);
});
