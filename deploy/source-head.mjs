// Native GitHub API, no SSH or additional credential creation.
// Controller code only. Never execute checked-out source while the source PAT is in scope.
import {execFileSync} from "node:child_process";
import {appendFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {CONFIG} from "./opentamin.mjs";
const SHA=/^[a-f0-9]{40}$/;
const deny=m=>{throw Error("T=0 SOURCE DENIED: "+m);};
export async function verifySource({env,operation,fetcher=fetch,git}){
 if(env.GITHUB_REPOSITORY!==CONFIG.owner||env.GITHUB_REF!=="refs/heads/main")deny("owner main required");
 if(!["source","head-api"].includes(operation)||!env.GH_PAT)deny("existing GitHub PAT not available to read source");
 const remote=git(["remote","get-url","origin"]).trim();
 if(!["https://github.com/"+CONFIG.source,"https://github.com/"+CONFIG.source+".git"].includes(remote))deny("source remote identity mismatch");
 const checkout=git(["rev-parse","HEAD"]).trim();
 if(!SHA.test(checkout))deny("invalid checked out commit");
 const parents=git(["rev-list","--parents","-n","1","HEAD"]).trim().split(/\s+/);
 if(parents.length!==3||parents[0]!==checkout||!parents.every(x=>SHA.test(x))||!git(["log","-1","--format=%s"]).startsWith("Merge pull request #"))deny("source is not a reviewed PR merge commit");
 const r=await fetcher("https://api.github.com/repos/"+CONFIG.source+"/git/ref/heads/main",{method:"GET",redirect:"error",headers:{"Authorization":"Bearer "+env.GH_PAT,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","Cache-Control":"no-cache"},signal:AbortSignal.timeout(15000)});
 if(!r.ok)deny("GitHub source main read failed ("+r.status+")");
 const data=await r.json();
 if(data.ref!=="refs/heads/main"||data.object?.type!=="commit"||!SHA.test(data.object.sha)||data.object.sha!==checkout)deny("reviewed source main differs from checkout");
 if(operation==="head-api"&&(!SHA.test(env.TESTED_SHA||"")||env.TESTED_SHA!==checkout))deny("source main moved after testing");
 return {repository:CONFIG.source,sha:checkout};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 try{
 const env=process.env;
 const git=args=>execFileSync("git",["-C","source",...args],{encoding:"utf8",timeout:10000,env:{PATH:env.PATH,HOME:env.HOME,GIT_CONFIG_NOSYSTEM:"1",GIT_TERMINAL_PROMPT:"0"}});
 const operation=process.argv[2],r=await verifySource({env,operation,git});
 if(operation==="source"){
 if(!env.GITHUB_OUTPUT)deny("missing step output");
 appendFileSync(env.GITHUB_OUTPUT,"sha="+r.sha+"\n");
 }
 console.log("Verified reviewed source "+r.repository+" "+r.sha);
 }catch(e){console.error(String(e.message).startsWith("T=0 SOURCE DENIED:")?e.message:"T=0 SOURCE DENIED: native source verification failed");process.exitCode=1;}
}
