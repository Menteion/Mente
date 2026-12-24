// How the workflow policy classes jobs for the tests' sandbox (README.md in this directory): the
// testing jobs, the jobs left outside it with their reasons, and the runners a job may name.

import { read } from "./repo.mjs";
import { NIGHTLY_ALARM_JOBS, PAGES_DEPLOY_JOB, isPlain, namedShells, stepScripts } from "./workflows.mjs";
/// The mutation runs: the jobs that run cargo-mutants over the change's mutants, a pull request's
/// shards and the full run's.
export const MUTATION_JOBS = ["mutants.yml#shard", "mutants-full.yml#full"];
/// The pinned jobs that run the workspace's tests through nextest, under the shared limits, and
/// record their tools: the required Rust jobs, the plan of a pull request's mutation run, which
/// times its tests, and the mutation runs.
export const TESTING_JOBS = ["ci.yml#rust", "mutants.yml#plan", ...MUTATION_JOBS];
/// What names the sandbox as cargo's runner in a step, and starts the count of what ran in it: the
/// testing jobs' limits, which source the second, or the second alone.
export const SANDBOX_SOURCES = [". .github/scripts/limits.sh", ". .github/scripts/test-sandbox-env.sh"];
/// The lines of the sandbox's script and the tools' a step of a sandboxed job runs: what records the
/// tools and checks them, and what sets the sandbox up and proves it on the runner with the canary.
export const RECORD = "/usr/bin/bash .github/scripts/tools.sh record";
export const VERIFY = "/usr/bin/bash .github/scripts/tools.sh verify";
export const SETUP = "/usr/bin/bash .github/scripts/test-sandbox.sh setup";
export const CHECK = "/usr/bin/bash .github/scripts/test-sandbox.sh check";
/// What a step that ran code of the change ends with, before the check of the tools: at least one
/// command ran in the sandbox, or, after cargo-mutants, at least one for each mutant caught.
export const RAN = "/usr/bin/bash .github/scripts/test-sandbox.sh ran";
/// What the job's last step that runs code of the change holds right after its `ran`: the sandbox
/// added under a tenth to the job's time.
export const BOUND = "/usr/bin/bash .github/scripts/test-sandbox.sh bound";
/// Whether a line of a step runs code of the change: tests through nextest or cargo, under
/// `timeout` or not, nextest's list, which runs every test executable, a binary through
/// `cargo run`, mutants, and the proof of the overflow checks, which runs a test of every crate. A
/// build (`--no-run`) and a list of mutants or of doctests run none.
export const runsCode = (line) =>
  /^(timeout \S+ )?(cargo-nextest nextest (run|list)\b|cargo nextest run\b|cargo run\b|cargo mutants (?!.*--list)|cargo test (?!.*(--no-run|--doc\b.*--list))|bash \.github\/scripts\/overflow-proof\.sh$)/.test(line);
