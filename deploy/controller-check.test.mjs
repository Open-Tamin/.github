import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controllerCheck, controllerPlan, fetchController, ORGANISATION_URL } from "./controller-check.mjs";

test("the controller is a clean repository root on a freshly fetched origin/main", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctl-"));
  const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  const commit = (cwd, file) => { writeFileSync(join(cwd, file), file); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", file); return git(cwd, "rev-parse", "HEAD"); };
  try {
    const origin = join(dir, "origin"), clone = join(dir, "clone");
    mkdirSync(join(origin, "deploy"), { recursive: true }); git(origin, "init", "-q", "-b", "main"); commit(origin, "deploy/a");
    execFileSync("git", ["clone", "-q", origin, clone]);
    // The remote is named as the organisation's repository; git is pointed at the local copy for it.
    const url = "https://github.com/Open-Tamin/.github.git";
    git(clone, "config", "url." + origin + ".insteadOf", url);
    git(clone, "remote", "set-url", "origin", url);
    // origin moved on after the clone: only a fetch knows the newer commit is on main
    const newer = commit(origin, "b");
    git(clone, "fetch", "-q", origin, newer); git(clone, "checkout", "-q", "--detach", newer);
    assert.deepEqual(controllerCheck(clone), { head: newer, unmerged: false });
    assert.throws(() => controllerCheck(join(clone, "deploy")), /repository root/);
    symlinkSync(clone, join(dir, "link"));
    assert.equal(controllerCheck(join(dir, "link")).head, newer);
    assert.throws(() => controllerCheck("clone"), /absolute/);
    for (const other of ["https://github.com/someone/.github.git", "https://github.com.evil.example/Open-Tamin/.github", origin]) {
      git(clone, "remote", "set-url", "origin", other);
      assert.throws(() => controllerCheck(clone), /origin is not Open-Tamin\/\.github/, other);
      assert.throws(() => controllerCheck(clone, { unmerged: true }), /origin is not/, other);
    }
    for (const ssh of ["git@github.com:Open-Tamin/.github.git", "https://github.com/Open-Tamin/.github"]) {
      git(clone, "config", "url." + origin + ".insteadOf", ssh); git(clone, "remote", "set-url", "origin", ssh);
      assert.equal(controllerCheck(clone).head, newer, ssh);
      git(clone, "config", "--unset", "url." + origin + ".insteadOf");
    }
    git(clone, "config", "url." + origin + ".insteadOf", url); git(clone, "remote", "set-url", "origin", url);
    const local = commit(clone, "c");
    assert.throws(() => controllerCheck(clone), /not on origin\/main/);
    assert.deepEqual(controllerCheck(clone, { unmerged: true }), { head: local, unmerged: true });
    writeFileSync(join(clone, "d"), "d");
    assert.throws(() => controllerCheck(clone, { unmerged: true }), /uncommitted/);
    rmSync(join(clone, "d")); rmSync(origin, { recursive: true });
    assert.throws(() => controllerCheck(clone), /fetch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the controller of a release is a fresh copy of the organisation's main, whatever git is configured to do",()=>{
 const dir=mkdtempSync(join(tmpdir(),"fetched-"));
 const env={...process.env};
 try{
  const git=(cwd,...a)=>execFileSync("git",["-C",cwd,"-c","user.name=t","-c","user.email=t@example.invalid","-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null",...a],{encoding:"utf8"}).trim();
  const repo=name=>{const path=join(dir,name);mkdirSync(path);git(path,"init","-q","-b","main");writeFileSync(join(path,"f"),name);git(path,"add","-A");git(path,"commit","-qm",name);return path;};
  const real=repo("real"),evil=repo("evil"),url="file://"+real;
  // a user-level rewrite and one injected through the environment both point the URL elsewhere
  writeFileSync(join(dir,".gitconfig"),'[url "file://'+evil+'"]\n\tinsteadOf = '+url+"\n");
  Object.assign(process.env,{HOME:dir,GIT_CONFIG_COUNT:"1",GIT_CONFIG_KEY_0:"url.file://"+evil+".insteadOf",GIT_CONFIG_VALUE_0:url,GIT_DIR:join(evil,".git")});
  const dest=join(dir,"controller");mkdirSync(dest);
  const head=fetchController(dest,{url});
  for(const k of Object.keys(process.env))if(!(k in env))delete process.env[k];Object.assign(process.env,env);
  assert.equal(head,git(real,"rev-parse","HEAD"));
  assert.equal(readFileSync(join(dest,"f"),"utf8"),"real");
  assert.equal(ORGANISATION_URL,"https://github.com/"+JSON.parse(readFileSync(new URL("./opentamin.json",import.meta.url),"utf8")).owner+".git");
 }finally{for(const k of Object.keys(process.env))if(!(k in env))delete process.env[k];Object.assign(process.env,env);rmSync(dir,{recursive:true,force:true});}
});
test("an unmerged checkout may only rehearse, unless the owner says otherwise",()=>{
 const plan=f=>controllerPlan(f);
 assert.deepEqual(plan({}),{from:"main"});
 assert.deepEqual(plan({"verify-only":true}),{from:"main"});
 assert.deepEqual(plan({controller:"/c","controller-unmerged":true,"verify-only":true}),{from:"checkout",ownerAllowed:false});
 assert.deepEqual(plan({controller:"/c","controller-unmerged":true,"owner-allows-unmerged-controller":true}),{from:"checkout",ownerAllowed:true});
 assert.throws(()=>plan({controller:"/c","controller-unmerged":true}),/may only run with --verify-only/);
 for(const f of [{controller:"/c"},{controller:"/c","verify-only":true},{controller:"/c","owner-allows-unmerged-controller":true}])assert.throws(()=>plan(f),/--controller needs --controller-unmerged/);
 for(const f of [{"controller-unmerged":true},{"owner-allows-unmerged-controller":true}])assert.throws(()=>plan(f),/only with --controller/);
});
