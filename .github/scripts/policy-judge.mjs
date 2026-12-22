// Runs the workflow policy's tests under its runtime (policy-runtime-judge in
// docs/design-review.md): each test file in a process of its own, under node's permission model with
// no grant to start a process, an addon, WASI or an inspector, workers for node's loader thread
// alone, no code generated from strings, and the preload, whose hooks, on that thread, load only the
// builtins the policy uses and the files the code owner holds, by real path. The verdict is read
// here, from the runner's events, against the exact count of tests the policy's list pins for each
// file (lib/policy-launch.mjs).
//
//   node .github/scripts/policy-judge.mjs <test files or globs, relative to the root>
//
// It runs after the collector (policy-collect.mjs), whose facts give the tracked files, and outside
// the runtime itself, as the collector and the run tests do (policy-run.test.mjs), started by node
// with no option and no NODE_OPTIONS, which node would pass on to every test process.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GATE_FILES, owns } from "./lib/gate-files.mjs";
import { launch } from "./lib/policy-launch.mjs";
import { admittedFiles } from "./lib/policy-runtime.mjs";

// No module of the policy itself: the launcher runs outside the runtime, and the pins hold it and
// each module it imports (the policy cannot pin pins.mjs). So it reads the two facts it needs as
// files: the tracked files the collector wrote, and the count of tests the policy's list pins for
// each file it runs.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const json = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

/// The common git directory of a worktree, whose files the policy reads to find the commit checked
/// out; none for a checkout whose `.git` is a directory under the root.
function gitDirs(root) {
  const dotGit = path.join(root, ".git");
  if (!fs.existsSync(dotGit) || fs.statSync(dotGit).isDirectory()) return [];
  const gitDir = path.resolve(root, /^gitdir: (.+)$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1].trim() ?? "");
  const common = path.join(gitDir, "commondir");
  return [fs.existsSync(common) ? path.resolve(gitDir, fs.readFileSync(common, "utf8").trim()) : gitDir];
}

async function main(patterns) {
  if (patterns.length === 0) {
    console.error("usage: node .github/scripts/policy-judge.mjs <test files or globs>");
    return 1;
  }
  const root = fs.realpathSync.native(ROOT);
  const tracked = json("target/policy-facts.json").tracked;
  const checks = json(".github/scripts/policy/modules.json").checks;
  if (!Array.isArray(tracked) || checks === null || typeof checks !== "object" || !Object.values(checks).every(Number.isInteger)) {
    console.error("the workflow policy's run: no tracked files or counts of tests: run node .github/scripts/policy-collect.mjs first");
    return 1;
  }
  // The files the patterns name, as node's glob reads them; each must be one the list counts, and
  // the list counts no other.
  const named = [...new Set(patterns.flatMap((p) => fs.globSync(p, { cwd: root }).map((f) => f.split(path.sep).join("/"))))].sort();
  const problems = [];
  for (const f of named) if (!Object.hasOwn(checks, f)) problems.push(`${f} runs, but the policy's list pins no count for it`);
  for (const f of Object.keys(checks)) if (!named.includes(f)) problems.push(`${f} has a count in the policy's list, but does not run`);
  if (problems.length === 0) {
    // Each by its path under the root's real path: the hooks judge a URL by its real path, so a
    // tracked link admits nothing.
    const admitted = admittedFiles(tracked, GATE_FILES, owns).map((f) => path.join(root, f));
    // Outside the directory the run may write, so no test can change what the preload admits.
    const config = path.join(root, "target", "policy-runtime.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mente-policy-")));
    try {
      const files = named.map((f) => path.join(root, f));
      const expected = new Map(named.map((f) => [path.join(root, f), checks[f]]));
      const preload = pathToFileURL(path.join(root, ".github/scripts/policy-preload.mjs")).href;
      const result = await launch({ root, temp, reads: gitDirs(root), preload, files, expected, admitted, config, env: { ...process.env }, platform: process.platform });
      problems.push(...result.problems);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  for (const p of problems) console.error(`the workflow policy's run: ${p}`);
  return problems.length === 0 ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
