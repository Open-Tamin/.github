// Owner-only source admission: GitHub API is the authority, never a commit subject or SSH key.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const config=JSON.parse(readFileSync(new URL("./opentamin.json",import.meta.url),"utf8"));
const HEX=/^[a-f0-9]{40}$/;
const deny=msg=>{throw Error("T=0 DENIED: "+msg);};
function sourceClient(token,fetcher){
 if(typeof token!=="string"||!token.trim())deny("existing protected GH_PAT unavailable");
 const root="https://api.github.com/repos/"+config.source;
 return async(path,accept="application/vnd.github+json")=>{
  const response=await fetcher(root+path,{method:"GET",redirect:"error",headers:{authorization:"Bearer "+token,accept,"x-github-api-version":"2022-11-28"},signal:AbortSignal.timeout(15000)});
  if(!response.ok)deny("GitHub source admission HTTP "+response.status);
  return response;
 };
}
export async function readReviewedRelease(token,sha,{fetcher=fetch}={}){
 if(!HEX.test(sha||""))deny("invalid immutable release SHA");
 const response=await sourceClient(token,fetcher)("/contents/release.json?ref="+sha,"application/vnd.github.raw+json");
 const text=await response.text();
 if(text.length>65536)deny("release contract exceeds bound");
 return JSON.parse(text);
}
export async function reviewedSource(token,{fetcher=fetch,expectedSha,expectedPr}={}){
 const client=sourceClient(token,fetcher);
 const get=async path=>(await client(path)).json();
 const ref=await get("/git/ref/heads/"+config.branch);
 const sha=ref?.object?.sha;
 if(ref?.ref!=="refs/heads/"+config.branch||ref?.object?.type!=="commit"||!HEX.test(sha||""))deny("invalid private main ref");
 if(expectedSha&&sha!==expectedSha)deny("reviewed source HEAD changed");
 const prs=await get("/commits/"+sha+"/pulls?per_page=100");
 if(!Array.isArray(prs))deny("invalid associated PR response");
 const matching=prs.filter(p=>p.state==="closed"&&typeof p.merged_at==="string"&&p.merged_at.length>0&&p.merge_commit_sha===sha&&p.base?.ref===config.branch&&p.base?.repo?.full_name===config.source&&Number.isSafeInteger(p.number)&&p.number>0);
 if(matching.length!==1)deny("exactly one merged source PR required");
 const pr=String(matching[0].number);
 if(expectedPr&&pr!==expectedPr)deny("reviewed PR identity changed");
 return {sha,pr};
}
function git(args,{token}={}){
 const env={...process.env,GIT_TERMINAL_PROMPT:"0",GIT_ASKPASS:"/bin/false",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_TRACE:"0",GIT_TRACE_CURL:"0",GIT_CURL_VERBOSE:"0"};
 delete env.GH_PAT;
 delete env.GIT_CONFIG_PARAMETERS;
 for(const key of Object.keys(env))if(/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key))delete env[key];
 env.GIT_CONFIG_COUNT=token?"2":"0";
 if(token){
  env.GIT_CONFIG_KEY_0="http.https://github.com/.extraheader";
  env.GIT_CONFIG_VALUE_0="AUTHORIZATION: Basic "+Buffer.from("x-access-token:"+token).toString("base64");
  env.GIT_CONFIG_KEY_1="http.followRedirects";env.GIT_CONFIG_VALUE_1="false";
 }
 try{return execFileSync("git",args,{env,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();}
 catch{deny("private source git operation failed");}
}
async function main(){
 const e=process.env;
 if(e.GITHUB_REPOSITORY!==config.owner||e.GITHUB_REF!=="refs/heads/main"||!e.GITHUB_OUTPUT)deny("non-owner ref");
 const verify=process.argv[2]==="--verify-only";
 if(process.argv.length>(verify?3:2))deny("unsupported arguments");
 if(verify&&(!HEX.test(e.TESTED_SHA||"")||!e.TESTED_PR))deny("missing tested source proof");
 const proof=await reviewedSource(e.GH_PAT,{expectedSha:verify?e.TESTED_SHA:undefined,expectedPr:verify?e.TESTED_PR:undefined});
 const remote="https://github.com/"+config.source+".git";
 if(!verify)git(["clone","--depth","4","--single-branch","--no-tags","--branch",config.branch,remote,"source"],{token:e.GH_PAT});
 if(git(["-C","source","remote","get-url","origin"])!==remote)deny("source repository changed");
 if(git(["-C","source","rev-parse","HEAD"])!==proof.sha)deny("checked-out source differs from reviewed SHA");
 const parents=git(["-C","source","rev-list","--parents","-n","1","HEAD"]).split(/\s+/);
 if(parents.length!==3)deny("source is not a two-parent PR merge");
 await reviewedSource(e.GH_PAT,{expectedSha:proof.sha,expectedPr:proof.pr});
 if(!verify)appendFileSync(e.GITHUB_OUTPUT,"sha="+proof.sha+"\nreviewed_pr="+proof.pr+"\n");
 console.log("Verified exact GitHub source SHA "+proof.sha+" and merged PR #"+proof.pr);
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 try{await main();}catch(error){console.error(error.message);process.exitCode=1;}
}
