// The workflow policy's collector (policy-runtime-judge in docs/design-review.md): the facts the
// policy reads from git, gathered here, so that the policy itself starts no process. It runs git
// alone, with arguments fixed here, and writes target/policy-facts.json, which
// the policy's modules (.github/scripts/policy/) read and refuse when they are of another commit than the one
// checked out.
//
//   node .github/scripts/policy-collect.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_ISOLATION, gitEnv } from "./lib/git-isolation.mjs";

// It takes no arguments, and refuses one before it reads anything.
if (process.argv.slice(2).length > 0) {
  console.error("usage: node .github/scripts/policy-collect.mjs, which takes no arguments");
  process.exit(2);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/// git isolated from every program the repository's configuration names and from any fetch
/// (lib/git-isolation.mjs, which .github/scripts/mutants-floor.mjs imports too).
const git = (args) => execFileSync("git", [...GIT_ISOLATION, ...args], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: gitEnv(process.env) });

/// The base the pull request or merge group is checked against: the event's, or the merge base
/// with origin/main.
function policyBase() {
  // The event the runner describes: the step sets no environment of its own (the Rust guard), so
  // nothing in a pull request can point this elsewhere.
  const name = process.env.GITHUB_EVENT_NAME;
  if (name && process.env.GITHUB_EVENT_PATH) {
    const payload = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const base = { pull_request: payload.pull_request?.base?.sha, merge_group: payload.merge_group?.base_sha, push: payload.before }[name];
    if (base && !/^0+$/.test(base)) return base;
  }
  try {
    return git(["merge-base", "HEAD", "origin/main"]).trim();
  } catch {
    return "HEAD";
  }
}

// The base as a full commit id, whatever form named it.
const base = git(["rev-parse", "--verify", `${policyBase()}^{commit}`]).trim();
const facts = {
  // The commit the facts are of, which the policy compares with the one checked out.
  head: git(["rev-parse", "HEAD"]).trim(),
  // The files of the repository, as git's index holds them.
  tracked: git(["ls-files", "-z"]).split("\0").filter(Boolean),
  // The milestones' tags, and ROADMAP.md as the base holds it.
  base,
  tags: git(["tag", "-l"]).split(/\r?\n/).filter(Boolean),
  // The blob as stored: cat-file runs no textconv filter, which `git show` may.
  baseRoadmap: git(["cat-file", "blob", `${base}:ROADMAP.md`]),
};
// Each tracked TypeScript file as node runs it, its types stripped to blanks that keep every line and
// column, which the policy's reading of modules (policy/js.mjs) parses: the policy runs under hooks
// that refuse node:module. A file the stripper refuses is null, which the policy refuses in turn.
facts.stripped = Object.fromEntries(
  facts.tracked
    .filter((f) => f.endsWith(".ts"))
    .map((f) => {
      try {
        return [f, stripTypeScriptTypes(fs.readFileSync(path.join(ROOT, f), "utf8"), { mode: "strip" })];
      } catch {
        return [f, null];
      }
    }),
);
fs.mkdirSync(path.join(ROOT, "target"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "target", "policy-facts.json"), JSON.stringify(facts));
console.log(`the workflow policy's facts: ${facts.tracked.length} tracked files at ${facts.head.slice(0, 12)}, base ${base.slice(0, 12)}`);
