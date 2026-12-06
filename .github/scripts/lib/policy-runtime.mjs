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

/// The members of `process` the preload removes before any module runs: the ways to reach a
/// builtin past the hooks, and to load an addon or replace the process.
export const REMOVED = ["getBuiltinModule", "binding", "_linkedBinding", "dlopen", "execve"];
/// The members it removes too where a run may not end early: the policy's, where every test file
/// runs in one process and an early end would leave files unread with the run green.
export const EXITS = ["exit", "reallyExit"];

/// The tracked files the policy may load: those a pattern of GATE_FILES gives the code owner, as
/// paths relative to the repository root.
export function admittedFiles(tracked, gateFiles, owns) {
  return [...tracked].filter((f) => gateFiles.some((p) => owns(p, f))).sort();
}

/// What a run of the runtime may load, as the preload reads it from MENTE_RUNTIME (a JSON file) and
/// MENTE_RUNTIME_ENTRY (a key of its `steps`, if given): `files`, relative to the repository root,
/// the only files it loads; `builtins`, the only builtins, by name after `node:`; `spawners`, the
/// only files that may load `node:child_process`; and `exit`, whether the run may end early. The
/// policy's run is written by its launcher; each secret step's is its entry of
/// benchmark/harness/permission.json, which the policy derives from the step's imports. Any other
/// shape is refused, so that a missing field never reads as a grant.
export function runtimeConfig(json, entry) {
  const config = entry === undefined ? json : Object.hasOwn(json?.steps ?? {}, entry) ? json.steps[entry] : undefined;
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (config === null || typeof config !== "object" || !strings(config.files) || !strings(config.builtins) || !strings(config.spawners) || typeof config.exit !== "boolean") {
    throw new Error(`the runtime's configuration${entry === undefined ? "" : ` ${entry}`} is not { files, builtins, spawners, exit }`);
  }
  if (config.builtins.includes("child_process")) throw new Error("the runtime's configuration lists child_process among its builtins: only its spawners load it");
  const outside = config.spawners.filter((f) => !config.files.includes(f));
  if (outside.length > 0) throw new Error(`the runtime's configuration names spawners it does not load: ${outside.join(", ")}`);
  return config;
}

/// Why a URL may not be loaded by the module at `parent` (a real path, or null for the entry), or
/// null when it may: a builtin of `rules.builtins`; `node:child_process` from a real path of
/// `rules.spawners` alone; or a `file:` URL whose real path is of `rules.admitted`. Every other
/// scheme (`data:`, `http:`, `blob:`) is refused.
export function refusal(url, realPath, rules, parent = null) {
  if (url.startsWith("node:")) {
    const name = url.slice("node:".length);
    if (name === "child_process") return parent !== null && rules.spawners.has(parent) ? null : `node:child_process, loaded by ${parent ?? "no module"}, which is none of the run's spawners`;
    return rules.builtins.has(name) ? null : `the builtin node:${name}, which the run may not load`;
  }
  if (!url.startsWith("file:")) return `${url.split(":")[0]}: URLs, which the run may not load`;
  const real = realPath(url);
  if (real === null) return `${url}, which is no file`;
  return rules.admitted.has(real) ? null : `${real}, which is no file the run may load`;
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
/// and the runtime's two, its configuration and the one directory it may write, and so no
/// NODE_OPTIONS, which could grant what the flags withhold.
export function runtimeEnv(env, config, temp, platform) {
  const out = { PATH: env.PATH ?? "", MENTE_RUNTIME: config, MENTE_POLICY_TEMP: temp };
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
