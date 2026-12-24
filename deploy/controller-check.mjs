// Where a runner's controller code comes from: a fresh copy of the organisation's main for a release, or a local checkout for a
// rehearsal. A runner carries an identical copy of this file beside itself, so that no checkout has to vouch for itself.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

const OWNER = "Open-Tamin/.github"; // a test holds it to opentamin.json
export const ORGANISATION_URL = "https://github.com/" + OWNER + ".git";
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

/** An unmerged checkout may only rehearse (--verify-only); releasing from one is the owner's explicit, recorded choice. */
export function controllerPlan(flags) {
  const checkout = flags.controller !== undefined, owner = !!flags["owner-allows-unmerged-controller"];
  if (!checkout) {
    if (flags["controller-unmerged"] || owner) throw Error("--controller-unmerged and --owner-allows-unmerged-controller go only with --controller");
    return { from: "main" };
  }
  if (!flags["controller-unmerged"]) throw Error("--controller needs --controller-unmerged: a release takes the controller from the organisation's main");
  if (!flags["verify-only"] && !owner) throw Error("an unmerged checkout may only run with --verify-only (or the owner's --owner-allows-unmerged-controller)");
  return { from: "checkout", ownerAllowed: owner };
}

// git as if nothing were configured: no user, system or environment configuration (no URL rewrite), no hooks, no inherited repository.
function isolatedEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") || k === "GIT_SSL_CAINFO"));
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
}

/** Checks out the main of `url` into the empty directory `dest` and returns that commit. A runner passes no url. */
export function fetchController(dest, { url = ORGANISATION_URL } = {}) {
  const git = (...a) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", dest, ...a], { encoding: "utf8", env: isolatedEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: 120000 }).trim();
  git("init", "-q");
  git("fetch", "-q", "--depth", "1", url, "main");
  git("checkout", "-q", "FETCH_HEAD");
  return git("rev-parse", "HEAD");
}
