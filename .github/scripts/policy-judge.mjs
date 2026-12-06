// Runs the workflow policy's tests under its runtime (policy-runtime-judge in
// docs/design-review.md): node's permission model with no grant to start a process, a worker, an
// addon, WASI or an inspector, no code generated from strings, and the preload, which loads only the
// builtins the policy uses and the files the code owner holds, by real path. Every test file runs in
// one process, so the run is judged by its TAP report as well as its exit: every test passed, and at
// least the checks the policy's list pins ran.
//
//   node .github/scripts/policy-judge.mjs <test files or globs, as node --test takes them>
//
// It runs after the collector (policy-collect.mjs), whose facts give the tracked files, and outside
// the runtime itself, as the collector and the run tests do (policy-run.test.mjs).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GATE_FILES, owns } from "./lib/gate-files.mjs";
import { BUILTINS, admittedFiles, reportProblems, runtimeArgs, runtimeEnv } from "./lib/policy-runtime.mjs";

// No module of the policy itself: the launcher runs outside the runtime, and the pins hold it and
// each module it imports (the policy cannot pin pins.mjs). So it reads the two facts it needs as
// files: the tracked files the collector wrote, and the count of checks the policy's list pins.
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

function main(files) {
  if (files.length === 0) {
    console.error("usage: node .github/scripts/policy-judge.mjs <test files or globs>");
    return 1;
  }
  const root = fs.realpathSync.native(ROOT);
  const tracked = json("target/policy-facts.json").tracked;
  const checks = json(".github/scripts/policy/modules.json").checks;
  if (!Array.isArray(tracked) || !Number.isInteger(checks)) {
    console.error("the workflow policy's run: no tracked files or count of checks: run node .github/scripts/policy-collect.mjs first");
    return 1;
  }
  // The run's configuration (runtimeConfig), outside the directory it may write, so no test can
  // change what the preload admits: the gate files, the policy's builtins, no spawner, no early end.
  const config = path.join(root, "target", "policy-runtime.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ files: admittedFiles(tracked, GATE_FILES, owns), builtins: [...BUILTINS], spawners: [], exit: false }));
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mente-policy-")));
  const args = runtimeArgs({ root, temp, reads: gitDirs(root), preload: pathToFileURL(path.join(root, ".github/scripts/policy-preload.mjs")).href, files });
  const env = runtimeEnv(process.env, config, temp, process.platform);
  const run = spawnSync(process.execPath, args, { cwd: root, env, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const problems = [];
  if (run.error) problems.push(`node did not run: ${run.error.message}`);
  else if (run.status !== 0) problems.push(`node ended with ${run.signal ? `signal ${run.signal}` : `status ${run.status}`}`);
  problems.push(...reportProblems(run.stdout ?? "", checks));
  fs.rmSync(temp, { recursive: true, force: true });
  for (const p of problems) console.error(`the workflow policy's run: ${p}`);
  return problems.length === 0 ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
