import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controllerCheck } from "./controller-check.mjs";

test("the controller is a clean repository root on a freshly fetched origin/main", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctl-"));
  const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  const commit = (cwd, file) => { writeFileSync(join(cwd, file), file); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", file); return git(cwd, "rev-parse", "HEAD"); };
  try {
    const origin = join(dir, "origin"), clone = join(dir, "clone");
    mkdirSync(join(origin, "deploy"), { recursive: true }); git(origin, "init", "-q", "-b", "main"); commit(origin, "deploy/a");
    execFileSync("git", ["clone", "-q", origin, clone]);
    // origin moved on after the clone: only a fetch knows the newer commit is on main
    const newer = commit(origin, "b");
    git(clone, "fetch", "-q", origin, newer); git(clone, "checkout", "-q", "--detach", newer);
    assert.deepEqual(controllerCheck(clone), { head: newer, unmerged: false });
    assert.throws(() => controllerCheck(join(clone, "deploy")), /repository root/);
    symlinkSync(clone, join(dir, "link"));
    assert.equal(controllerCheck(join(dir, "link")).head, newer);
    assert.throws(() => controllerCheck("clone"), /absolute/);
    const local = commit(clone, "c");
    assert.throws(() => controllerCheck(clone), /not on origin\/main/);
    assert.deepEqual(controllerCheck(clone, { unmerged: true }), { head: local, unmerged: true });
    writeFileSync(join(clone, "d"), "d");
    assert.throws(() => controllerCheck(clone, { unmerged: true }), /uncommitted/);
    rmSync(join(clone, "d")); rmSync(origin, { recursive: true });
    assert.throws(() => controllerCheck(clone), /fetch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
