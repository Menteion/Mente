// How the workflow policy classes jobs for the tests' sandbox (README.md in this directory): the
// testing jobs, the jobs left outside it with their reasons, and the runners a job may name.

import { commandText, commandsOf, pipelineText, readShell, wordsOf } from "./shell.mjs";
import { NIGHTLY_ALARM_JOBS, PAGES_DEPLOY_JOB, isPlain } from "./workflows.mjs";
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

/// Every required job that runs on a Linux runner is in exactly one of three lists, each with its
/// reason: SANDBOXED_JOBS, whose code of the change runs in the sandbox; LEFT_OUTSIDE, which runs code
/// of the change outside it; and GATE_ONLY, which runs none but the gate's own scripts. A job in
/// none of them fails the check below, so that a job that leaves the sandboxed ones, or a required job
/// added later, is classified where review sees it, not by a pattern of what its steps run.
///
/// LEFT_OUTSIDE: in each, the change's own code produces the evidence its step reads, so a sandbox
/// would keep that code from the runner but not from its own result; what bringing each in would
/// take is in ROADMAP.md, M2, the guards of the audit.
export const LEFT_OUTSIDE = new Map([
  ["ci.yml#bench", "its tests read the base branch's medians from a file of the runner's and write the job's summary"],
  ["ci.yml#tier1-latency", "its test writes the job's summary"],
  ["ci.yml#debuggers", "a script of the change drives the debugger over the binary it built"],
  ["ci.yml#docs", "it runs the change's own node code: the benchmark's checker and its tests, the harness's tests and the documentation tools"],
  ["smt.yml#z3", "it runs mn by its path, which cargo's runner never sees, and writes outside the workspace"],
  ["fuzz.yml#fuzz", "it runs mn by its path, which cargo's runner never sees, and writes outside the workspace"],
  ["mir-mutants.yml#gate", "it runs mn by its path, which cargo's runner never sees, and writes outside the workspace"],
  ["perf.yml#kernels", "it measures mn and its kernels through perf, with the base branch's compiler beside the change's"],
  ["harness.yml#fixtures", "its own sandbox confines agent code, not mn"],
  ["pages.yml#build", "it runs the change's site generator, its tests and `mn explain`, whose output is the site its link check reads"],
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
/// The labels a job may run on: each a literal, or a matrix value that is one.
export const RUNNERS = new Set(["ubuntu-24.04", "ubuntu-24.04-arm", "windows-2025"]);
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
// ------------------------------------------------------------------------- cargo's forms

/// A word that names cargo or nextest wherever it stands: as a program, a path's last part, an
/// assignment's value or inside a quoted text.
const CARGO_WORD = /(^|[\s;&|(=/"'])cargo(-nextest)?(\s|$|["'])/;
/// A path into target/, where the built binaries are, cargo's runner named or unset, and the count
/// of sandboxed commands written by hand.
const SANDBOX_TEXT = [/(^|[^\w.-])target\//, /CARGO_TARGET_|_RUNNER\b|test-sandbox-(runs\.log|cost)\b/];

/// What a simple command does with the change's code, read from its words as cargo and libtest
/// read them, by a closed table of forms (the T3 bug hunt of 19bfe68b: a lookahead for `--no-run`
/// anywhere in a line took `-- --skip --no-run`, the value of libtest's `--skip`, for a build, and
/// a line that started as a build was never read past its `&&`):
/// - "runs": nextest's run and list, which run every test executable, `cargo run`, `cargo test`
///   but in a build's form, `cargo mutants` but listing, and the proof of the overflow checks,
///   exactly `bash .github/scripts/overflow-proof.sh`; each under `timeout <duration>` or not;
/// - "builds": `cargo fmt`, `cargo clippy`, `cargo install cargo-mutants`, `cargo test` with
///   `--no-run` among cargo's own arguments and nothing for the test binaries, `cargo test` with
///   `--doc` and exactly `--list` for the test binaries, and `cargo mutants` with `--list` as a word
///   of its own among cargo's arguments and nothing after a `--`;
/// - "unread": cargo in any other form (`cargo t`, `cargo build`, an option before the
///   subcommand, a `--config` among its arguments, cargo named by a path or inside another
///   command's words), the proof in any other form, a path into target/, cargo's runner, and the
///   count of sandboxed commands;
/// - null: a command that is none of these.
/// A cargo form also says whether a variable is set before cargo (`assigns`), which could name its
/// runner or its flags, and which stepReading takes as unread.
/// The arguments after the first `--` are the test binaries' (`test`), each a literal or null for
/// a word an expansion builds.
export function cargoForm(c) {
  if (c.type !== "simple") return (c.redirs ?? []).some((r) => SANDBOX_TEXT.some((re) => re.test(r.text))) ? { kind: "unread" } : null;
  const texts = c.items.map((it) => it.text);
  if (texts.some((t) => SANDBOX_TEXT.some((re) => re.test(t)))) return { kind: "unread" };
  const words = wordsOf(c);
  const lit = words.map((w) => w.literal);
  const assigns = c.items.some((it) => it.kind === "assign");
  if (words.some((w) => w.v.includes("overflow-proof.sh"))) {
    const exact = !assigns && c.items.length === 2 && lit[0] === "bash" && lit[1] === ".github/scripts/overflow-proof.sh";
    return exact ? { kind: "runs", sub: "proof", test: null } : { kind: "unread" };
  }
  const timed = lit[0] === "timeout" && /^\d+[smhd]?$/.test(lit[1] ?? "");
  const start = timed ? 2 : 0;
  const program = lit[start];
  if (program !== "cargo" && program !== "cargo-nextest") return texts.some((t) => CARGO_WORD.test(t)) ? { kind: "unread" } : null;
  let rest = lit.slice(start + 1);
  if (program === "cargo-nextest") {
    if (rest[0] !== "nextest") return { kind: "unread" };
    rest = ["nextest", ...rest.slice(1)];
  }
  const sub = rest[0];
  if (typeof sub !== "string" || /^[-+]/.test(sub)) return { kind: "unread" };
  const args = rest.slice(1);
  const dd = args.indexOf("--");
  const own = dd < 0 ? args : args.slice(0, dd);
  const test = dd < 0 ? null : args.slice(dd + 1);
  if (own.some((a) => a !== null && /^--config(=|$)/.test(a))) return { kind: "unread" };
  const form = (kind) => ({ kind, sub, timeout: timed ? lit[1] : null, test, assigns });
  if (sub === "nextest") return own[0] === "run" || own[0] === "list" ? form("runs") : { kind: "unread" };
  if (sub === "fmt" || sub === "clippy") return form("builds");
  if (sub === "install") return own[0] === "cargo-mutants" ? form("builds") : { kind: "unread" };
  if (sub === "test") {
    if (own.includes("--no-run") && test === null) return form("builds");
    if (own.includes("--doc") && test?.length === 1 && test[0] === "--list") return form("builds");
    return form("runs");
  }
  if (sub === "run") return form("runs");
  if (sub === "mutants") return own.includes("--list") && test === null ? form("builds") : form("runs");
  return { kind: "unread" };
}

/// One top-level and-or list of a script as one line of its text.
const itemText = (it) => `${pipelineText(it.node.first)}${it.node.rest.map((r) => ` ${r.op} ${pipelineText(r.pipeline)}`).join("")}${it.sep === "&" ? " &" : ""}`;

/// A step's script as the sandbox's rules read it, from the tree readShell gives: `lines`, the text
/// of each top-level and-or list; `runs`, the indices of those that run code of the change, each
/// a command that runs it standing first in its list, at the script's top level, alone or kept by
/// exactly `|| status=$?`, not in the background; `forms`, the form of each of those; and `unread`,
/// the text of each command anywhere in the script, in a substitution, a compound command or after
/// a `&&` included, whose form is unread, or that runs code anywhere but where `runs` reads it, so
/// that no command runs code where the rules over the order of a step's lines do not see it. Throws
/// UnreadableScript for a script outside the reader's subset.
export function stepReading(script) {
  const tree = readShell(script);
  const lines = tree.items.map(itemText);
  const runs = [];
  const forms = new Map();
  const placed = new Set();
  tree.items.forEach((it, k) => {
    const c = it.node.first.commands[0];
    const f = cargoForm(c);
    if (f?.kind !== "runs") return;
    const kept = it.node.rest.length === 0 || (it.node.rest.length === 1 && it.node.rest[0].op === "||" && pipelineText(it.node.rest[0].pipeline) === "status=$?");
    if (!kept || it.sep === "&" || it.node.first.bang) return;
    placed.add(c);
    runs.push(k);
    forms.set(k, f);
  });
  const unread = commandsOf(tree).flatMap((c) => {
    const f = cargoForm(c);
    if (f?.kind === "unread" || f?.assigns) return [commandText(c)];
    if (f?.kind === "runs" && !placed.has(c)) return [`${commandText(c)} (where the order of the step's commands does not read it)`];
    return [];
  });
  return { lines, runs, forms, unread };
}
