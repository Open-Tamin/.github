// The controller checkout the runner imports from, checked before a line of it is imported.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

const OWNER = JSON.parse(readFileSync(new URL("./opentamin.json", import.meta.url), "utf8")).owner;
const REMOTE = new RegExp("^(?:https://github\\.com/|git@github\\.com:)" + OWNER.replaceAll(".", "\\.") + "(?:\\.git)?$");

export function controllerCheck(dir, { unmerged = false } = {}) {
  if (!isAbsolute(dir)) throw Error("--controller must be an absolute path");
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000 }).trim();
  if (realpathSync(dir) !== realpathSync(git("rev-parse", "--show-toplevel"))) throw Error("--controller must be the repository root");
  // The configured URL, before any rewrite git applies to it.
  if (!REMOTE.test(git("config", "--get", "remote.origin.url"))) throw Error("--controller's origin is not " + OWNER);
  const head = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--", ".", ":(exclude).claude")) throw Error("the controller checkout has uncommitted changes");
  if (!unmerged) {
    try { git("fetch", "-q", "origin", "main"); } catch (e) { throw Error("could not fetch origin main: " + String(e.stderr || e.message).trim()); }
    try { git("merge-base", "--is-ancestor", head, "FETCH_HEAD"); } catch { throw Error("controller HEAD " + head + " is not on origin/main (--controller-unmerged to accept it)"); }
  }
  return { head, unmerged };
}