/// The lines of cargo that run no code of the change: the formatter, the lints, the install of
/// cargo-mutants, a build of the tests, and the lists of doctests and of mutants.
const BUILDS_ONLY = /^cargo (fmt|clippy|install cargo-mutants|test [^|;&]*--no-run|test [^|;&]*--doc -- --list|mutants [^|;&]*--list)\b/;
/// Whether a line of a pinned job could start code of the change in a form the policy does not
/// read. The pin holds every line of these jobs, and a pin is rewritten only with the code
/// owner's approval; this rule names, for that review, the commonest ways past the sandbox: cargo
/// in any form but those above (its shorter spellings `cargo t` and `cargo r`, `cargo bench`, an
/// option before its subcommand, a command after a variable or inside another), a `--config` on
/// cargo's own line, which can name a runner or a wrapper, the proof of the overflow checks with
/// anything after it, a path into target/, where the built binaries are, cargo's runner named or
/// unset, and the count of sandboxed commands written by hand.
export const runsCodeUnread = (line) => {
  if (line.startsWith("#")) return false;
  const cargo = /(^|[\s;&|(])cargo(-nextest)?\s/.test(line);
  if (cargo && !(runsCode(line) || BUILDS_ONLY.test(line))) return true;
  if (cargo && /\s--config[\s=]/.test(line)) return true;
  if (/overflow-proof\.sh/.test(line) && !runsCode(line)) return true;
  return /(^|[^\w.-])target\//.test(line) || /CARGO_TARGET_|_RUNNER\b|test-sandbox-(runs\.log|cost)\b/.test(line);
};
/// The shell files a step of a sandboxed job may name: each is a gate file pinned whole, with rules or
/// a run test of its own.
export const SANDBOX_SHELLS = ["install-nextest.sh", "limits.sh", "overflow-proof.sh", "test-sandbox-env.sh", "test-sandbox.sh", "tools.sh"].map((f) => `.github/scripts/${f}`);
/// What a step of a sandboxed job runs that the sandbox's rules do not see. Those rules, and the ones
/// of the tests' runs, read a step's own lines, in their order: where the code of the change starts,
/// what stands before and after it, what is written for the steps after. A line of theirs in another
/// file would be out of their sight, and a rule that searches for it would say nothing. So a step names
/// no shell file but those of SANDBOX_SHELLS, and starts nothing through npm or npx. Another program that
/// runs a script of package.json, such as `node --run`, is not read here: in a job under the gate shell the
/// closed lists of its lines refuse it, and in mutants.yml the job's pin and review hold it.
export function outOfSight(s, textOf = read) {
  const found = [];
  for (const { text } of stepScripts(s.run, textOf)) {
    for (const f of namedShells(text)) if (!SANDBOX_SHELLS.includes(f)) found.push(`it names ${f}, whose lines the sandbox's rules do not read`);
    if (/\bnp[mx]\b/.test(text)) found.push("it runs a script or a program through npm, whose lines the sandbox's rules do not read");
  }
  return [...new Set(found)];
}

/// Every required job that runs on a Linux runner is in exactly one of three lists, each with its
/// reason: SANDBOXED_JOBS, whose code of the change runs in the sandbox; LEFT_OUTSIDE, which runs code
/// of the change outside it; and GATE_ONLY, which runs none but the gate's own scripts. A job in
/// none of them fails the check below, so that a job that leaves the sandboxed ones, or a required job
/// added later, is classified where review sees it, not by a pattern of what its steps run.
///
/// LEFT_OUTSIDE: each says what runs the change's code outside the sandbox and, for a job whose verdict is
/// read from what that code did, what the verdict rests on. What bringing each in would take is in
/// ROADMAP.md, M2, the guards of the audit.
export const LEFT_OUTSIDE = new Map([
  ["ci.yml#bench", "its tests read the base branch's medians from a file of the runner's and write the job's summary"],
  ["ci.yml#tier1-latency", "its test writes the job's summary"],
  ["ci.yml#debuggers", "what runs the change's code there is check.sh, its last line, which drives the debugger over the binary built from the change; the push guard's tests and the lines before it run files the owner holds"],
  ["ci.yml#docs", "it runs the owner's node code, which starts git and sandboxes of its own"],
  ["smt.yml#z3", "it runs mn by its path, which cargo's runner never sees; its verdict rests on the change's exports, on --confirm and --compare, and on Z3's answers and the base's export, which are not the change's word, though its code could write over them"],
  ["fuzz.yml#fuzz", "it runs mn by its path, which cargo's runner never sees; its verdict rests on that mn's status and summary, which mn decides itself"],
  ["mir-mutants.yml#gate", "it runs mn by its path, which cargo's runner never sees; its verdict rests on that mn's status, which mn decides itself"],
  ["perf.yml#kernels", "it measures mn and its kernels through perf; its verdict rests on the counters, the owner's scripts, the base's compiler and the waivers, not on the change's word, though its code could write over the base's mn or the results while it runs"],
  ["harness.yml#fixtures", "its own sandbox confines agent code, not mn"],
  ["pages.yml#build", "its verdict rests on the change's own site generator and link check, over what the change's mn prints: site/ has no code owner, so they decide it themselves"],
]);
/// GATE_ONLY: the required or pinned jobs that run no code of the change but the gate's own scripts
/// under .github/. Each is pinned whole, with every script it runs: an allowlist of exact steps, where a
/// rule that read the steps for tools by their names let through every spelling it did not know
/// (`sh -c`, a quoted name, a path to the tool, node's child_process; the third review of 980965e).
export const GATE_ONLY = new Map([
  ["commits.yml#commits", "it runs .github/scripts/commits.mjs alone, over the commits' text and the pull request's"],
  [PAGES_DEPLOY_JOB, "it deploys the site its build job made from a tag the build proved in main's history, and runs nothing else"],
  ...NIGHTLY_ALARM_JOBS.map((key) => [key, "it runs .github/scripts/nightly-alarm.mjs alone, with the results of the jobs it needs"]),
  ["mutants.yml#aggregate", "it checks out nothing: one step reads the plan's outputs and the shards' result"],
]);
/// Each label a job may run on, with the platform's name in the names of its checks: the one place
/// that says which runner a check named for a platform ran on (platformProblems of
/// actions-and-permissions.test.mjs).
export const PLATFORMS = new Map([
  ["ubuntu-24.04", "x86-64 Linux"],
  ["ubuntu-24.04-arm", "AArch64 Linux"],
  ["windows-2025", "x86-64 Windows"],
]);
/// The labels a job may run on: each a literal, or a matrix value that is one.
export const RUNNERS = new Set(PLATFORMS.keys());
/// The runners a job names: its literal label, or each value its matrix gives the key `runs-on`
/// names; null when it names them otherwise (an expression, a list, a group).
export function runnersOf(job) {
  const on = job?.["runs-on"];
  if (typeof on !== "string") return null;
  const ref = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(on);
  if (!ref) return /\$\{\{/.test(on) ? null : [on];
  const matrix = job.strategy?.matrix;
  if (!isPlain(matrix)) return null;
  const values = Array.isArray(matrix[ref[1]]) ? matrix[ref[1]] : Array.isArray(matrix.include) ? matrix.include.map((c) => c?.[ref[1]]) : [];
  return values.length > 0 && values.every((v) => typeof v === "string") ? values : null;
}
