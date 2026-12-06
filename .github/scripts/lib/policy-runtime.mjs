// The workflow policy's runtime (policy-runtime-judge in docs/design-review.md, page A of the gate
// classes): what the policy's tests may load and do, as data and pure functions, shared by the
// launcher (policy-judge.mjs, through policy-launch.mjs), the preload it starts each test file with
// (policy-preload.mjs), the hooks the preload registers on node's loader thread (policy-hooks.mjs)
// and the tests that plant each route the runtime refuses (policy-run.test.mjs). No side effect runs
// on import.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/// The builtins a module of the policy may load, by name after `node:`: what the policy and its
/// libraries import, and nothing that starts a process or a thread, loads code another way
/// (`module`, `vm`, `v8`, `wasi`), or opens a debugger, a socket or a database. Default-deny: a
/// builtin not listed is refused, whatever node adds later.
export const BUILTINS = new Set(["assert", "assert/strict", "crypto", "fs", "os", "path", "test", "url", "util"]);

/// The members of `process` the preload removes before any module runs: the ways to reach a
/// builtin past the hooks, and to load an addon or replace the process.
export const REMOVED = ["getBuiltinModule", "binding", "_linkedBinding", "dlopen", "execve"];

/// The members that end the process, which the preload replaces with wrappers that always end it
/// with status 1: an early end is a failure, never a run that ended green with its checks unrun.
/// node's `exit` calls `reallyExit` when it is called, so both are wrapped over their originals,
/// never removed.
export const EXITS = ["exit", "reallyExit"];

/// The status a run ends with when the hooks refused a load, even where the script caught the
/// refusal: a report of the failure's kind for a code-owned step, which a script can undo by
/// removing the preload's listener, so never a boundary. The refusal itself throws.
export const REFUSED_STATUS = 97;

/// The options of node 24.22.1 that load code before the main module, in each spelling node takes
/// (`--x v`, `--x=v`): the preload requires them to be exactly one `--import` of itself, so that no
/// module runs before the hooks are registered. node is pinned; a node upgrade's pull request
/// rereads this list.
const CODE_LOADING = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader"]);

/// Each code-loading option of `execArgv`, as [option, value].
export function codeLoadingOptions(execArgv) {
  const out = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (!CODE_LOADING.has(name)) continue;
    if (eq >= 0) out.push([name, arg.slice(eq + 1)]);
    else out.push([name, execArgv[++i] ?? ""]);
  }
  return out;
}

/// Why a runtime run may not start, checked by the preload before it registers anything, from the
/// state node reports: `has`, `process.permission.has`; `execArgv`; `nodeOptions`, NODE_OPTIONS or
/// undefined; `self`, the preload's own URL; `cwd`, against which a relative `--import` resolves.
/// The run's flags grant workers alone, for node's loader thread; `has` answers false for a scope
/// it does not know, so its true answer for `worker` is what shows the scopes are real.
export function startProblems({ has, execArgv, nodeOptions, self, cwd }) {
  const problems = [];
  for (const scope of ["child", "addon", "wasi", "inspector"]) if (has(scope) !== false) problems.push(`the run may use ${scope}, which the runtime never grants`);
  if (has("worker") !== true) problems.push("the run may not start node's loader thread, which the runtime's hooks run on");
  if (nodeOptions !== undefined) problems.push("NODE_OPTIONS is set, which can grant what the run's flags withhold");
  const loading = codeLoadingOptions(execArgv);
  const own = (value) => (value.startsWith("file:") ? value : pathToFileURL(path.resolve(cwd, value)).href) === self;
  if (!(loading.length === 1 && loading[0][0] === "--import" && own(loading[0][1]))) {
    problems.push(`the run loads code before or beside the preload: ${loading.map(([o, v]) => `${o} ${v}`).join(", ") || "none"}`);
  }
  return problems;
}

/// Why the launcher may not start the run: `run()` copies the launcher's own options, NODE_OPTIONS
/// included, into every test process, ahead of the runtime's, so the launcher has none.
export function launcherProblems(execArgv, env) {
  const problems = [];
  if (execArgv.length > 0) problems.push(`the launcher was started with options, which node would pass to every test process: ${execArgv.join(" ")}`);
  if (env.NODE_OPTIONS !== undefined) problems.push("the launcher was started with NODE_OPTIONS, which node would pass to every test process");
  return problems;
}

/// The tracked files the policy may load: those a pattern of GATE_FILES gives the code owner, as
/// paths relative to the repository root.
export function admittedFiles(tracked, gateFiles, owns) {
  return [...tracked].filter((f) => gateFiles.some((p) => owns(p, f))).sort();
}

/// The real path of a `file:` URL, links and junctions resolved, or null where it names no file.
export function realPath(url) {
  try {
    return fs.realpathSync.native(fileURLToPath(url));
  } catch {
    return null;
  }
}

