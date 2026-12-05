// The workflow policy's runtime (policy-runtime-judge in docs/design-review.md, page A of the gate
// classes): what the policy's tests may load and do, as data and pure functions, shared by the
// launcher (policy-judge.mjs), the preload it starts them with (policy-preload.mjs) and the tests
// that plant each route the runtime refuses (policy-run.test.mjs). No side effect runs on import.

import path from "node:path";

/// The builtins a module of the policy may load, by name after `node:`: what the policy and its
/// libraries import, and nothing that starts a process or a thread, loads code another way
/// (`module`, `vm`, `v8`, `wasi`), or opens a debugger, a socket or a database. Default-deny: a
/// builtin not listed is refused, whatever node adds later.
export const BUILTINS = new Set(["assert", "assert/strict", "crypto", "fs", "os", "path", "test", "url", "util"]);

/// The members of `process` the preload removes before any module of the policy runs: the ways to
/// reach a builtin past the hooks, to load an addon or replace the process, and to end the process
/// early, which with every test file in one process would end the run green with files unread.
export const REMOVED = ["getBuiltinModule", "binding", "_linkedBinding", "dlopen", "execve", "exit", "reallyExit"];

/// The tracked files the policy may load: those a pattern of GATE_FILES gives the code owner, as
/// paths relative to the repository root.
export function admittedFiles(tracked, gateFiles, owns) {
  return [...tracked].filter((f) => gateFiles.some((p) => owns(p, f))).sort();
}

/// Why a URL may not be loaded, or null when it may: a builtin of BUILTINS, or a `file:` URL whose
/// real path is admitted. Every other scheme (`data:`, `http:`, `blob:`) is refused.
export function refusal(url, realPath, admitted) {
  if (url.startsWith("node:")) {
    const name = url.slice("node:".length);
    return BUILTINS.has(name) ? null : `the builtin node:${name}, which the policy may not load`;
  }
  if (!url.startsWith("file:")) return `${url.split(":")[0]}: URLs, which the policy may not load`;
  const real = realPath(url);
  if (real === null) return `${url}, which is no file`;
  return admitted.has(real) ? null : `${real}, which is no gate file the code owner holds`;
}

/// The arguments node runs the policy's tests with: the permission model with no grant to start a
/// process, a worker, an addon, WASI or an inspector; reads of the repository and of `reads`;
/// writes of `temp` alone; no code generated from strings; the preload first; every test file in
/// this one process, since the runner would otherwise start one per file; the readable report on
/// standard error and a TAP report on standard output, which the launcher reads (a file reporter
/// needs fsync, which the permission model refuses).
export function runtimeArgs({ root, temp, reads, preload, files }) {
  const all = (dir) => `${dir}${path.sep}*`;
  return [
    "--permission",
    `--allow-fs-read=${all(root)}`,
    ...reads.map((d) => `--allow-fs-read=${all(d)}`),
    `--allow-fs-read=${all(temp)}`,
    `--allow-fs-write=${all(temp)}`,
    "--disallow-code-generation-from-strings",
    "--import",
    preload,
    "--test",
    "--test-isolation=none",
    "--test-reporter=spec",
    "--test-reporter-destination=stderr",
    "--test-reporter=tap",
    "--test-reporter-destination=stdout",
    ...files,
  ];
}

/// The environment node runs the policy's tests in, from `env`: default-deny, the names node needs
/// and the runtime's two, the list of admitted files and the one directory it may write, and so no
/// NODE_OPTIONS, which could grant what the flags withhold.
export function runtimeEnv(env, list, temp, platform) {
  const out = { PATH: env.PATH ?? "", MENTE_POLICY_ADMITTED: list, MENTE_POLICY_TEMP: temp };
  if (platform === "win32") for (const name of ["SystemRoot", "windir"]) if (env[name]) out[name] = env[name];
  return out;
}

/// What a TAP report of the run lacks to show every test passed: its closing counts, with no
/// failure, cancellation, skip or todo, and at least `least` tests, the checks the policy's list
/// pins. A run ended by a kill or an exception leaves no counts, and fails here.
export function reportProblems(tap, least) {
  const count = (name) => {
    const m = new RegExp(`^# ${name} (\\d+)$`, "m").exec(tap);
    return m ? Number(m[1]) : null;
  };
  const problems = [];
  const tests = count("tests");
  const pass = count("pass");
  if (tests === null || pass === null) return ["the report has no closing counts: the run did not end by itself"];
  for (const name of ["fail", "cancelled", "skipped", "todo"]) {
    if (count(name) !== 0) problems.push(`the report counts ${count(name) ?? "no"} ${name}`);
  }
  if (pass !== tests) problems.push(`${pass} of ${tests} tests passed`);
  if (tests < least) problems.push(`${tests} tests ran, fewer than the ${least} checks the policy's list pins`);
  return problems;
}