/// Why a URL may not be loaded, or null when it may: a builtin of BUILTINS, or a `file:` URL whose
/// real path is admitted. Every other scheme (`data:`, `http:`, `blob:`) is refused.
export function refusal(url, realPathOf, admitted) {
  if (url.startsWith("node:")) {
    const name = url.slice("node:".length);
    return BUILTINS.has(name) ? null : `the builtin node:${name}, which the policy may not load`;
  }
  if (!url.startsWith("file:")) return `${url.split(":")[0]}: URLs, which the policy may not load`;
  const real = realPathOf(url);
  if (real === null) return `${url}, which is no file`;
  return admitted.has(real) ? null : `${real}, which is no gate file the code owner holds`;
}

/// Whether `file` lies in `dir` or is it.
export function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/// The node options each test process runs with: the permission model with no grant to start a
/// process, an addon, WASI or an inspector, and workers for node's loader thread alone, which the
/// hooks run on (no module of the policy may load node:worker_threads); its warning for that grant
/// silenced by its code alone; reads of the repository and of `reads`; writes of `temp` alone; no
/// code generated from strings; and the preload first.
export function runtimeExecArgv({ root, temp, reads, preload }) {
  const all = (dir) => `${dir}${path.sep}*`;
  return [
    "--permission",
    "--allow-worker",
    "--disable-warning=PERM0006",
    `--allow-fs-read=${all(root)}`,
    ...reads.map((d) => `--allow-fs-read=${all(d)}`),
    `--allow-fs-read=${all(temp)}`,
    `--allow-fs-write=${all(temp)}`,
    "--disallow-code-generation-from-strings",
    "--import",
    preload,
  ];
}

/// The environment each test process runs in, from `env`: default-deny, the names node needs and
/// the runtime's two, the list of admitted files and the one directory it may write, and so no
/// NODE_OPTIONS, which could grant what the flags withhold.
export function runtimeEnv(env, list, temp, platform) {
  const out = { PATH: env.PATH ?? "", MENTE_POLICY_ADMITTED: list, MENTE_POLICY_TEMP: temp };
  if (platform === "win32") for (const name of ["SystemRoot", "windir"]) if (env[name]) out[name] = env[name];
  return out;
}

/// What the runner's events (`events`, as node:test's run() gives them, in order) lack to show that
/// every test of every file ran and passed, against `expected`, a Map from each file's absolute path
/// to its exact number of tests: no failure and no output on standard output anywhere; one summary
/// per expected file and none for another, its count equal to the expected one and to the passes
/// counted for it, with nothing failed, cancelled, skipped or todo; and one root summary, the last
/// event, whose counts are the sums.
export function eventProblems(events, expected) {
  const problems = [];
  const passes = new Map();
  const summaries = new Map();
  const roots = [];
  for (const e of events) {
    const data = e.data ?? {};
    if (e.type === "test:stdout") problems.push(`${data.file ?? "a test file"} wrote to standard output: ${JSON.stringify(String(data.message ?? "")).slice(0, 200)}`);
    else if (e.type === "test:fail") problems.push(`${data.name} failed in ${data.file ?? "the run"}: ${data.details?.error?.message ?? "no message"}`);
    else if (e.type === "test:pass") passes.set(data.file, (passes.get(data.file) ?? 0) + 1);
    else if (e.type === "test:summary") {
      if (data.file === undefined) roots.push(e);
      else summaries.set(data.file, [...(summaries.get(data.file) ?? []), data]);
    }
  }
  const clean = (counts) => ["failed", "cancelled", "skipped", "todo"].every((k) => counts?.[k] === 0);
  let total = 0;
  for (const [file, want] of expected) {
    total += want;
    const got = summaries.get(file) ?? [];
    if (got.length !== 1) {
      problems.push(`${file} has ${got.length} summaries, not one: it did not run to its end`);
      continue;
    }
    const { counts, success } = got[0];
    if (counts?.tests !== want) problems.push(`${file} ran ${counts?.tests} tests, not the ${want} the policy's list pins for it`);
    if ((passes.get(file) ?? 0) !== want) problems.push(`${file} passed ${passes.get(file) ?? 0} tests, not the ${want} the policy's list pins for it`);
    if (success !== true || !clean(counts)) problems.push(`${file}'s summary is not clean: ${JSON.stringify(counts)}`);
  }
  for (const file of summaries.keys()) if (!expected.has(file)) problems.push(`${file} ran, but the policy's list pins no count for it`);
  for (const file of passes.keys()) if (!expected.has(file)) problems.push(`tests of ${file ?? "no file"} passed, but the policy's list pins no count for it`);
  if (roots.length !== 1) problems.push(`the run has ${roots.length} root summaries, not one`);
  else {
    if (events.at(-1) !== roots[0]) problems.push("the root summary is not the run's last event");
    const { counts, success } = roots[0].data;
    if (counts?.tests !== total || counts?.passed !== total || success !== true || !clean(counts)) problems.push(`the run's root summary is ${JSON.stringify(counts)}, not ${total} tests all passed`);
  }
  return problems;
}
