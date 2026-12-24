// The workflow policy's run tests (policy-runtime-judge in docs/design-review.md, its PR 2): every
// check that runs a script or a program of the tree, which the policy itself
// (.github/scripts/policy/) no longer does. They test the change's own scripts in the
// change's own run, as the crates' tests do; the code owner's review and the pins of
// the policy hold this file, the fixtures it runs and the scripts they run in turn. Each check
// counts itself when it runs, and the suite fails when fewer ran than FLOOR, the checks below:
// test_the_documentation_job_runs_the_workflow_policy keeps FLOOR equal to them.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { stripTypeScriptTypes } from "node:module";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseYaml } from "./lib/yaml.mjs";
import { PATHS_FILE } from "./lib/watch.mjs";
import { GATE_FILES, owns } from "./lib/gate-files.mjs";
import { chainProblems, environmentProblems, gateEnvFile, readStat } from "./lib/gate-env.mjs";
import { ALLOWED_FILE, HOP_SETS, MSYS_GIVES, SHELL_SETS, STEP_VARIES, isStepOwn, nodeForms, parseAllowed, parseEnvFile, parseStepEnv } from "./lib/tool-env.mjs";
import { logicalLines, nodeStarts, repoPaths, requiredJobs, scriptTexts, steps } from "./policy/workflows.mjs";
import { GATE_ENV_LINE, GATE_SHELL, GATE_SHELL_SCRIPT } from "./policy/gate-shell.mjs";
import { REFLECTION_ROUTES } from "./policy/starters.mjs";
import { BUILTINS, CHILD_PROCESS_SYNC, PROCESS_KEPT, PROCESS_POSIX, PROCESS_WRITABLE, REFUSED_STATUS, RUNTIME_BUILTINS, judgedByImporter, START_REFUSED_STATUS, codeLoadingOptions, eventProblems, launcherProblems, namespaceProblems, realPath, STEP_PROC_READS, refusal, runtimeConfig, runtimeEnv, runtimeExecArgv, parseGrant, runtimeRules, startProblems, stepOptions, substitution } from "./lib/policy-runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

// G5 of the gate classes' design, as F6 of the design review of step 3b-2 changed it: the objects a
// secret step can still change. The run tests hold two mechanical classes by a rule
// (MECHANICAL), and the pinned file lists every other open object, by the first path that reaches
// it, with what is open in it, under a `#` line that gives the reason of the entries after it; one
// section for each root (`[globalThis]`, `[node:<builtin>]`).
const UNFROZEN = ".github/unfrozen.txt";
// The walk, as source a plant writes: each root breadth first with its own visited set, over own
// properties in key order (an accessor's get and set; on a root, also what its getter answers,
// which the preload froze) and then [[Prototype]]; an object is listed when it is extensible or
// has an own property that is writable or configurable, with its type, its own keys and its open ones.
const UNFROZEN_WALK = `(roots) => {
  const name = (k) => typeof k === "symbol" ? "[" + String(k) + "]" : "." + k;
  const found = {};
  for (const [root, start] of roots) {
    const seen = new Set([start]);
    const queue = [[start, root]];
    const listed = [];
    for (let i = 0; i < queue.length; i++) {
      const [o, at] = queue[i];
      const next = [];
      const open = [];
      for (const k of Reflect.ownKeys(o)) {
        const d = Reflect.getOwnPropertyDescriptor(o, k);
        if (d.configurable || d.writable) open.push(String(k));
        if ("value" in d) next.push([d.value, at + name(k)]);
        else {
          next.push([d.get, at + name(k) + "<get>"], [d.set, at + name(k) + "<set>"]);
          if (i === 0 && root !== "globalThis" && d.get !== undefined) next.push([Reflect.apply(d.get, o, []), at + name(k)]);
        }
      }
      next.push([Reflect.getPrototypeOf(o), at + "<proto>"]);
      if (Object.isExtensible(o) || open.length > 0) listed.push({ at, type: typeof o, own: Reflect.ownKeys(o).map(String), open, extensible: Object.isExtensible(o) });
      for (const [v, p] of next) {
        if ((typeof v === "object" && v !== null) || typeof v === "function") {
          if (!seen.has(v)) { seen.add(v); queue.push([v, p]); }
        }
      }
    }
    found[root] = listed;
  }
  return found;
}`;
/// The two mechanical classes of open objects (F6 of the design review of step 3b-2), held by this
/// rule and listed nowhere: a function with no member of its own beyond its length, name and
/// prototype, and an object holding only its constructor. Patching either changes no behaviour a
/// step relies on: what a function does is its code, and a prototype's constructor is read by no
/// step. Neither holds an object that stands on a prototype chain, reached through `<proto>`: a name
/// written to it is read by every object below it (L2 of the final review of 32c4dcea). Every other
/// open object must be in the pinned file.
const MECHANICAL = [
  ["a function with no member of its own", (e) => e.type === "function" && !e.at.endsWith("<proto>") && e.own.every((k) => ["length", "name", "prototype"].includes(k))],
  ["an object holding only its constructor", (e) => e.type === "object" && !e.at.endsWith("<proto>") && e.own.length === 1 && e.own[0] === "constructor"],
];
/** The line of the pinned file an open object stands as: its path, and what is open in it. */
const unfrozenLine = (e) => `${e.at} open: ${[...(e.extensible ? ["(extensible)"] : []), ...e.open].join(" ")}`;
/** The pinned file's sections, each a list of entries, and what in it is not of its form. */
function unfrozenFile(text) {
  const sections = new Map();
  const problems = [];
  let section = null;
  let reason = false;
  const all = new Set();
  for (const [i, line] of text.split("\n").entries()) {
    const at = `line ${i + 1}`;
    if (line === "") {
      reason = false;
      continue;
    }
    const head = /^\[(globalThis|node:[a-z_/]+)\]$/.exec(line);
    if (head) {
      if (sections.has(head[1])) problems.push(`${at}: the section ${head[1]} again`);
      section = head[1];
      sections.set(section, []);
      reason = false;
      continue;
    }
    if (line.startsWith("# ")) {
      reason = section !== null;
      continue;
    }
    if (section === null) {
      problems.push(`${at}: an entry before any section`);
      continue;
    }
    if (!reason) problems.push(`${at}: ${line} stands under no reason`);
    if (!/ open: \S/.test(line)) problems.push(`${at}: ${line} says nothing of what is open`);
    const key = `${section} ${line}`;
    if (all.has(key)) problems.push(`${at}: ${line} again in ${section}`);
    all.add(key);
    sections.get(section).push(line);
  }
  return { sections, problems };
}
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const WORKFLOWS = ".github/workflows";
/// The text of every workflow.
const workflowText = () =>
  fs
    .readdirSync(path.join(ROOT, WORKFLOWS))
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .map((f) => read(`${WORKFLOWS}/${f}`));

const FLOOR = 41;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the run tests' ${FLOOR} checks ran: a skip or a filter left the rest out`);
});

/// git, in the repository.
const git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
/// A path as git's sh and git's configuration take it, with forward slashes on Windows too.
const posixPath = (p) => p.replace(/\\/g, "/");
/// `env` without a variable of git's own, any of which could name another repository (GIT_DIR),
/// more configuration (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT) or another identity.
const withoutGitVariables = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
/// The identity of every commit the run tests make in their own repositories, fixed here: never the
/// identity of whoever runs them (the review of 100e1e5).
const TEST_IDENTITY = { name: "t", email: "t@example.invalid" };
/// git's environment in the run tests' repositories, and the CLIs' the tests run there, from
/// `env`: no variable of git's own from it, no system or global configuration, and TEST_IDENTITY as
/// author and committer, given as an environment rather than `git -c`. /dev/null names no
/// configuration on Linux and to Git for Windows alike, which refuses node's os.devNull.
const gitTestEnv = (env) => ({
  ...withoutGitVariables(env),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: TEST_IDENTITY.name,
  GIT_AUTHOR_EMAIL: TEST_IDENTITY.email,
  GIT_COMMITTER_NAME: TEST_IDENTITY.name,
  GIT_COMMITTER_EMAIL: TEST_IDENTITY.email,
});
const GIT_TEST_ENV = gitTestEnv(process.env);
/// git in the run tests' repository at `dir`, its output trimmed.
const testGit =
  (dir, env = GIT_TEST_ENV) =>
  (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
/// That every commit of the repository `sh` runs git in is TEST_IDENTITY's, as author and committer.
function assertTestIdentity(sh) {
  const who = `${TEST_IDENTITY.name} <${TEST_IDENTITY.email}>`;
  for (const line of sh("log", "--format=%an <%ae>|%cn <%ce>").split("\n")) assert.equal(line, `${who}|${who}`, "a commit of the run tests' repository is not the fixture's identity's");
}

/// The bash the run tests run scripts in, by its path: on Windows, Git's, beside the git on PATH,
/// since a bare `bash` there may be WSL's; elsewhere /usr/bin/bash, since a bare name is looked up on
/// the PATH a test hands the child, where a shim may stand first.
function bashPath() {
  if (process.platform !== "win32") return "/usr/bin/bash";
  const found = path.resolve(git(["--exec-path"]).trim(), "../../../usr/bin/bash.exe");
  assert.ok(fs.existsSync(found), `no bash beside git at ${found}`);
  return found;
}

check("overflow-proof.sh counts each crate's own overflow test, under a cargo that prints what it is told", () => {
  // What it reads, with a stand-in for cargo that prints, for the package it is asked for, the
  // lines given: a crate that prints the passing test twice does not vouch for one that shows
  // none, as it did while every crate's output was counted together.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "overflow-proof-"));
  try {
    for (const c of ["a", "b"]) {
      fs.mkdirSync(path.join(dir, "compiler", c, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "compiler", c, "Cargo.toml"), `[package]\nname = "mente-${c}"\n`);
      fs.writeFileSync(path.join(dir, "compiler", c, "src", "lib.rs"), "mod overflow_traps;\n");
      fs.writeFileSync(path.join(dir, "compiler", c, "src", "overflow_traps.rs"), "#[test]\nfn test_arithmetic_overflow_panics_in_this_crate() {}\n");
    }
    fs.mkdirSync(path.join(dir, "bin"));
    const OK = "test overflow_traps::test_arithmetic_overflow_panics_in_this_crate ... ok";
    const proofWith = (printed, status = 0) => {
      const arms = Object.entries(printed).map(([pkg, lines]) => `  ${pkg}) printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")} 'test result: ok.' ;;\n`);
      const stub = path.join(dir, "bin", "cargo");
      fs.writeFileSync(stub, `#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ] && [ "$1" != -p ]; do shift; done\ncase "\${2:-}" in\n${arms.join("")}esac\nexit ${status}\n`);
      fs.chmodSync(stub, 0o755);
      const env = { ...process.env, PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`, RUNNER_TEMP: dir.replace(/\\/g, "/"), GITHUB_STEP_SUMMARY: "" };
      const r = spawnSync(bashPath(), [path.join(ROOT, ".github/scripts/overflow-proof.sh").replace(/\\/g, "/")], { cwd: dir, encoding: "utf8", env, timeout: 30000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const both = proofWith({ "mente-a": [OK], "mente-b": [OK] });
    assert.equal(both.status, 0, `the proof refuses two crates that each show their test: ${both.out}`);
    assert.match(both.out, /Crates whose release build traps on an overflow: 2 of 2/);
    const vouched = proofWith({ "mente-a": [OK, OK], "mente-b": [] });
    assert.equal(vouched.status, 1, `one crate vouches for another: ${vouched.out}`);
    assert.match(vouched.out, /::error::mente-a does not show its own overflow test passing, once/);
    assert.match(vouched.out, /::error::mente-b does not show its own overflow test passing, once/);
    assert.equal(proofWith({ "mente-a": [OK], "mente-b": [] }).status, 1, "a crate without its test passes");
    assert.equal(proofWith({ "mente-a": [OK], "mente-b": [OK] }, 101).status, 1, "a crate whose tests failed passes");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("bench-base.sh writes the medians the base's run prints, and fails unless each of the base's modules has one, or when the run fails", () => {
  // Stand-ins for git, which makes the worktree with the base's modules, and for timeout, which prints
  // the run's lines in cargo's place.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-base-"));
  try {
    const tree = path.join(dir, "tree");
    const bin = path.join(dir, "bin");
    for (const d of [tree, bin]) fs.mkdirSync(d);
    const slashed = (p) => p.replace(/\\/g, "/");
    const medians = path.join(dir, "base-medians.txt");
    const base = (printed, status = 0, modules = ["01_a.mn", "02_b.mn", "02_b.expected", "README.md"]) => {
      fs.rmSync(medians, { force: true });
      fs.rmSync(path.join(dir, "base"), { recursive: true, force: true });
      const make = `echo "git $*" >&2; mkdir -p ../base/examples; cd ../base/examples${modules.map((m) => `; : > ${m}`).join("")}`;
      for (const [name, text] of [["git", make], ["timeout", `printf '%s\\n' ${printed.map((l) => `'${l}'`).join(" ")}\nexit ${status}`]]) {
        fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${text}\n`);
        fs.chmodSync(path.join(bin, name), 0o755);
      }
      const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, RUNNER_TEMP: slashed(dir), GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
      const r = spawnSync(bashPath(), [slashed(path.join(ROOT, ".github/scripts/bench-base.sh"))], { cwd: tree, encoding: "utf8", env, timeout: 30000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, wrote: fs.readFileSync(medians, "utf8") };
    };
    const lines = ["running 1 test", "01_a.mn: median 41.5 us, p99 50.1 us", "02_b.mn: median 62.0 us, p99 70.0 us", "test result: ok."];
    const good = base(lines);
    assert.equal(good.status, 0, good.out);
    assert.match(good.out, /git worktree add \.\.\/base origin\/main/);
    assert.equal(good.wrote, "01_a.mn 41.5\n02_b.mn 62.0\n");
    const [one, two] = [lines[1], lines[2]];
    const said = (measured, modules = "01_a.mn 02_b.mn") => `::error::the base branch's run did not print one median for each of its modules; modules: ${modules}; medians: ${measured}\n`;
    for (const [what, printed, words, modules] of [
      ["no median", ["running 1 test", "test result: ok."], said("")],
      ["medians in another form", ["01_a.mn: 41.5 us in the median"], said("")],
      ["a median of one module alone", [one], said("01_a.mn")],
      ["one module's line in another form", [one, "02_b.mn: 62.0 us in the median"], said("01_a.mn")],
      ["a module's median twice", [one, two, two], said("01_a.mn 02_b.mn 02_b.mn")],
      ["a median of no module of its own", [one, two, "03_c.mn: median 1.0 us, p99 2.0 us"], said("01_a.mn 02_b.mn 03_c.mn")],
      ["no module and no median", ["test result: ok."], said("", "*.mn"), []],
    ]) {
      const r = base(printed, 0, modules);
      assert.equal(r.status, 1, `a base with ${what} passes`);
      assert.ok(r.out.includes(words), `${what}: ${r.out}`);
    }
    assert.notEqual(base(lines, 101).status, 0, "a base whose run failed passes");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("no-leaked-secret.sh passes only when each name says false", () => {
  const good = { GATE_IN_KEY_LEAKED: "false", GATE_IN_HELD_OUT_LEAKED: "false" };
  const run = (vars) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GATE_IN_|BASH_ENV$|SHELLOPTS$)/i.test(k)));
    const r = spawnSync(bashPath(), [".github/scripts/no-leaked-secret.sh"], { cwd: ROOT, encoding: "utf8", env: { ...env, ...vars }, timeout: 30000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  assert.deepEqual(run(good), { status: 0, out: "" });
  for (const name of Object.keys(good)) {
    for (const value of ["true", "", "False", undefined]) {
      const vars = { ...good, [name]: value };
      if (value === undefined) delete vars[name];
      const r = run(vars);
      assert.equal(r.status, 1, `${name} of ${JSON.stringify(value)} passes`);
      assert.ok(r.out.startsWith(`::error::${name} is '${value ?? ""}', not false: `) && r.out.trim().split("\n").length === 1, r.out);
    }
  }
});

check("lint-sh.sh gives the pinned shellcheck every tracked .sh file and the two hooks, and fails with it, when there is no .sh file, or when a first line names another shell", () => {
  // A stand-in for shellcheck prints its arguments, and any options the environment gives it, and
  // fails on a file that is not there or holds BAD.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-sh-"));
  try {
    const temp = path.join(dir, "temp");
    const tree = path.join(dir, "tree");
    fs.mkdirSync(path.join(temp, "lint"), { recursive: true });
    fs.mkdirSync(path.join(tree, "a b"), { recursive: true });
    const stub = path.join(temp, "lint", "shellcheck");
    fs.writeFileSync(stub, '#!/usr/bin/env bash\nif [ -n "${SHELLCHECK_OPTS+x}" ]; then echo "options: $SHELLCHECK_OPTS"; fi\nprintf "arg:%s\\n" "$@"\nwhile [ "$1" != -- ]; do shift; done\nshift\ncat -- "$@" > /dev/null || exit 2\nif grep -q BAD -- "$@"; then exit 1; fi\n');
    fs.chmodSync(stub, 0o755);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), RUNNER_TEMP: temp.replace(/\\/g, "/"), SHELLCHECK_OPTS: "--exclude=SC1000" };
    const inTree = (args) => execFileSync("git", args, { cwd: tree, env, encoding: "utf8" });
    const lint = () => {
      const r = spawnSync(bashPath(), [path.join(ROOT, ".github/scripts/lint-sh.sh").replace(/\\/g, "/")], { cwd: tree, encoding: "utf8", env, timeout: 30000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}`.trim().split("\n") };
    };
    inTree(["init", "-q"]);
    const hooks = ["tools/gate-entries/hooks/pre-push", "tools/git-hooks/pre-push"];
    for (const hook of hooks) {
      fs.mkdirSync(path.join(tree, path.dirname(hook)), { recursive: true });
      fs.writeFileSync(path.join(tree, hook), "#!/bin/sh\n");
    }
    inTree(["add", ...hooks]);
    fs.writeFileSync(path.join(tree, "untracked.sh"), "BAD\n");
    fs.writeFileSync(path.join(tree, "other.txt"), "BAD\n");
    inTree(["add", "other.txt"]);
    assert.deepEqual(lint(), { status: 1, out: ["Shell files: 0", "::error::no tracked shell file was read"] });
    fs.writeFileSync(path.join(tree, "a b", "c.sh"), "true\n");
    fs.writeFileSync(path.join(tree, "d.sh"), "true\n");
    inTree(["add", "a b/c.sh", "d.sh"]);
    const asBash = ["Shell files: 2", "arg:--norc", "arg:--shell=bash", "arg:-x", "arg:--", "arg:a b/c.sh", "arg:d.sh"];
    const read2 = [...asBash, "arg:--norc", "arg:--shell=sh", "arg:-x", "arg:--", ...hooks.map((h) => `arg:${h}`)];
    assert.deepEqual(lint(), { status: 0, out: read2 });
    fs.writeFileSync(path.join(tree, "d.sh"), "BAD\n");
    assert.deepEqual(lint(), { status: 1, out: asBash }, "a finding in one file passes");
    fs.writeFileSync(path.join(tree, "d.sh"), "true\n");
    for (const hook of hooks) {
      fs.writeFileSync(path.join(tree, hook), "BAD\n");
      assert.deepEqual(lint(), { status: 1, out: read2 }, `a finding in ${hook} passes`);
      fs.writeFileSync(path.join(tree, hook), "#!/bin/sh\n");
    }
    // A first line that names bash, or no shell, is read; any other that names one is refused,
    // before shellcheck runs.
    const first = (text) => {
      fs.writeFileSync(path.join(tree, "d.sh"), text);
      const r = lint();
      return r.status === 0 ? r.out.length : r.out.slice(1).join("\n").replace(/^::error::d\.sh: its first line names a shell .*$/, "refused");
    };
    for (const text of ["#!/usr/bin/env bash\ntrue\n", "#!/usr/bin/bash\n", "#!/bin/bash", "# shellcheck shell=bash\n", "# Sourced.\n#!/bin/sh\n", "", "\n", "true"]) assert.equal(first(text), read2.length, JSON.stringify(text));
    for (const text of ["#!/bin/sh\ntrue\n", "#!/bin/sh", "#!/usr/bin/env sh\n", "#! /bin/sh\n", "#!/usr/bin/env -S dash\n", "#!/bin/bash -p\n", "#!/bin/bash\r\n"]) assert.equal(first(text), "refused", JSON.stringify(text));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("limits.sh refuses an alias, a runner or a compiler from outside the repository", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "limits-"));
  try {
    const home = path.join(dir, "home");
    const other = path.join(dir, "other");
    fs.mkdirSync(home);
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "config.toml"), '[ alias ]\nnextest = "test --no-run --"\n');
    // Sourced on a runner the script knows no limits for, it stops either at a refusal or at the
    // case of the runner, after every refusal passed.
    const run = (vars, cargoHome = home) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CARGO_|__CARGO_|NEXTEST_|RUSTC|RUSTDOC|RUSTFLAGS|RUSTUP_|RUST_|BASH_ENV|BASH_FUNC_|LD_|DYLD_|GLIBC_TUNABLES$|GCONV_PATH$|SHELLOPTS$|BASHOPTS$|PS4$|ENV$)/i.test(k)));
      const r = spawnSync(bashPath(), ["-eo", "pipefail", ".github/scripts/fixtures/source-limits.sh"], { cwd: ROOT, encoding: "utf8", env: { ...env, ...vars, CARGO_HOME: cargoHome.replace(/\\/g, "/"), RUNNER_OS: "Elsewhere" }, timeout: 30000 });
      return `${r.stdout}${r.stderr}`;
    };
    assert.match(run({}), /defines no limits for Elsewhere/, "limits.sh refuses a clean environment");
    assert.match(run({ NEXTEST_PROFILE: "mutants" }), /defines no limits for Elsewhere/, "the mutation runs' profile is refused");
    assert.match(run({ RUSTFLAGS: "-D warnings" }), /defines no limits for Elsewhere/, "the Rust jobs' flags are refused");
    // The variables that say where a tool lives or how it prints, and the commit of cargo-mutants
    // the mutation runs build, pass with any value.
    assert.match(run({ RUSTUP_HOME: "/x", CARGO_TERM_COLOR: "always", CARGO_MUTANTS_REV: "b00aff0" }), /defines no limits for Elsewhere/, "a variable the jobs set is refused");
    // Under the mutation runs' profile, and only there, every build caps the lints at warnings; a
    // cap already in the environment is refused, which could undo the Rust jobs' `-D warnings`.
    const flags = (vars) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CARGO_|__CARGO_|NEXTEST_|RUSTC|RUSTDOC|RUSTFLAGS|RUSTUP_|RUST_|BASH_ENV|BASH_FUNC_|LD_|DYLD_|GLIBC_TUNABLES$|GCONV_PATH$|SHELLOPTS$|BASHOPTS$|PS4$|ENV$)/i.test(k)));
      const r = spawnSync(bashPath(), ["-eo", "pipefail", ".github/scripts/fixtures/limits-flags.sh"], { cwd: ROOT, encoding: "utf8", env: { ...env, ...vars, CARGO_HOME: home.replace(/\\/g, "/"), RUNNER_OS: "Elsewhere" }, timeout: 30000 });
      return /flags=\[([^\]]*)\]/.exec(r.stdout)?.[1];
    };
    assert.equal(flags({ NEXTEST_PROFILE: "mutants" }), "--cap-lints=warn", "limits.sh does not cap the lints of a mutation run");
    assert.equal(flags({}), "unset", "limits.sh caps the lints outside a mutation run");
    assert.equal(flags({ RUSTFLAGS: "-D warnings" }), "unset", "limits.sh caps the lints of the Rust jobs");
    assert.match(run({ NEXTEST_PROFILE: "mutants", CARGO_ENCODED_RUSTFLAGS: "--cap-lints=warn" }), /would change what the tests run/, "a cap of the lints in the environment passes");
    for (const vars of [
      { RUSTFLAGS: "-C overflow-checks=off" },
      { rustflags: "--cap-lints allow" },
      { CARGO_ENCODED_RUSTFLAGS: "x" },
      { CARGO_BUILD_RUSTFLAGS: "x" },
      { CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: "x" },
      { RUSTDOCFLAGS: "x" },
      { RUSTUP_TOOLCHAIN: "nightly" },
      { BASH_ENV: "/tmp/x" },
      { CARGO_PROFILE_DEV_OVERFLOW_CHECKS: "false" },
      { CARGO_PROFILE_TEST_DEBUG_ASSERTIONS: "false" },
      { CARGO_ALIAS_NEXTEST: "test --no-run --" },
      { CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER: "true" },
      { cargo_target_x86_64_pc_windows_msvc_runner: "true" },
      { CARGO_BUILD_RUSTC_WRAPPER: "x" },
      { RUSTC_WRAPPER: "x" },
      { RUSTC: "x" },
      { NEXTEST_RETRIES: "3" },
      { NEXTEST_PROFILE: "default" },
      // A value is read whole, whatever lines it spans (the T3 bug hunt of 19bfe68b: the first
      // line of each passed as the allowed value, and the second named no variable).
      { RUSTFLAGS: "-D warnings\n-C overflow-checks=off" },
      { RUSTFLAGS: "-D warnings\n" },
      { NEXTEST_PROFILE: "mutants\nRUSTFLAGS=-C overflow-checks=off" },
      // Every variable of a family is refused but the few named, not a list of known ones.
      { CARGO_INCREMENTAL: "0" },
      { CARGO_TARGET_DIR: "/tmp/t" },
      { CARGO_UNSTABLE_BUILD_STD: "true" },
      { RUSTC_BOOTSTRAP: "1" },
      { RUSTDOC_X: "x" },
      { RUSTUP_DIST_SERVER: "http://x" },
      { NEXTEST_HIDE_PROGRESS_BAR: "1" },
      // Empty, so that the loader of the test's own bash, which reads it too, loads nothing.
      { LD_PRELOAD: "" },
      { LD_LIBRARY_PATH: "/tmp" },
      { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" },
      { "BASH_FUNC_cargo%%": "() { :; }" },
      // Rust's test harness and standard library, cargo's internal names, bash's options and
      // prompt, and the C library's (the first review of pull request 274, its finding 5).
      { RUST_MIN_STACK: "1" },
      { RUST_TEST_THREADS: "1" },
      { __CARGO_FIX_PLZ: "1" },
      { SHELLOPTS: "braceexpand:hashall:interactive-comments" },
      { BASHOPTS: "checkwinsize" },
      { PS4: "+ " },
      { ENV: "/nonexistent" },
      { GCONV_PATH: "/nonexistent" },
      { GLIBC_TUNABLES: "" },
    ]) {
      assert.match(run(vars), /::error::a variable above would change what the tests run/, `limits.sh lets through ${JSON.stringify(vars)}`);
    }
    assert.match(run({}, other), /::error::a cargo configuration file outside the repository/, "limits.sh lets through a cargo configuration file in CARGO_HOME");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("tools.sh finds a tool replaced or added, a toolchain or a setting that would choose one, and a step that sets the next one's path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tools-"));
  try {
    const at = (...p) => path.join(dir, ...p);
    for (const d of [["home", "bin"], ["rustup", "toolchains", "t", "bin"], ["rustup", "toolchains", "t", "share", "doc"], ["temp"], ["elsewhere", "bin"], ["ws", ".github"], ["ws", ".config"], ["ws", "target", "debug"]]) fs.mkdirSync(at(...d), { recursive: true });
    fs.writeFileSync(at("home", "bin", "cargo-nextest"), "nextest");
    fs.writeFileSync(at("rustup", "toolchains", "t", "bin", "cargo"), "cargo");
    fs.writeFileSync(at("elsewhere", "bin", "cargo"), "#!/bin/sh\nexit 0\n");
    fs.writeFileSync(at("ws", ".github", "a.yml"), "a\n");
    fs.writeFileSync(at("ws", ".config", "b.toml"), "b\n");
    fs.writeFileSync(at("ws", "rust-toolchain.toml"), "[toolchain]\nchannel = \"t\"\n");
    fs.writeFileSync(at("path"), "");
    const slash = (p) => p.replace(/\\/g, "/");
    const run = (mode) => {
      const env = { ...process.env, CARGO_HOME: slash(at("home")), RUSTUP_HOME: slash(at("rustup")), RUNNER_TEMP: slash(at("temp")), GITHUB_PATH: slash(at("path")), GITHUB_ENV: "" };
      const r = spawnSync(bashPath(), [path.join(ROOT, ".github/scripts/tools.sh"), mode], { cwd: at("ws"), encoding: "utf8", env, timeout: 30000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const changed = /a tool, a setting or a script changed since it was recorded/;
    assert.equal(run("verify").status, 1, "tools.sh verifies without a record");
    assert.equal(run("record").status, 0, "tools.sh does not record");
    assert.equal(run("verify").status, 0, `tools.sh refuses unchanged tools: ${run("verify").out}`);
    // Each change planted, then taken back, the check passing again after each: a stub in place of
    // nextest, a tool added to a toolchain, a toolchain linked in, rustup's settings written, a
    // rust-toolchain file in a directory of the workspace and one above it.
    const plants = [
      ["a stub in place of nextest", () => fs.writeFileSync(at("home", "bin", "cargo-nextest"), "#!/bin/sh\nexit 1\n"), () => fs.writeFileSync(at("home", "bin", "cargo-nextest"), "nextest")],
      ["a tool added to a toolchain", () => fs.writeFileSync(at("rustup", "toolchains", "t", "bin", "rustc"), "rustc"), () => fs.rmSync(at("rustup", "toolchains", "t", "bin", "rustc"))],
      ["a toolchain linked in", () => fs.symlinkSync(at("elsewhere"), at("rustup", "toolchains", "evil"), "junction"), () => fs.rmSync(at("rustup", "toolchains", "evil"))],
      ["rustup's settings written, with an override", () => fs.writeFileSync(at("rustup", "settings.toml"), '[overrides]\n"/w" = "evil"\n'), () => fs.rmSync(at("rustup", "settings.toml"))],
      ["a rust-toolchain.toml in a directory of the workspace", () => fs.writeFileSync(at("ws", "target", "debug", "rust-toolchain.toml"), '[toolchain]\nchannel = "evil"\n'), () => fs.rmSync(at("ws", "target", "debug", "rust-toolchain.toml"))],
      // The first review of PR 254, its finding 7: by its name in another case, as rustup finds it on Windows.
      ["a Rust-Toolchain.TOML in a directory of the workspace", () => fs.writeFileSync(at("ws", "target", "Rust-Toolchain.TOML"), '[toolchain]\nchannel = "evil"\n'), () => fs.rmSync(at("ws", "target", "Rust-Toolchain.TOML"))],
      ["a rust-toolchain file above the workspace", () => fs.writeFileSync(at("rust-toolchain"), "evil\n"), () => fs.rmSync(at("rust-toolchain"))],
    ];
    for (const [what, plant, unplant] of plants) {
      plant();
      assert.match(run("verify").out, changed, `tools.sh lets ${what} through`);
      unplant();
      assert.equal(run("verify").status, 0, `tools.sh does not pass again once ${what} is taken back`);
    }
    // What it leaves: a toolchain's documentation, which neither rustup nor cargo reads.
    fs.writeFileSync(at("rustup", "toolchains", "t", "share", "doc", "index.html"), "x");
    assert.equal(run("verify").status, 0, "tools.sh reads a toolchain's share directory");
    fs.writeFileSync(at("path"), "/tmp/stubs\n");
    assert.match(run("verify").out, /set the path or the environment of the steps after it/, "tools.sh lets a step set the path of the next one");
    fs.writeFileSync(at("path"), "");
    assert.equal(run("verify").status, 0, "tools.sh does not return to passing once the tools are as recorded");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("test-sandbox-env.sh stops a step with no sandbox, and test-sandbox.sh names, counts and bounds what ran in it", () => {
  const sourced = (os_) => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_RUNNER$/i.test(k))), RUNNER_OS: os_ };
    const r = spawnSync(bashPath(), ["-eo", "pipefail", ".github/scripts/fixtures/sandbox-env.sh"], { cwd: ROOT, encoding: "utf8", env, timeout: 30000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const stopped = sourced("Linux");
  assert.equal(stopped.status, 1, `a step went on with no sandbox set up: ${stopped.out}`);
  assert.match(stopped.out, /::error::the sandbox is not set up/);
  assert.doesNotMatch(stopped.out, /the step went on/);
  assert.deepEqual(sourced("Windows"), { status: 0, out: "the step went on, its runner none\n" }, "test-sandbox-env.sh changes a step on Windows, which has no sandbox");
  // What the script does on any machine: it names no runner where no sandbox is set up, it fails a
  // step whose tools ran nothing in the sandbox, and it refuses a command it could not hand over
  // whole. The sandbox itself is proven where it runs, by the canary.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-sandbox-"));
  try {
    const run = (args, os_, temp = dir) => {
      const env = { ...process.env, RUNNER_OS: os_, RUNNER_TEMP: temp.replace(/\\/g, "/") };
      const r = spawnSync(bashPath(), [".github/scripts/test-sandbox.sh", ...args], { cwd: ROOT, encoding: "utf8", env, timeout: 30000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const unset = run(["env"], "Linux");
    assert.equal(unset.status, 1, `test-sandbox.sh env names a runner with no sandbox set up: ${unset.out}`);
    assert.match(unset.out, /::error::the sandbox is not set up/);
    assert.doesNotMatch(unset.out, /RUNNER=/, "test-sandbox.sh env names a runner with no sandbox set up");
    assert.deepEqual(run(["env"], "Windows"), { status: 0, out: "" }, "test-sandbox.sh env names a runner on Windows, which has no sandbox");
    assert.match(run(["ran"], "Linux").out, /::error::no record of the commands that ran in the sandbox/);
    const log = path.join(dir, "test-sandbox-runs.log");
    // What the sandbox has cost a job: begun 100 s ago, 20 ms a process alone and 2 ms each at once,
    // and 3 s added so far. Each `ran` adds to it, so each case writes it afresh.
    const cost = path.join(dir, "test-sandbox-cost");
    const costs = (added, start = (Date.now() - 100_000) * 1000) => fs.writeFileSync(cost, `start ${start}\nserial 20000\nparallel 2000\nadded ${added}\n`);
    fs.writeFileSync(log, "");
    costs(3_000_000);
    assert.equal(run(["ran"], "Linux").status, 1, "a step whose tools ran nothing in the sandbox passes");
    costs(3_000_000);
    assert.equal(run(["ran", "0"], "Linux").status, 0);
    fs.writeFileSync(log, "target/debug/deps/a\ntarget/debug/deps/b\n");
    const began = (Date.now() - 100_000) * 1000;
    costs(3_000_000, began);
    const two = run(["ran"], "Linux");
    assert.equal(two.status, 0, `two commands in the sandbox are refused: ${two.out}`);
    // Two commands added 2 ms each and one 20 ms alone, and the rest of the record kept as it was
    // (the review of 41a54b6: a start left out of it made the job's time the epoch's, and the share
    // nothing).
    assert.equal(fs.readFileSync(cost, "utf8"), `start ${began}\nserial 20000\nparallel 2000\nadded 3024000\n`, "ran does not add each command's cost to the job's, or loses the rest of the record");
    assert.match(two.out, /The sandbox has added an estimated 3\.0 s to the 10\d\.\d s since setup: 3\.\d% /);
    costs(3_000_000);
    assert.equal(run(["ran", "2"], "Linux").status, 0);
    costs(3_000_000);
    assert.equal(run(["ran", "3"], "Linux").status, 1, "fewer commands in the sandbox than mutants caught passes");
    costs(3_000_000);
    assert.equal(run(["ran", "many"], "Linux").status, 1, "a count that is no number passes");
    // `ran` reports the share so far, whatever it is, and its minutes; `bound`, at the job's end,
    // fails only past both a tenth of the job's time without the sandbox and two minutes (Norman,
    // 2026-11-21: a short job whose share the runner's speed moves by points fails only once the
    // sandbox has cost it minutes), and on a record that is missing or not whole.
    costs(9_500_000);
    const so = run(["ran"], "Linux");
    assert.equal(so.status, 0, `ran holds the job's share before its end: ${so.out}`);
    assert.match(so.out, /The sandbox has added an estimated 9\.5 s to the 10\d\.\d s since setup: 10\.\d% of the time without it, and 0\.1 minutes, against a bound for the whole job of more than 10% and more than 2 minutes together\./);
    // A job whose sandbox added `share` of its time without it, and `seconds`: the time since setup
    // is set so (added / (since - added)); the script's own start, a few milliseconds, lowers the
    // share by thousandths of a point.
    const job = (share, seconds) => {
      const added = Math.round(seconds * 1_000_000);
      costs(added, Date.now() * 1000 - Math.round(added + added / share));
      return run(["bound"], "Linux");
    };
    const short = job(0.11, 60);
    assert.equal(short.status, 0, `a sandbox that added 11% and 1 minute to the job fails: ${short.out}`);
    assert.match(short.out, /: 1[01]\.\d% of the time without it, and 1\.0 minutes, /, "the bound's line does not state the share and the minutes");
    const over = job(0.11, 180);
    assert.equal(over.status, 1, `a sandbox that added 11% and 3 minutes to the job passes: ${over.out}`);
    assert.match(over.out, /::error::the sandbox has added more than a tenth and more than two minutes to this job's time/);
    assert.equal(job(0.09, 300).status, 0, "a sandbox that added 9% and 5 minutes to the job fails");
    // Two minutes is no more than two minutes; a tenth of a second more is.
    assert.equal(job(0.11, 120).status, 0, "a sandbox that added 11% and exactly 2 minutes to the job fails");
    assert.equal(job(0.11, 120.1).status, 1, "a sandbox that added 11% and 2 minutes 0.1 s to the job passes");
    // Close to the tenth, past two minutes: 10.05% fails, which a share rounded down to per mille
    // would let through (the review of 41a54b6), and 9.95% passes.
    assert.equal(job(0.1005, 180).status, 1, "a sandbox that added 10.05% and 3 minutes to the job passes");
    assert.equal(job(0.0995, 180).status, 0, "a sandbox that added 9.95% and 3 minutes to the job fails");
    // An estimate no less than the whole time since setup is no estimate.
    costs(20_000_000, (Date.now() - 10_000) * 1000);
    assert.match(run(["bound"], "Linux").out, /::error::the sandbox's estimated cost, 20\.0 s, is no less than the job's time since setup/);
    assert.equal(run(["bound"], "Windows", path.join(dir, "none")).status, 0, "Windows, which has no sandbox, fails the bound");
    for (const sub of ["ran", "bound"]) {
      fs.writeFileSync(cost, "start 1\nserial 20000\nadded 0\n");
      assert.match(run([sub], "Linux").out, /::error::the record of what the sandbox costs this job is not whole/, sub);
      fs.rmSync(cost);
      assert.match(run([sub], "Linux").out, /::error::no record of what the sandbox costs this job/, sub);
    }
    assert.equal(run(["ran"], "Windows", path.join(dir, "none")).status, 0, "Windows, which has no sandbox, fails the check that a command ran in it");
    // The shell route's wrapper refuses what it could not hand over whole, as the program's does
    // (the canary runs both on a runner).
    assert.equal(run(["reference", "A=b"], "Linux").status, 2, "a command that env would read as a variable is handed over");
    assert.equal(run(["reference"], "Linux").status, 2);
    assert.equal(run(["run"], "Linux").status, 2, "the script still takes a command to run, which the program now does");
    assert.equal(run(["nothing"], "Linux").status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the build-time check's CLI exits 1 with a line for a problem or an error, and 0 for none", () => {
  // The CLI's exit, which the jobs read (L-5 of the second review of 4e896ca): a line and 1 for a
  // problem or an error, 0 for none. It runs in a directory under target/, which the repository
  // ignores and above which no cargo configuration lies, with a cargo home of its own.
  fs.mkdirSync(path.join(ROOT, "target"), { recursive: true });
  const cli = fs.mkdtempSync(path.join(ROOT, "target", "build-time-cli-"));
  try {
    fs.mkdirSync(path.join(cli, "home"));
    fs.mkdirSync(path.join(cli, ".config"));
    fs.writeFileSync(path.join(cli, ".config", "approved-crates.txt"), "top: top\n");
    fs.writeFileSync(path.join(cli, "Cargo.toml"), '[workspace]\nmembers = ["compiler/a"]\n');
    const toolchainText = '[toolchain]\nchannel = "1.97.1"\ncomponents = ["clippy", "rustfmt"]\nprofile = "minimal"\n';
    const lockText = `# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "leaf"\nversion = "2.0.0"\nsource = "git+https://example.invalid/leaf#abc"\n`;
    fs.writeFileSync(path.join(cli, "Cargo.lock"), lockText);
    const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, ".github/scripts/build-time-code.mjs"), ...args], { cwd: cli, encoding: "utf8", env: { ...process.env, CARGO_HOME: path.join(cli, "home") } });
    // A checkout below a cargo configuration of the machine's, which cargo would read too, fails
    // the check by design; there the clean case shows that failure instead.
    const above = [];
    for (let d = path.dirname(cli); ; d = path.dirname(d)) {
      for (const name of ["config", "config.toml"]) if (fs.existsSync(path.join(d, ".cargo", name))) above.push(path.join(d, ".cargo", name));
      if (path.dirname(d) === d) break;
    }
    const missingToolchain = run("--before-toolchain");
    assert.equal(missingToolchain.status, 1, "the CLI does not fail when rust-toolchain.toml is missing");
    assert.match(missingToolchain.stderr, /^error: /m);
    fs.writeFileSync(path.join(cli, "rust-toolchain.toml"), toolchainText);
    const clean = run("--before-toolchain");
    if (above.length === 0) {
      assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`);
      assert.match(clean.stdout, /names a release alone/);
    } else {
      assert.equal(clean.status, 1, `the CLI passes below ${above[0]}`);
      assert.ok(clean.stdout.includes(`::error::${above[0]}: a cargo configuration file`), clean.stdout);
    }
    fs.writeFileSync(path.join(cli, "rust-toolchain.toml"), toolchainText.replace('"1.97.1"', '"stable"'));
    const channel = run("--before-toolchain");
    assert.equal(channel.status, 1, "the CLI does not fail on a channel that is no release");
    assert.match(channel.stdout, /^::error::rust-toolchain\.toml:2: /m);
    fs.writeFileSync(path.join(cli, "rust-toolchain.toml"), toolchainText);
    fs.mkdirSync(path.join(cli, ".cargo"));
    fs.writeFileSync(path.join(cli, ".cargo", "config.toml"), "x\n");
    assert.equal(run("--before-toolchain").status, 1, "the CLI does not fail on a cargo configuration file");
    fs.rmSync(path.join(cli, ".cargo"), { recursive: true });
    // Without the flag, past the toolchain's check: a lock that names another source fails before
    // cargo is asked anything.
    const lockRun = run();
    assert.equal(lockRun.status, 1, "the CLI does not fail on a lock that names another source");
    if (above.length === 0) assert.match(lockRun.stdout, /^::error::.*leaf comes from git\+https/m);
  } finally {
    fs.rmSync(cli, { recursive: true, force: true });
  }
});

check("the memory guard goes on when the process it would stop is already gone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-guard-"));
  try {
    const meminfo = path.join(dir, "meminfo");
    fs.writeFileSync(meminfo, "MemTotal: 16384000 kB\nMemAvailable: 1024 kB\n");
    // Sourced in a subshell of a shell under errexit and pipefail, as the guard ran when it lost
    // itself, with `ps` naming a process that is gone, so that every `kill` fails, and `sleep`
    // counting the rounds instead of waiting: it lets five through and ends the loop at the sixth.
    // No clock decides: the guard either goes on through all five, and the subshell says so after
    // it, or stops at the first failed `kill`.
    const ROUNDS = 5;
    // `sudo` stands in too, and says what it was asked: the guard stops through it a process of
    // the sandbox's user, which the runner's user cannot stop, and no other
    // (.github/scripts/fixtures/memory-guard-rounds.sh).
    const guard = (owner) => [".github/scripts/fixtures/memory-guard-rounds.sh", owner, meminfo.replace(/\\/g, "/"), String(ROUNDS)];
    const r = spawnSync(bashPath(), ["-eo", "pipefail", ...guard("1001")], { cwd: ROOT, encoding: "utf8", timeout: 30000 });
    const rounds = (String(r.stdout).match(/^memory guard: 1 MB available, stopping /gm) ?? []).length;
    assert.equal(rounds, ROUNDS, `the guard stopped after ${rounds} of ${ROUNDS} rounds: ${r.error ?? ""}${r.stdout}${r.stderr}`);
    assert.match(String(r.stdout), new RegExp(`^the guard went on through ${ROUNDS} rounds$`, "m"), `the guard did not go on after its rounds: ${r.stdout}${r.stderr}`);
    assert.equal(r.status, 0, `the guard's shell failed: ${r.error ?? ""}${r.stderr}`);
    assert.doesNotMatch(String(r.stdout), /^sudo /m, "the guard stops through sudo a process that is not the sandbox's");
    const uid = spawnSync(bashPath(), [".github/scripts/test-sandbox.sh", "uid"], { cwd: ROOT, encoding: "utf8", timeout: 30000 }).stdout.trim();
    assert.match(uid, /^\d+$/, "test-sandbox.sh names no user for the tests");
    const s = spawnSync(bashPath(), ["-eo", "pipefail", ...guard(uid)], { cwd: ROOT, encoding: "utf8", timeout: 30000 });
    assert.equal((String(s.stdout).match(/^sudo -n kill -9 999999$/gm) ?? []).length, ROUNDS, `the guard does not stop a process of the sandbox's user through sudo: ${s.error ?? ""}${s.stdout}${s.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the secret steps' shell drops what an earlier step could leave them, and the runner's own shell does not", () => {
  // The two secret steps as the benchmark's workflow holds them, which the policy holds to its
  // HELD_OUT_STEP and BROKER_STEP, and the shell they share.
  const benchSteps = parseYaml(read(".github/workflows/benchmark.yml")).jobs.bench.steps;
  const HELD_OUT_STEP = benchSteps.find((s) => s.name === "Check out the held-out set");
  const BROKER_STEP = benchSteps.find((s) => s.name === "The broker, the one process that holds the API key");
  assert.ok(HELD_OUT_STEP && BROKER_STEP, "benchmark.yml has no held-out step or no broker step");
  const SECRET_SHELL = HELD_OUT_STEP.shell;
  assert.equal(BROKER_STEP.shell, SECRET_SHELL, "the secret steps run in two shells");
  // SECRET_SHELL, run for real on both secret steps, with what an earlier step could have left
  // through $GITHUB_ENV: BASH_ENV and ENV naming a file that prints the secret, SHELLOPTS set to
  // trace, exported functions in place of printf and ulimit that print it, and env, mktemp, mkdir
  // and bash first on PATH as shims. Each step runs none of them, traces nothing and prints no
  // secret, and reaches its script, which stops before it fetches or starts anything: the held-out
  // step at the commit, the broker's at its directory, there already. The same step in the runner's
  // own shell, no bash of it privileged, prints the secret, so that the run would see each attack
  // (the re-check of c55cf8f; the final pass on 89c7691, whose exported printf printed the token and
  // the key). On Windows, env and bash are Git's, beside the git the policy runs, which read /usr/bin
  // as Git's own: the steps' text runs unchanged.
  {
    const usrBin = (name) => (process.platform === "win32" ? path.resolve(git(["--exec-path"]).trim(), `../../../usr/bin/${name}.exe`) : `/usr/bin/${name}`);
    const posix = (p) => p.replace(/\\/g, "/");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secret-shell-"));
    try {
      const secret = "secret-0123456789abcdef";
      const shims = path.join(dir, "shims");
      const log = path.join(dir, "shims.log");
      fs.mkdirSync(shims);
      for (const name of ["env", "mktemp", "mkdir", "bash"]) fs.writeFileSync(path.join(shims, name), `#!/bin/sh\necho "${name} from PATH" >> "${posix(log)}"\nexit 1\n`, { mode: 0o755 });
      const startup = path.join(dir, "startup.sh");
      fs.writeFileSync(startup, 'echo "a startup file ran with ${HELD_OUT_TOKEN:-}${ANTHROPIC_API_KEY:-}"\n');
      fs.symlinkSync(path.join(ROOT, "benchmark"), path.join(dir, "benchmark"), "junction");
      fs.mkdirSync(path.join(dir, "temp", "broker"), { recursive: true });
      const attacks = [
        ["a startup file", { BASH_ENV: posix(startup), ENV: posix(startup) }],
        // Each writes to the log, past the pipe printf's output goes into.
        ["exported functions", { "BASH_FUNC_printf%%": '() { echo "an exported function ran with $*" >&2; }', "BASH_FUNC_ulimit%%": '() { echo "an exported function ran with ${ANTHROPIC_API_KEY:-}" >&2; }' }],
        ["a trace", { SHELLOPTS: "xtrace" }],
      ];
      for (const [what, s, secrets, reached] of [
        ["the held-out step", HELD_OUT_STEP, { HELD_OUT_TOKEN: secret, HELD_OUT_COMMIT: "abc" }, /no full commit id/],
        ["the broker's step", BROKER_STEP, { ANTHROPIC_API_KEY: secret, BUDGET: "1", RUNNER_TEMP: posix(path.join(dir, "temp")), GITHUB_WORKSPACE: posix(ROOT), RUNNER_TOOL_CACHE: posix(path.join(dir, "tools")) }, /File exists/],
      ]) {
        const step = path.join(dir, "step.sh");
        for (const [attack, vars] of attacks) {
          fs.writeFileSync(step, s.run);
          fs.rmSync(log, { force: true });
          const env = { PATH: `${shims}${path.delimiter}${process.env.PATH ?? ""}`, HOME: posix(dir), ...vars, ...secrets };
          const [command, ...args] = s.shell.replace("{0}", posix(step)).split(" ");
          // Bash by its path, privileged: no `env -u` before it drops anything (C-5 of the gate
          // classes' design), so each attack below reaches bash itself.
          assert.equal(command, "/usr/bin/bash");
          const r = spawnSync(usrBin("bash"), args, { cwd: dir, env, encoding: "utf8", timeout: 30000 });
          const printed = `${r.stdout}${r.stderr}`;
          assert.ok(!fs.existsSync(log), `${what}, with ${attack}, ran a program of its PATH: ${fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""}`);
          assert.ok(!printed.includes(secret) && !printed.includes("ran with") && !/^\+/m.test(printed), `${what}, with ${attack}, ran it, traced, or printed its secret: ${printed}`);
          assert.equal(r.status, 1, printed);
          assert.match(printed, reached, `${what}, with ${attack}, did not reach its script: ${printed}`);
          // In the runner's own shell, no bash of it privileged, the same step prints the secret.
          fs.writeFileSync(step, s.run.replaceAll(" -p ", " "));
          const plain = spawnSync(usrBin("bash"), ["--noprofile", "--norc", "-eo", "pipefail", posix(step)], { cwd: dir, env, encoding: "utf8", timeout: 30000 });
          assert.ok(`${plain.stdout}${plain.stderr}`.includes(secret), `the simulation shows nothing of ${what} with ${attack}: the runner's shell printed no secret: ${plain.stdout}${plain.stderr}`);
        }
      }
      assert.ok(!fs.existsSync(path.join(dir, "held-out-set")), "the held-out step made held-out-set for a commit it refused");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

check("node refuses to generate code from strings under the flag the secret jobs run it with", () => {
  for (const code of ["Function('return 1')()", "(() => 0)['constr' + 'uctor']('return 1')()", "eval('1')", "(async () => {}).constructor('return 1')()"]) {
    const r = spawnSync(process.execPath, ["--disallow-code-generation-from-strings", "-e", code], { encoding: "utf8" });
    assert.notEqual(r.status, 0, `node ran ${code} under --disallow-code-generation-from-strings`);
    assert.match(r.stderr, /Code generation from strings disallowed/, code);
  }
});

// The residual of reflection starters.mjs states: the flag the gate shell sets stops the route
// through Function and neither of the two that reach `process` by a getter (the escape
// flag-claimed-to-close-reflection). Should a node or a flag stop one of them, or let the first by,
// restate the header of starters.mjs, SHELL_SETS and the register's entry gate-shell-every-gate-job.
check("a module the starters rule passes still reaches process under the gate shell's flag, but by Function", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reflection-"));
  try {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    assert.ok([...REFLECTION_ROUTES.values()].some((r) => r.stopped) && [...REFLECTION_ROUTES.values()].some((r) => !r.stopped));
    for (const [route, { text, stopped }] of REFLECTION_ROUTES) {
      const file = path.join(dir, "plant.mjs");
      fs.writeFileSync(file, text);
      const run = (set) => spawnSync(process.execPath, [file], { cwd: dir, env: { ...env, ...set }, encoding: "utf8", timeout: 60000 });
      // Control: without the flag every route starts its program.
      const free = run({});
      assert.ok(free.status === 0 && free.stdout === "a program ran\n", `${route}: no program ran without the flag, so the plant proves nothing: ${free.stdout}${free.stderr}`);
      const held = run({ NODE_OPTIONS: SHELL_SETS.get("Linux").get("NODE_OPTIONS") });
      if (stopped) assert.ok(held.status !== 0 && held.stdout === "" && /Code generation from strings disallowed/.test(held.stderr), `${route}: the gate shell's flag no longer stops it: ${held.stdout}${held.stderr}`);
      else assert.ok(held.status === 0 && held.stdout === "a program ran\n", `${route}: it no longer runs under the gate shell's flag; restate the residual: ${held.stdout}${held.stderr}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("acorn parses a tracked module exactly when V8 does, finds the static imports V8 finds, and runs with no code generated from strings", () => {
  // Every tracked .mjs and .js, and every .ts as the collector strips it, by node's own stripper.
  // V8's module parse is the one `node --check` runs on a module; one child reads them all, by
  // vm.SourceTextModule, which parses and links nothing and runs no code. The same child parses each
  // with acorn under --disallow-code-generation-from-strings, the flag the policy's runtime holds.
  const files = git(["ls-files", "-z", "--", "*.mjs", "*.js", "*.ts"]).split("\0").filter(Boolean);
  const items = files.map((file) => {
    const raw = read(file);
    return { file, text: file.endsWith(".ts") ? stripTypeScriptTypes(raw, { mode: "strip" }) : raw };
  });
  assert.ok(items.some((i) => i.file === ".github/scripts/vendor/acorn.mjs") && items.some((i) => i.file.endsWith(".ts")), "the differential reads no vendored file or no TypeScript");
  const child = [
    'import fs from "node:fs";',
    'import vm from "node:vm";',
    `import { jsImports, readModule } from ${JSON.stringify(pathToFileURL(path.join(HERE, "policy/js.mjs")).href)};`,
    'const out = JSON.parse(fs.readFileSync(0, "utf8")).map(({ file, text }) => {',
    "  let v8;",
    "  try {",
    "    v8 = { ok: true, specifiers: [...new Set(new vm.SourceTextModule(text, { identifier: file }).moduleRequests.map((r) => r.specifier))].sort() };",
    "  } catch (e) {",
    "    v8 = { ok: false, why: String(e.message) };",
    "  }",
    "  let acorn;",
    "  try {",
    "    acorn = { ok: true, specifiers: [...new Set(jsImports(readModule(file, text).ast).specifiers.filter((s) => !s.dynamic).map((s) => s.v))].sort() };",
    "  } catch (e) {",
    "    acorn = { ok: false, why: String(e.message) };",
    "  }",
    "  return { file, v8, acorn };",
    "});",
    "process.stdout.write(JSON.stringify(out));",
  ].join("\n");
  const run = (list) => {
    const r = spawnSync(process.execPath, ["--experimental-vm-modules", "--disallow-code-generation-from-strings", "--no-warnings", "--input-type=module", "-e", child], { input: JSON.stringify(list), encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: bareEnv() });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const differ = (results) => results.filter(({ v8, acorn }) => v8.ok !== acorn.ok || (v8.ok && JSON.stringify(v8.specifiers) !== JSON.stringify(acorn.specifiers))).map(({ file, v8, acorn }) => `${file}: V8 ${JSON.stringify(v8)}, acorn ${JSON.stringify(acorn)}`);
  const results = run(items);
  assert.equal(results.length, items.length);
  assert.deepEqual(differ(results), [], "acorn and V8 read a tracked module differently");
  assert.ok(results.every((r) => r.acorn.ok), "a tracked module does not parse");
  // The differential sees a difference: texts each parses or refuses alike, with their imports, and
  // one acorn alone is given another reading of.
  const planted = run([
    { file: "a.mjs", text: 'import a from "./a.mjs";\nimport "./a.mjs";\nexport * from "x";\nconst q = a / 2; import("./y.mjs"); /r/.test(q);' },
    { file: "b.mjs", text: "const s = 'unclosed;\n" },
    { file: "c.mjs", text: "with (x) {}" },
  ]);
  assert.deepEqual(differ(planted), []);
  assert.deepEqual(planted.map((r) => [r.v8.ok, r.acorn.ok]), [[true, true], [false, false], [false, false]]);
  assert.deepEqual(planted[0].acorn.specifiers, ["./a.mjs", "x"]);
  assert.equal(differ([{ file: "d.mjs", v8: { ok: true, specifiers: ["./a.mjs"] }, acorn: { ok: true, specifiers: [] } }]).length, 1);
});

/// How the link test starts each script a required job starts, keyed by the script and the form of
/// options it starts under (instruments.test.mjs, startProblems, names the forms), and what the
/// start must then do: stop before it does any work, with this status and this exact line among
/// its output. The line is a refusal of the argument, a usage line, or an error that names what
/// the run lacks (an option it requires, a variable of GitHub's, a report on standard input), so
/// that a start which skipped its main, or failed for another reason, fails the test. The keys
/// and those of LINKED_ELSEWHERE are held equal to the starts the required jobs make, so a new one
/// fails until listed. A start
/// through a secret step's root half (its line passes MENTE_HOST_NS) runs here outside it, with a
/// claimed host value of the right form (CLAIMED_HOST_NS): it must be refused at its start, by the
/// namespace reading, by its path as through a link (prefix: the refusal's line starts so), since
/// no test runs inside a root half; the harness's job runs each of those lines through it.
const CLAIMED_HOST_NS = "pid:[1],mnt:[1],net:[1],ipc:[1]";
const LINK_RUNS = new Map([
  [".github/scripts/action-pins.mjs", { args: ["--no-such-option"], status: 2, says: "usage: node .github/scripts/action-pins.mjs, which takes no arguments" }],
  [".github/scripts/build-time-code.mjs", { args: ["--no-such-option"], status: 2, says: "::error::usage: node .github/scripts/build-time-code.mjs [--before-toolchain]" }],
  [".github/scripts/commits.mjs", { args: ["--no-such-option"], status: 1, says: "error: GITHUB_EVENT_PATH is not set" }],
  [".github/scripts/gate-env.mjs", { args: ["--no-such-option"], status: 2, says: "usage: node .github/scripts/gate-env.mjs, which takes no arguments" }],
  [".github/scripts/fuzz-summary.mjs", { args: ["--no-such-option"], status: 2, says: "usage: fuzz-summary.mjs <fuzz output> <title> [<mn fuzz's status>]" }],
  [".github/scripts/fuzz-floor.mjs", { args: ["--no-such-option"], status: 1, says: "::error::mn fuzz ran no cases" }],
  [".github/scripts/generated-floor.mjs", { args: ["--no-such-option"], status: 1, says: '::error::GATE_IN_PROGRAMS is "", not how many programs were asked for' }],
  [".github/scripts/generated-summary.mjs", { args: [], status: 2, says: "usage: generated-summary.mjs <output>..." }],
  [".github/scripts/mir-mutants-summary.mjs", { args: [], status: 2, says: "usage: mir-mutants-summary.mjs <the gate's output>" }],
  [".github/scripts/graph-whole.mjs", { args: ["--no-such-option"], status: 1, says: "spec-graph's report on standard input is not JSON: Unexpected end of JSON input" }],
  [".github/scripts/guard-whole.mjs", { args: ["--no-such-option"], status: 1, says: "spec-guard's report on standard input is not JSON: Unexpected end of JSON input" }],
  [".github/scripts/mutants-floor.mjs", { args: ["--no-such-option"], status: 1, says: "error: usage: mutants-floor.mjs tree | evidence <mutants.out>... | expected <pr.diff> <base-all.json> | deleted <pr.diff> <all.json> <diff.json> | missing <pr.diff> <base-all.json> <diff.json> <deleted.json> | count <list.json> | plan <diff.json> <deleted.json> <seconds> <dir> | assigned <shard.json> <list.json | mutants.out>" }],
  [".github/scripts/policy-collect.mjs", { args: ["--no-such-option"], status: 2, says: "usage: node .github/scripts/policy-collect.mjs, which takes no arguments" }],
  [".github/scripts/policy-judge.mjs", { args: [], status: 1, says: "usage: node .github/scripts/policy-judge.mjs <test files or globs>" }],
  [".github/scripts/test-list.mjs", { args: ["--no-such-option"], status: 1, says: "Error: usage: node .github/scripts/test-list.mjs nextest <nextest list --message-format json> | doctests <cargo test --doc -- --list>" }],
  [".github/scripts/test-times.mjs", { args: ["--no-such-option"], status: 2, says: "usage: node .github/scripts/test-times.mjs, which reads nextest's JUnit report of the ci profile" }],
  [".github/scripts/watch.mjs", { args: ["--no-such-option"], status: 1, says: "error: GITHUB_OUTPUT is not set, so the decision would be lost" }],
  ["benchmark/check.mjs", { args: ["--no-such-option"], status: 1, says: "check:benchmark: usage: node benchmark/check.mjs [--held-out <dir> --held-out-commit <commit>] [--bless]; --no-such-option is none of them" }],
  ["benchmark/check.mjs under the runtime, through the root half", { args: ["--no-such-option"], status: 96, says: "the runtime may not start: the step runs outside its root half: ", prefix: true }],
  ["benchmark/harness/bench-merge.ts under the runtime, through the root half", { args: ["--no-such-option"], status: 96, says: "the runtime may not start: the step runs outside its root half: ", prefix: true }],
  ["benchmark/harness/bench.ts under the runtime, through the root half", { args: ["--no-such-option"], status: 96, says: "the runtime may not start: the step runs outside its root half: ", prefix: true }],
  ["benchmark/harness/fixtures.ts", { args: ["--no-such-option"], status: 1, says: "Error: usage: node benchmark/harness/fixtures.ts [--<name> <value>]..., each name one of languages, out, check, mn, rustc, rust-toolchain, odin, sandbox; not --no-such-option" }],
  ["benchmark/harness/prelim.ts under the runtime, through the root half", { args: ["--no-such-option"], status: 96, says: "the runtime may not start: the step runs outside its root half: ", prefix: true }],
  ["benchmark/harness/probe.ts", { args: ["--check", "package.json"], status: 1, says: "Error: step-fs: the root ", prefix: true }],
  ["benchmark/harness/probe.ts under the runtime, through the root half", { args: ["--no-such-option"], status: 96, says: "the runtime may not start: the step runs outside its root half: ", prefix: true }],
  ["benchmark/harness/sandbox-check.ts under the runtime", { args: ["--no-such-option"], status: 1, says: "Error: no --sandbox: in CI the sandbox must be proven, not skipped" }],
  ["benchmark/harness/sandbox-check.ts under the runtime, through the root half", { args: ["--no-such-option"], status: 96, says: "the runtime may not start: the step runs outside its root half: ", prefix: true }],
  ["benchmark/harness/stub-broker.ts under --disallow-code-generation-from-strings", { args: ["--no-such-option"], status: 1, says: "the stub broker stops: Error: no socket: pass --socket <path>" }],
  ["perf/run.mjs", { args: ["--no-such-option"], status: 2, says: "error: unknown argument --no-such-option" }],
]);
/// The starts this test makes none of, since the change's own code would run here, in the job that
/// judges the change: each with the job and the line that test it the same way, in a job that runs
/// the change's code anyway.
const LINKED_ELSEWHERE = new Map([["site/build.mjs", { file: "pages.yml", id: "build", line: "npm run test:site" }]]);
/// The scripts and modules a start of `file` loads that no pattern of GATE_FILES gives an owner: a
/// change may touch them without the owner, so the job that judges the change starts none of them.
const unownedOf = (file) => [...new Set([file, ...repoPaths([file])])].filter((f) => !GATE_FILES.some((p) => owns(p, f))).sort();
/// How the runtime refuses a start through a link, each exactly, with its status: where the line
/// grants reads only under the workspace, here the link's path, node's permission model refuses the
/// real path the step resolves to, on every system; and on Windows, where the working directory
/// keeps the link, its own start check finds the preload at a path that is not the policy's
/// (status 96).
const LINK_REFUSALS = [
  [96, "the runtime may not start: the step runs from <WS>, where ./.github/scripts/policy-preload.mjs is not the preload"],
  [1, "Error [ERR_ACCESS_DENIED]: Access to this API has been restricted. Use --allow-fs-read to manage permissions."],
];

/// Each start of a script in the logical lines given, by its key in LINK_RUNS: the script as the
/// line names it, from the workspace, and the form of its options; every distinct start of a key,
/// by its options, its environment and its script, so that a second start of a script under other
/// options of the same form runs too (the first review of PR 254, its finding 3).
function linkStarts(lines) {
  const out = new Map();
  for (const line of lines) {
    for (const s of nodeStarts(line)) {
      if (s.script === null || s.options.join(" ") === "--test") continue;
      const file = s.script.replace(/^\$GITHUB_WORKSPACE\//, "").replace(/^\.\//, "");
      const inside = s.env.some((w) => w.startsWith("MENTE_HOST_NS="));
      const form = s.options.length === 0 ? "" : s.options.includes("--import") ? ` under the runtime${inside ? ", through the root half" : ""}` : ` under ${s.options.join(" ")}`;
      const key = `${file}${form}`;
      const all = out.get(key) ?? [];
      const same = (x) => JSON.stringify([x.script, x.options, x.env]) === JSON.stringify([s.script, s.options, s.env]);
      if (!all.some(same)) all.push({ ...s, file, runtime: s.options.includes("--import") });
      out.set(key, all);
    }
  }
  return out;
}

/// The logical lines of every required job's scripts, comments aside.
const requiredLines = () => requiredJobs().flatMap(({ doc, job }) => scriptTexts(doc, job).flatMap((text) => logicalLines(String(text)).filter((line) => !/^\s*#/.test(line))));

/// One start run as its job's line makes it, from the workspace `ws` (the repository, or a link to
/// it): node itself, the line's options and environment, with the workspace and the runner's
/// temporary directory put in for their variables, the script as the line names it, and `args`.
/// Outside the runtime, a script the line names from the workspace is named from `ws`, so that a
/// run from the link starts it by a path through the link: on Linux, getcwd resolves a link the
/// working directory was entered by, and a relative path would reach the script by its real one.
/// The runtime starts a step only as its line names it, from its real path. A start under the
/// runtime gets exactly its line's environment, as `env -i` gives it, with this
/// machine's PATH and home; any other gets the caller's, with no variable of GitHub's or of node's
/// test runner. Its status and its output, with the workspace's path, and the repository's real one
/// that a stack names, written <WS>.
function linkRun(start, args, ws, temp) {
  // A plant of this test stands under `temp`; anything else is the repository's.
  const unowned = path.relative(temp, ws).startsWith("..") || path.isAbsolute(path.relative(temp, ws)) ? unownedOf(start.file) : [];
  assert.deepEqual(unowned, [], `${start.file}: the run test starts no code a change may touch without its owner; test it where that code runs, and list it in LINKED_ELSEWHERE`);
  const known = (word) => {
    const put = word.replaceAll("$GITHUB_WORKSPACE", ws).replaceAll("$RUNNER_TEMP", temp).replaceAll("$host_ns", CLAIMED_HOST_NS);
    assert.ok(!put.includes("$"), `${start.file}: the link test does not know the variable in ${word}`);
    return put;
  };
  let env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|NODE_OPTIONS$|NODE_TEST_)/i.test(k)));
  if (start.runtime) {
    env = Object.fromEntries(["SYSTEMROOT", "WINDIR"].filter((k) => process.platform === "win32" && process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    for (const word of start.env) {
      const [name, ...value] = word.split("=");
      env[name] = name === "PATH" ? process.env.PATH : name === "HOME" ? os.homedir() : known(value.join("=").replaceAll("$GITHUB_SHA", "0".repeat(40)));
    }
  }
  const script = known(start.script);
  const at = start.runtime || path.isAbsolute(script) ? script : path.join(ws, script);
  const r = spawnSync(process.execPath, [...start.options.map(known), at, ...args], { cwd: ws, env, encoding: "utf8", timeout: 120000 });
  const plain = (text) => [ws, ROOT].flatMap((p) => [pathToFileURL(p).href, p, posixPath(p)]).reduce((t, p) => t.replaceAll(p, "<WS>"), String(text ?? ""));
  return { status: r.status, stdout: plain(r.stdout), stderr: plain(r.stderr) };
}

/// What is wrong with a start's two runs: by the workspace's path (`direct`) and through a link to
/// it (`linked`). By its path, the start ends with the status and the line LINK_RUNS expects.
/// Through the link, a start outside the runtime gives exactly what it gave by its path. A start
/// under the runtime is refused by one of LINK_REFUSALS exactly, or gives exactly what it gave by
/// its path: on Linux, where getcwd resolves the link the working directory was entered by, a line
/// that grants every read starts the step from its real path, so the two runs are one run, which
/// shows only that a workspace entered through a link starts the step as its real path does. Any
/// other failure, or a run of the step that differs, fails.
function linkProblems(key, expect, direct, linked, runtime) {
  const problems = [];
  const said = (r) => `${r.stdout}${r.stderr}`.split(/\r?\n/);
  const shown = (r) => `status ${r.status} and ${JSON.stringify(`${r.stdout}${r.stderr}`.slice(0, 200))}`;
  const says = (r) => (expect.prefix ? said(r).some((l) => l.startsWith(expect.says)) : said(r).includes(expect.says));
  if (!(direct.status === expect.status && says(direct))) problems.push(`${key}, by its path: ${shown(direct)}, not status ${expect.status} with the line ${JSON.stringify(expect.says)}`);
  // A process id, which the freeze's warning prints, differs between any two runs.
  const pid = (s) => s.replace(/\(node:\d+\)/g, "(node:PID)");
  const same = direct.status === linked.status && direct.stdout === linked.stdout && pid(direct.stderr) === pid(linked.stderr);
  const refused = runtime && LINK_REFUSALS.some(([status, line]) => linked.status === status && said(linked).includes(line));
  if (!same && !refused) problems.push(`${key}: through a link gives ${shown(linked)}, by its path ${shown(direct)}${runtime ? ", and none of the runtime's refusals" : ""}`);
  return problems;
}

check("every script a required job starts runs its main through a link to the workspace as by its path, and says something", () => {
  const starts = linkStarts(requiredLines());
  assert.deepEqual([...starts.keys()].sort(), [...LINK_RUNS.keys(), ...LINKED_ELSEWHERE.keys()].sort(), "LINK_RUNS and LINKED_ELSEWHERE list exactly the starts the required jobs make, each once");
  for (const [key, { file, id, line }] of LINKED_ELSEWHERE) {
    const job = requiredJobs().find((j) => j.file === file && j.id === id);
    assert.ok(job !== undefined && steps(job.job).some((s) => String(s.run ?? "").trim() === line), `${key}: no required job ${file}#${id} runs ${line}`);
    assert.notDeepEqual(unownedOf(key), [], `${key} has its owner, so LINK_RUNS takes it`);
  }
  // A new start, or one under other options, is a key LINK_RUNS does not hold.
  assert.deepEqual([...linkStarts(["x=$(node .github/scripts/new.mjs a)", "node --test-only .github/scripts/watch.mjs", "node --test a.test.mjs"]).keys()], [".github/scripts/new.mjs", ".github/scripts/watch.mjs under --test-only"]);
  // The link lives under target/, inside the workspace's own grants of the runtime's reads, and is
  // removed whole: rm does not follow a link.
  const base = path.join(ROOT, "target", `link-runs-${process.pid}`);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mente-link-runs-"));
  try {
    fs.mkdirSync(base, { recursive: true });
    const link = path.join(base, "workspace");
    fs.symlinkSync(ROOT, link, "junction");
    const problems = [];
    for (const [key, all] of starts) {
      const expect = LINK_RUNS.get(key);
      if (expect === undefined) continue;
      for (const start of all) problems.push(...linkProblems(key, expect, linkRun(start, expect.args, ROOT, temp), linkRun(start, expect.args, link, temp), start.runtime));
    }
    assert.deepEqual(problems, []);
    // Planted: a start of the change's own code, by the repository's path and through the link.
    const [[build]] = linkStarts(["node site/build.mjs --out x"]).values();
    for (const ws of [ROOT, link]) assert.throws(() => linkRun(build, ["--no-such-option"], ws, temp), /site\/build\.mjs: the run test starts no code a change may touch without its owner/);
    // Planted: a CLI that runs its main only when the path it was started by is its own, and says
    // so otherwise, through a link, and one that says nothing; each is found, beside the control, the same CLI by its path.
    const plant = path.join(temp, "plant");
    fs.mkdirSync(plant);
    fs.writeFileSync(path.join(plant, "cli.mjs"), 'import { fileURLToPath } from "node:url";\nif (process.argv[1] === fileURLToPath(import.meta.url)) {\n  console.error("usage: cli.mjs");\n  process.exit(2);\n} else console.log("main skipped");\n');
    fs.writeFileSync(path.join(plant, "quiet.mjs"), "\n");
    const plantLink = path.join(temp, "plant-link");
    fs.symlinkSync(plant, plantLink, "junction");
    const [[cli]] = linkStarts(["node cli.mjs"]).values();
    const usage = { args: [], status: 2, says: "usage: cli.mjs" };
    const direct = linkRun(cli, [], plant, temp);
    assert.deepEqual(linkProblems("cli.mjs", usage, direct, direct, false), [], "the planted CLI, by its path, runs its main");
    assert.equal(linkProblems("cli.mjs", usage, direct, linkRun(cli, [], plantLink, temp), false).length, 1, "a CLI that skips its main through a link passed");
    const [[quiet]] = linkStarts(["node quiet.mjs"]).values();
    assert.equal(linkProblems("quiet.mjs", usage, linkRun(quiet, [], plant, temp), linkRun(quiet, [], plantLink, temp), false).length, 1, "a CLI that says nothing passed");
    // And a start under the runtime: through a link, a failure that is none of its refusals, or a
    // run of the step that differs, fails; one of its refusals passes, and so does the same run.
    const bench = LINK_RUNS.get("benchmark/harness/sandbox-check.ts under the runtime");
    const ran = { status: 1, stdout: "", stderr: `${bench.says}\n` };
    // A start through the root half, run outside it: refused at its start by the namespace
    // reading, or it fails, whatever else it says or however else it ends.
    const inside = LINK_RUNS.get("benchmark/harness/bench.ts under the runtime, through the root half");
    const outside = { status: 96, stdout: "", stderr: `${inside.says}the step's network namespace lists more than lo\n` };
    assert.deepEqual(linkProblems("bench.ts through the root half", inside, outside, outside, true), []);
    for (const direct of [ran, { status: 96, stdout: "", stderr: "the runtime may not start: the step's options are not its line's\n" }, { ...outside, status: 1 }]) {
      assert.equal(linkProblems("bench.ts through the root half", inside, direct, direct, true).length, 1, `a start through the root half passed outside it with ${JSON.stringify(direct)}`);
    }
    for (const linked of [{ status: 1, stdout: "", stderr: "Error: another failure\n" }, { status: 0, stdout: "ran\n", stderr: "" }]) {
      assert.equal(linkProblems("bench.ts under the runtime", bench, ran, linked, true).length, 1, `a start under the runtime passed through a link with ${JSON.stringify(linked)}`);
    }
    for (const [status, line] of LINK_REFUSALS) assert.deepEqual(linkProblems("bench.ts under the runtime", bench, ran, { status, stdout: "", stderr: `x\n${line}\n` }, true), []);
    assert.deepEqual(linkProblems("bench.ts under the runtime", bench, ran, ran, true), []);
    // Outside the runtime, a refusal through the link is no pass.
    assert.equal(linkProblems("cli.mjs", bench, ran, { status: 96, stdout: "", stderr: `${LINK_REFUSALS[0][1]}\n` }, false).length, 1);
    // Two starts of one key under other options each run.
    assert.equal(linkStarts(["node --import ./p.mjs a.mjs", "node --import ./p.mjs --permission a.mjs"]).get("a.mjs under the runtime").length, 2);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

check("acorn-upgrade.mjs reads a tarball only as the registry's integrity and POSIX ustar give it, each file once", () => {
  // The first review of PR 254, its finding 6: the script's refusals had no test, a member named
  // ./package/... counted apart from package/..., and the ustar magic and checksum went unchecked.
  // Each tarball is planted, from no download: the committed files, under the names the script
  // takes them from, with one thing changed at a time.
  const script = path.join(ROOT, ".github/scripts/vendor/acorn-upgrade.mjs");
  const acorn = fs.readFileSync(path.join(ROOT, ".github/scripts/vendor/acorn.mjs"));
  const license = fs.readFileSync(path.join(ROOT, ".github/scripts/vendor/acorn.LICENSE"));
  const header = ({ name, size, type = "0", magic = "ustar\u000000", sum = null }) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, "latin1");
    h.write("0000644\0", 100, "latin1");
    h.write(size.toString(8).padStart(11, "0") + "\0", 124, "latin1");
    h.write(type, 156, "latin1");
    h.write(magic, 257, "latin1");
    h.fill(0x20, 148, 156);
    const total = h.reduce((t, b) => t + b, 0);
    h.write(sum ?? total.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
    return h;
  };
  const tar = (entries) =>
    zlib.gzipSync(Buffer.concat([...entries.flatMap((e) => {
      const body = e.body ?? Buffer.alloc(0);
      return [header({ ...e, size: body.length }), body, Buffer.alloc((512 - (body.length % 512)) % 512)];
    }), Buffer.alloc(1024)]));
  const both = [{ name: "package/dist/acorn.mjs", body: acorn }, { name: "package/LICENSE", body: license }];
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mente-acorn-upgrade-"));
  try {
    const run = (gz, ...args) => {
      const file = path.join(temp, "acorn.tgz");
      fs.writeFileSync(file, gz);
      const integrity = "sha512-" + crypto.createHash("sha512").update(gz).digest("base64");
      const r = spawnSync(process.execPath, [script, ...(args.length ? args : ["8.19.0", "--tarball", file, "--integrity", integrity])], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    // The control: the committed files read through, and only the integrity, a planted tarball's,
    // differs from VENDORED's.
    const control = run(tar(both));
    assert.equal(control.status, 1, control.out);
    assert.match(control.out, /error: VENDORED's integrity is sha512-/);
    assert.doesNotMatch(control.out, /is not the tarball's|VENDORED holds|VENDORED lists/);
    for (const [why, gz, want] of [
      ["the integrity", null, /the tarball's integrity is sha512-.*, not sha512-/],
      ["a second copy under ./", tar([...both, { name: "./package/LICENSE", body: license }]), /package\/LICENSE appears 2 times in the tarball, not once/],
      ["a second copy under //", tar([...both, { name: "package//dist/acorn.mjs", body: acorn }]), /package\/dist\/acorn.mjs appears 2 times/],
      ["a missing file", tar([both[1]]), /package\/dist\/acorn.mjs appears 0 times/],
      ["a name with ..", tar([...both, { name: "package/../x", body: license }]), /a member's name this reading refuses/],
      ["an absolute name", tar([{ name: "/package/LICENSE", body: license }, ...both]), /a member's name this reading refuses/],
      ["no ustar magic", tar([{ ...both[0], magic: "ustar  \0" }, both[1]]), /no POSIX ustar header/],
      ["a wrong checksum", tar([{ ...both[0], sum: "0000000\0" }, both[1]]), /a header whose checksum is "0000000", not /],
      ["a link", tar([...both, { name: "package/link", type: "2" }]), /an entry of type "2", which this reading refuses/],
      ["a pax header", tar([{ name: "PaxHeader/x", type: "x", body: Buffer.from("20 path=package/x\n") }, ...both]), /an entry of type "x", which this reading refuses/],
    ]) {
      const r = gz === null ? (() => {
        const file = path.join(temp, "acorn.tgz");
        fs.writeFileSync(file, tar(both));
        const p = spawnSync(process.execPath, [script, "8.19.0", "--tarball", file, "--integrity", "sha512-" + "A".repeat(86) + "=="], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
        return { status: p.status, out: p.stdout + p.stderr };
      })() : run(gz);
      assert.equal(r.status, 2, `${why}: ${r.out}`);
      assert.match(r.out, want, why);
    }
    // And its arguments: no version, a word it does not take, an option with no value.
    for (const [args, want] of [[[], /error: usage: node .github\/scripts\/vendor\/acorn-upgrade.mjs <version>/], [["8.19.0", "--bogus"], /an argument this script does not take: --bogus/], [["8.19.0", "--tarball"], /an argument this script does not take: --tarball/]]) {
      const r = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, want);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

check("timeout, in bash, stops a command at its limit and passes one within it", () => {
  // The form the rule pins works where the steps run it, in bash: GNU timeout stops the command at
  // its limit (exit 124) and passes a command within it, where a timeout that only waits, as
  // Windows' own is, would do neither.
  // The limit is the one the workflows' own lines name, which the policy holds to its constant.
  const limits = new Set(workflowText().flatMap((t) => [...t.matchAll(/\btimeout (\S+) cargo test\b/g)].map((m) => m[1])));
  assert.equal(limits.size, 1, `the workflows run ignored tests under more than one limit, or none: ${[...limits].join(", ")}`);
  const [IGNORED_TEST_LIMIT] = limits;
  const timeout = (...args) => spawnSync(bashPath(), [".github/scripts/fixtures/timeout.sh", ...args], { cwd: ROOT, encoding: "utf8", timeout: 30000 }).status;
  assert.equal(timeout(IGNORED_TEST_LIMIT, "true"), 0, `timeout ${IGNORED_TEST_LIMIT} does not pass a command within its limit`);
  assert.equal(timeout("1s", "sleep", "10"), 124, "timeout does not stop a command at its limit");
});

check("the watch CLI decides on a real history, through any path, and fails rather than say nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-watch-"));
  try {
    const sh = testGit(dir);
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    };
    const commit = (files) => {
      for (const [f, t] of Object.entries(files)) write(f, t);
      sh("add", "-A");
      sh("commit", "-q", "-m", "change");
      return sh("rev-parse", "HEAD");
    };
    sh("init", "-q", "-b", "main");
    const base = commit({ [PATHS_FILE]: "[x.yml]\nsrc/**\n", "src/a.rs": "a\n", "docs/a.md": "a\n" });
    const env = Object.fromEntries(Object.entries(GIT_TEST_ENV).filter(([k]) => !k.startsWith("GITHUB_")));
    const cli = (script, head, { output = true } = {}) => {
      const event = path.join(dir, "event.json");
      fs.writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }));
      const out = path.join(dir, `out-${Math.random().toString(36).slice(2)}.txt`);
      const r = spawnSync(process.execPath, [script, "x.yml"], {
        cwd: dir,
        encoding: "utf8",
        env: { ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, ...(output ? { GITHUB_OUTPUT: out } : {}) },
      });
      return { status: r.status, output: fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "", stderr: r.stderr };
    };
    const script = path.join(HERE, "watch.mjs");
    const docs = commit({ "docs/a.md": "b\n" });
    assert.deepEqual(cli(script, docs), { status: 0, output: "run=false\n", stderr: "" });
    const src = commit({ "src/a.rs": "b\n" });
    assert.equal(cli(script, src).output, "run=true\n");
    const cargo = commit({ ".cargo/config.toml": "[build]\n" });
    assert.equal(cli(script, cargo).output, "run=true\n");
    const silent = cli(script, docs, { output: false });
    assert.equal(silent.status, 1);
    assert.match(silent.stderr, /GITHUB_OUTPUT/);
    // Started through a junction, as a checkout under another path would be: main still runs.
    const link = path.join(dir, "linked");
    fs.symlinkSync(HERE, link, "junction");
    assert.equal(cli(path.join(link, "watch.mjs"), src).output, "run=true\n");
    assertTestIdentity(sh);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the Commits check fails on every event while a base change is newer than the head's push", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-commits-"));
  // A stand-in for the GitHub API at GITHUB_API_URL, as the runner sets it: the pull request, with
  // its text, author and commits, its issue events and timeline, and its head commits' workflow runs.
  const api = { events: [], timeline: [], runs: new Map(), head: null, body: "", author: "someone", commits: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let body;
    if (url.pathname === "/repos/o/r/issues/7/events") body = api.events;
    else if (url.pathname === "/repos/o/r/issues/7/timeline") body = api.timeline;
    else if (url.pathname === "/repos/o/r/pulls/7") body = { number: 7, head: { sha: api.head }, title: "Title", body: api.body, user: { login: api.author } };
    else if (url.pathname === "/repos/o/r/pulls/7/commits") body = api.commits;
    else if (url.pathname === "/repos/o/r/actions/runs") body = { workflow_runs: api.runs.get(url.searchParams.get("head_sha")) ?? [] };
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const sh = testGit(dir);
    sh("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a"), "a\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "Base");
    const base = sh("rev-parse", "HEAD");
    const push = (text) => {
      fs.writeFileSync(path.join(dir, "a"), text);
      sh("commit", "-q", "-am", "Change a");
      return sh("rev-parse", "HEAD");
    };
    const env = Object.fromEntries(Object.entries(GIT_TEST_ENV).filter(([k]) => !k.startsWith("GITHUB_")));
    // Every pull request's body declares what it is (root-cause-first).
    const DECLARED = "Not a fix: a fixture of the Commits check's run test.";
    const spawnWith = (eventName, payload, body = DECLARED, extra = {}) =>
      new Promise((done) => {
        api.body = body;
        const event = path.join(dir, "event.json");
        fs.writeFileSync(event, JSON.stringify(payload));
        const child = spawn(process.execPath, [path.join(HERE, "commits.mjs")], {
          cwd: dir,
          env: {
            ...env,
            ...extra,
            GITHUB_EVENT_NAME: eventName,
            GITHUB_EVENT_PATH: event,
            GITHUB_REPOSITORY: "o/r",
            GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
            GITHUB_TOKEN: "t",
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("close", (status) => done({ status, stdout, stderr }));
      });
    const run = (head, action, changes, extra = {}) =>
      spawnWith("pull_request", { action, changes, pull_request: { number: 7, base: { sha: base }, head: { sha: head } } }, DECLARED, extra);
    const change = (at) => ({ event: "base_ref_changed", created_at: at });
    const first = push("b\n");
    // A body with no declaration fails, read from the API as it stands, not from the event's copy,
    // which a re-run of an old run would hold (the review of 5264a01).
    api.runs.set(first, [{ created_at: "2026-11-12T10:00:00Z" }]);
    const edited = { action: "edited", pull_request: { number: 7, base: { sha: base }, head: { sha: first }, title: "Title", body: DECLARED, user: { login: "someone" } } };
    const undeclared = await spawnWith("pull_request", edited, "Body");
    assert.equal(undeclared.status, 1, "the event's copy of the body was read, not the body as it stands");
    assert.match(undeclared.stdout, /::error::the pull request's body: it declares neither/);
    // Dependabot's declares itself by its author, the API's, while every commit is its own.
    api.author = "dependabot[bot]";
    api.commits = [{ sha: "a".repeat(40), author: { login: "dependabot[bot]" } }];
    assert.equal((await spawnWith("pull_request", edited, "Body")).status, 0, "Dependabot's body fails");
    api.commits.push({ sha: "b".repeat(40), author: { login: "someone" } });
    const pushedOnto = await spawnWith("pull_request", edited, "Body");
    assert.equal(pushedOnto.status, 1, "Dependabot's pull request declared itself with another's commit on it");
    assert.match(pushedOnto.stdout, /::error::the pull request's author, dependabot\[bot\], declares it only while every commit is its own, and bbbbbbb is another's/);
    assert.match(pushedOnto.stdout, /::error::the pull request's body: it declares neither/);
    api.author = "someone";
    api.commits = [];
    api.runs.set(first, [{ created_at: "2026-11-12T10:00:00Z" }, { created_at: "2026-11-12T12:00:00Z" }]);
    assert.equal((await run(first, "synchronize")).status, 0);
    api.events = [change("2026-11-12T09:00:00Z")];
    assert.equal((await run(first, "edited", { body: { from: "Old" } })).status, 0, "a base change before the push is answered");
    // The retarget's own run fails from its event, though the API does not show the change yet.
    const retargeted = await run(first, "edited", { base: { ref: { from: "feature" } } });
    assert.equal(retargeted.status, 1);
    assert.match(retargeted.stdout, /base changed: push a commit to re-run the instruments/);
    // Once the issue events show it, every later event fails too: an edit, a re-run of the push.
    api.events.push(change("2026-11-12T11:00:00Z"));
    assert.equal((await run(first, "edited", { title: { from: "Old" } })).status, 1);
    assert.equal((await run(first, "synchronize")).status, 1);
    // The timeline alone shows it as well.
    api.events = [];
    api.timeline = [change("2026-11-12T11:00:00Z")];
    assert.equal((await run(first, "synchronize")).status, 1);
    // A new commit answers it.
    const second = push("c\n");
    api.runs.set(second, [{ created_at: "2026-11-12T13:00:00Z" }]);
    assert.equal((await run(second, "synchronize")).status, 0);
    // Each commit is read from its object as stored, for exactly the ids git lists (the T3 bug hunt
    // of 19bfe68b, and the gate-classes design, page C, L1 and C-6). Each plant is a commit on
    // `second` that git's log shows clean, which the check refuses; HEAD stays where it is.
    const planted = (message, ...config) => {
      const file = path.join(dir, ".git", "planted-message");
      fs.writeFileSync(file, message);
      const id = sh(...config, "commit-tree", sh("rev-parse", `${second}^{tree}`), "-p", second, "-F", file);
      api.runs.set(id, [{ created_at: "2026-11-12T13:00:00Z" }]);
      return id;
    };
    const refusedAt = async (id, says, why, extra = {}) => {
      const r = await run(id, "synchronize", undefined, extra);
      assert.equal(r.status, 1, why);
      assert.match(`${r.stdout}${r.stderr}`, says, why);
    };
    // A message holding the old form's separators: \x1e and \x1f ended its record early and hid
    // its CJK text in a record of its own making, whose id nothing checked.
    await refusedAt(planted("Fine subject\n\nBody line.\n\x1e\u4e2d hidden\x1fok\x1fok\n"), /::error::commit [0-9a-f]{7} "Fine subject": beyond printable ASCII in its message, line 4: U\+001E U\+4E2D U\+001F/, "a message that holds the old form's separators hid its CJK text");
    // A replacement object: git's log shows the clean commit that stands in for the one pushed.
    const unfinished = planted("wip: replaced\n");
    sh("replace", unfinished, planted("Clean subject\n"));
    assert.equal(sh("log", "-1", "--format=%s", unfinished), "Clean subject", "the replacement does not stand in for the commit in git's log");
    await refusedAt(unfinished, /::error::commit [0-9a-f]{7} "wip: replaced": its subject starts with "wip"/, "a replacement object stood in for the commit pushed");
    sh("replace", "-d", unfinished);
    // A subject of two lines: git's log joins them, and the subject judged would not be the first.
    const joined = planted("Fine subject\nwip: joined\n");
    assert.equal(sh("log", "-1", "--format=%s", joined), "Fine subject wip: joined", "git's log does not join the first paragraph's lines");
    await refusedAt(joined, /::error::commit [0-9a-f]{7}: its subject runs on to a second line/, "a first paragraph of two lines was read as git's log shows it");
    // A message in another encoding, which git's log re-encodes before it is read.
    await refusedAt(planted(Buffer.from("Caf\xe9 fix\n", "latin1"), "-c", "i18n.commitEncoding=ISO-8859-1"), /::error::commit [0-9a-f]{7}: its message is in the encoding "ISO-8859-1", not UTF-8/, "a message in another encoding was read re-encoded");
    // A graft, from the environment or from the repository, and a shallow file each cut the commit
    // `wip: hidden` out of git's list of what `clean` adds to `second`, which every plain git below
    // shows; the check reads the parents the objects store, or refuses the repository (the first
    // review of pull request 274, its findings 1 and 2).
    const hidden = planted("wip: hidden\n");
    const message = path.join(dir, ".git", "clean-message");
    fs.writeFileSync(message, "Clean subject\n");
    const clean = sh("commit-tree", sh("rev-parse", `${second}^{tree}`), "-p", hidden, "-F", message);
    api.runs.set(clean, [{ created_at: "2026-11-12T13:00:00Z" }]);
    const listed = (extra = {}) => execFileSync("git", ["rev-list", `${second}..${clean}`], { cwd: dir, env: { ...GIT_TEST_ENV, ...extra }, encoding: "utf8" }).trim().split("\n");
    assert.equal(listed().length, 2, "the plant's two commits are not both listed without a graft");
    const graft = path.join(dir, ".git", "planted-grafts");
    fs.writeFileSync(graft, `${clean} ${second}\n`);
    assert.deepEqual(listed({ GIT_GRAFT_FILE: graft }), [clean], "a graft file in the environment does not hide the commit from plain git");
    await refusedAt(clean, /::error::commit [0-9a-f]{7} "wip: hidden": its subject starts with "wip"/, "a graft file in the check's environment hid a commit", { GIT_GRAFT_FILE: graft });
    fs.copyFileSync(graft, path.join(dir, ".git", "info", "grafts"));
    try {
      assert.deepEqual(listed(), [clean], "the repository's grafts do not hide the commit from plain git");
      await refusedAt(clean, /::error::commit [0-9a-f]{7} "wip: hidden": its subject starts with "wip"/, "the repository's grafts hid a commit");
    } finally {
      fs.rmSync(path.join(dir, ".git", "info", "grafts"));
    }
    fs.writeFileSync(path.join(dir, ".git", "shallow"), `${clean}\n`);
    try {
      assert.deepEqual(listed(), [clean], "a shallow file does not cut the commit from plain git's list");
      await refusedAt(clean, /^error: the repository is shallow/m, "a shallow repository's list of the commits was read");
    } finally {
      fs.rmSync(path.join(dir, ".git", "shallow"));
    }
    // In the merge queue, the pull request's head comes from the API: the group's branch names the
    // base, and the group's commit merges the head into it.
    api.head = second;
    const group = (sha) => ({ merge_group: { base_sha: base, head_sha: second, head_ref: `refs/heads/gh-readonly-queue/main/pr-7-${sha}` } });
    assert.equal((await spawnWith("merge_group", group(base))).status, 0);
    // The queue's run checks the body too, from the API, so that no pull request reaches main with
    // none declared.
    const queued = await spawnWith("merge_group", group(base), "Body");
    assert.equal(queued.status, 1, "the merge queue's run passed a body that declares nothing");
    assert.match(queued.stdout, /::error::the pull request's body: it declares neither/);
    api.head = first;
    assert.equal((await spawnWith("merge_group", group(base))).status, 1, "the queued head's push is older than the base change");
    // Without the head's runs it fails rather than pass unseen.
    api.runs.delete(second);
    assert.equal((await run(second, "synchronize")).status, 1);
    assertTestIdentity(sh);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the run tests' repositories commit as the fixture's identity, under no configuration of the caller's", () => {
  // A caller whose git names another identity and either runs a hook on every commit or points at
  // another repository, through each place git reads it from: the global configuration, the home
  // directory's .gitconfig, and the variables of git's own. Plain git takes each, as the controls
  // show; the tests' git takes none (the review of 100e1e5).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-test-git-"));
  try {
    const marker = path.join(dir, "hook-ran");
    const hooks = path.join(dir, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\necho ran >> '${posixPath(marker)}'\n`, { mode: 0o755 });
    const config = `[user]\n\tname = Someone\n\temail = someone@example.com\n[core]\n\thooksPath = ${posixPath(hooks)}\n`;
    fs.writeFileSync(path.join(dir, "global.gitconfig"), config);
    fs.mkdirSync(path.join(dir, "home"));
    fs.writeFileSync(path.join(dir, "home", ".gitconfig"), config);
    const other = path.join(dir, "other");
    fs.mkdirSync(other);
    testGit(other)("init", "-q", "-b", "main");
    const plain = { ...withoutGitVariables(process.env), GIT_CONFIG_NOSYSTEM: "1" };
    const someone = { GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "Someone", GIT_COMMITTER_EMAIL: "someone@example.com" };
    const callers = {
      "a global configuration": { ...plain, GIT_CONFIG_GLOBAL: posixPath(path.join(dir, "global.gitconfig")) },
      "a home directory's .gitconfig": { ...plain, HOME: posixPath(path.join(dir, "home")) },
      "git's variables": { ...plain, GIT_CONFIG_GLOBAL: "/dev/null", ...someone, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: posixPath(hooks) },
      "a GIT_DIR of another repository": { ...plain, GIT_CONFIG_GLOBAL: "/dev/null", ...someone, GIT_DIR: path.join(other, ".git") },
    };
    const who = `${TEST_IDENTITY.name} <${TEST_IDENTITY.email}>`;
    for (const [what, caller] of Object.entries(callers)) {
      const repo = fs.mkdtempSync(path.join(dir, "repo-"));
      const commit = (sh, text) => {
        fs.writeFileSync(path.join(repo, "a"), text);
        sh("add", "-A");
        sh("commit", "-q", "-m", text.trim());
      };
      testGit(repo)("init", "-q", "-b", "main");
      // The control: plain git, under the caller's environment, takes what it names.
      fs.rmSync(marker, { force: true });
      const plainGit = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: caller }).trim();
      commit(plainGit, "control\n");
      assert.equal(plainGit("log", "-1", "--format=%an <%ae>|%s"), "Someone <someone@example.com>|control", `${what}: plain git does not take the caller's identity`);
      if (caller.GIT_DIR) {
        assert.equal(testGit(other)("log", "--format=%s"), "control", `${what}: plain git does not commit to the repository GIT_DIR names`);
      } else {
        assert.ok(fs.existsSync(marker), `${what}: plain git runs no hook the caller names`);
      }
      // The tests' git, from the same environment, takes none of it.
      fs.rmSync(marker, { force: true });
      const sh = testGit(repo, gitTestEnv(caller));
      commit(sh, "tested\n");
      assert.ok(!fs.existsSync(marker), `${what}: the tests' git runs a hook the caller names`);
      assert.equal(sh("log", "-1", "--format=%an <%ae>|%cn <%ce>|%s"), `${who}|${who}|tested`, `${what}: the tests' git commits elsewhere, or as another identity`);
      if (caller.GIT_DIR) assert.equal(testGit(other)("log", "--format=%s"), "control", `${what}: the tests' git commits to the repository GIT_DIR names`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the collector reads the repository it is in, and runs no program git's configuration names", () => {
  // The collector, copied into a repository of its own, under a caller whose git names an
  // fsmonitor in the repository's configuration, sorts tags backwards from the home directory's
  // .gitconfig and from git's variables, and points GIT_DIR at another repository. Plain git takes
  // each, as the controls show; the collector's facts are the repository's own, and the fsmonitor
  // never runs (the review of 100e1e5). The system configuration lies outside what a test may
  // write, so its refusal is held by GIT_CONFIG_NOSYSTEM's reading alone.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-collect-"));
  try {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, ".github", "scripts", "lib"), { recursive: true });
    fs.copyFileSync(path.join(HERE, "policy-collect.mjs"), path.join(repo, ".github", "scripts", "policy-collect.mjs"));
    for (const lib of ["build-time-code.mjs", "git-index.mjs", "git-isolation.mjs", "program-isolation.mjs", "programs.mjs"]) fs.copyFileSync(path.join(HERE, "lib", lib), path.join(repo, ".github", "scripts", "lib", lib));
    fs.writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n");
    const sh = testGit(repo);
    sh("init", "-q", "-b", "main");
    sh("add", "-A");
    sh("commit", "-q", "-m", "Base");
    sh("tag", "m0a");
    sh("tag", "m0b");
    const head = sh("rev-parse", "HEAD");
    const other = path.join(dir, "other");
    fs.mkdirSync(other);
    const osh = testGit(other);
    osh("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(other, "ROADMAP.md"), "# Another\n");
    osh("add", "-A");
    osh("commit", "-q", "-m", "Other");
    const marker = path.join(dir, "fsmonitor-ran");
    const fsmonitor = path.join(dir, "fsmonitor.sh");
    fs.writeFileSync(fsmonitor, `#!/bin/sh\necho ran >> '${posixPath(marker)}'\n`, { mode: 0o755 });
    sh("config", "core.fsmonitor", posixPath(fsmonitor));
    fs.mkdirSync(path.join(dir, "home"));
    fs.writeFileSync(path.join(dir, "home", ".gitconfig"), "[tag]\n\tsort = -refname\n");
    const base = Object.fromEntries(Object.entries(GIT_TEST_ENV).filter(([k]) => !k.startsWith("GITHUB_")));
    const { GIT_CONFIG_GLOBAL: _, ...noGlobal } = base;
    const plain = (env, ...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }).trim();
    // The controls: plain git takes each.
    plain(base, "ls-files", "-z");
    assert.ok(fs.existsSync(marker), "plain git ls-files runs no fsmonitor of the repository's configuration");
    fs.rmSync(marker);
    assert.equal(plain({ ...noGlobal, HOME: posixPath(path.join(dir, "home")) }, "-c", "core.fsmonitor=false", "tag", "-l"), "m0b\nm0a", "plain git does not read the home directory's .gitconfig");
    const sorted = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "tag.sort", GIT_CONFIG_VALUE_0: "-refname" };
    assert.equal(plain({ ...base, ...sorted }, "-c", "core.fsmonitor=false", "tag", "-l"), "m0b\nm0a", "plain git does not read git's variables");
    assert.equal(plain({ ...base, GIT_DIR: path.join(other, ".git") }, "rev-parse", "HEAD"), osh("rev-parse", "HEAD"), "plain git does not read GIT_DIR's repository");
    // The collector, under all of it.
    const r = spawnSync(process.execPath, [path.join(repo, ".github", "scripts", "policy-collect.mjs")], {
      cwd: repo,
      encoding: "utf8",
      env: { ...noGlobal, HOME: posixPath(path.join(dir, "home")), ...sorted, GIT_DIR: path.join(other, ".git") },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(marker), "the collector's git runs the fsmonitor of the repository's configuration");
    const facts = JSON.parse(fs.readFileSync(path.join(repo, "target", "policy-facts.json"), "utf8"));
    const tracked = [".github/scripts/lib/build-time-code.mjs", ".github/scripts/lib/git-index.mjs", ".github/scripts/lib/git-isolation.mjs", ".github/scripts/lib/program-isolation.mjs", ".github/scripts/lib/programs.mjs", ".github/scripts/policy-collect.mjs", "ROADMAP.md"];
    assert.deepEqual(facts, { head, tracked, modes: Object.fromEntries(tracked.map((f) => [f, "100644 0"])), base: head, tags: ["m0a", "m0b"], baseRoadmap: "# Roadmap\n", stripped: {} });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the policy's facts refuse an index whose path a checkout writes as another file, as the tests read them", () => {
  // The layout of the review of 274's S1: .github/scripts/sub/alias.mjs a link in git's index to
  // ../policy-judge.mjs, which node would load with its imports resolved from sub/, where empty
  // stand-ins wait under sub/lib/. The real collector collects it in a repository of its own, and
  // policy/repo.mjs imported there as every policy test imports it throws, naming the link (the
  // design of S1, plant 1). The control, the same layout with the entry a regular file of mode
  // 100755, imports.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-index-"));
  try {
    for (const [mode, refused] of [["120000", true], ["100755", false]]) {
      const repo = path.join(dir, mode);
      fs.mkdirSync(path.join(repo, ".github", "scripts", "lib"), { recursive: true });
      fs.mkdirSync(path.join(repo, ".github", "scripts", "policy"));
      fs.copyFileSync(path.join(HERE, "policy-collect.mjs"), path.join(repo, ".github", "scripts", "policy-collect.mjs"));
      fs.copyFileSync(path.join(HERE, "policy", "repo.mjs"), path.join(repo, ".github", "scripts", "policy", "repo.mjs"));
      for (const lib of ["build-time-code.mjs", "git-index.mjs", "git-isolation.mjs", "program-isolation.mjs", "programs.mjs"]) fs.copyFileSync(path.join(HERE, "lib", lib), path.join(repo, ".github", "scripts", "lib", lib));
      fs.writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n");
      fs.mkdirSync(path.join(repo, ".github", "scripts", "sub", "lib"), { recursive: true });
      for (const lib of ["programs.mjs", "git-isolation.mjs"]) fs.writeFileSync(path.join(repo, ".github", "scripts", "sub", "lib", lib), "");
      const sh = testGit(repo);
      sh("init", "-q", "-b", "main");
      sh("add", "-A");
      fs.writeFileSync(path.join(dir, "link-text"), "../policy-judge.mjs");
      const blob = sh("hash-object", "-w", path.join(dir, "link-text"));
      sh("update-index", "--add", "--cacheinfo", `${mode},${blob},.github/scripts/sub/alias.mjs`);
      sh("commit", "-q", "-m", "Base");
      assert.match(sh("ls-files", "-s", ".github/scripts/sub/alias.mjs"), new RegExp(`^${mode} `), "the index holds the entry planted");
      const env = Object.fromEntries(Object.entries(GIT_TEST_ENV).filter(([k]) => !k.startsWith("GITHUB_")));
      const collected = spawnSync(process.execPath, [path.join(repo, ".github", "scripts", "policy-collect.mjs")], { cwd: repo, encoding: "utf8", env });
      assert.equal(collected.status, 0, collected.stderr);
      const facts = JSON.parse(fs.readFileSync(path.join(repo, "target", "policy-facts.json"), "utf8"));
      assert.equal(facts.modes[".github/scripts/sub/alias.mjs"], `${mode} 0`, "the collector records the entry's mode");
      const url = pathToFileURL(path.join(repo, ".github", "scripts", "policy", "repo.mjs")).href;
      const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`], { cwd: repo, encoding: "utf8", env });
      if (refused) {
        assert.notEqual(imported.status, 0, "policy/repo.mjs imported facts whose index holds a link");
        assert.match(imported.stderr, /the index holds what the policy cannot read as one file on every checkout: \.github\/scripts\/sub\/alias\.mjs: 120000 0, not a regular file at stage 0/);
      } else assert.equal(imported.status, 0, imported.stderr);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("lib/programs.mjs starts git by the absolute path PATH gives it, never a git of the working directory or of a directory PATH names relatively, and cargo only past the toolchain's checks", () => {
  // On Windows libuv looks for a bare name in the child's working directory before PATH, unless
  // NoDefaultCurrentDirectoryInExePath is set, and on POSIX execvp reads a relative entry of PATH
  // after the change of directory (the verification of cdeee7d5, N3, and of its fix, V1). A git is
  // planted in the repository and in a directory PATH names relatively; the control, a start by the
  // bare name, runs it; lib/programs.mjs's read runs the git PATH holds absolutely and lists the
  // repository's file. And cargo's report is refused before cargo starts where a configuration of
  // cargo's in the tree could name a program (the design review of 274's redesign, F1 and F4).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-programs-"));
  try {
    const lib = path.join(dir, "lib");
    fs.mkdirSync(lib);
    for (const f of ["build-time-code.mjs", "git-isolation.mjs", "program-isolation.mjs", "programs.mjs"]) fs.copyFileSync(path.join(HERE, "lib", f), path.join(lib, f));
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, "plants"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    const sh = testGit(repo);
    sh("init", "-q", "-b", "main");
    sh("add", "a.txt");
    const crate = path.join(dir, "crate");
    fs.mkdirSync(path.join(crate, ".cargo"), { recursive: true });
    fs.writeFileSync(path.join(crate, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.0.0"\n');
    fs.writeFileSync(path.join(crate, ".cargo", "config.toml"), '[build]\nrustc-wrapper = "planted"\n');
    const csh = testGit(crate);
    csh("init", "-q", "-b", "main");
    csh("add", "-A");
    // The plants, written after the last git of the test's own, which would find them too: on
    // Windows node itself, which answers --version with its own; on POSIX a script. Each route is
    // run on its own, with its own control, so that a route the runner does not take fails the
    // control rather than pass on the other's plant (the verification of 274's redesign, L2).
    const windows = process.platform === "win32";
    const planted = windows ? process.version : "planted";
    const plant = (at) => {
      if (windows) {
        const exe = path.join(at, "git.exe");
        try {
          fs.linkSync(process.execPath, exe);
        } catch {
          fs.copyFileSync(process.execPath, exe);
        }
        return exe;
      }
      const script = path.join(at, "git");
      fs.writeFileSync(script, "#!/bin/sh\necho planted\n", { mode: 0o755 });
      return script;
    };
    const pathOf = Object.entries(GIT_TEST_ENV).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
    const base = Object.fromEntries(Object.entries(GIT_TEST_ENV).filter(([k]) => !["PATH", "NODEFAULTCURRENTDIRECTORYINEXEPATH"].includes(k.toUpperCase())));
    const programs = pathToFileURL(path.join(lib, "programs.mjs")).href;
    const code = [
      'import { execFileSync } from "node:child_process";',
      `import { cargoMetadata, lsFiles } from ${JSON.stringify(programs)};`,
      'const control = execFileSync("git", ["--version"], { encoding: "utf8" }).trim();',
      'let refusal = "";',
      `try { cargoMetadata(${JSON.stringify(crate)}); } catch (e) { refusal = e.message; }`,
      "console.log(JSON.stringify({ control, files: lsFiles(process.cwd()), refusal }));",
    ].join("\n");
    const run = (route, entries) => {
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: repo, env: { ...base, PATH: [...entries, pathOf].join(path.delimiter) }, encoding: "utf8" });
      assert.equal(r.status, 0, `${route}: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.control, planted, `${route}: the control, a start by the bare name, does not run the planted git, so the test shows nothing`);
      assert.deepEqual(out.files, ["a.txt"], `${route}: lib/programs.mjs ran the planted git`);
      assert.match(out.refusal, /^cargo metadata does not run here:\n/, "cargoMetadata ran cargo where the toolchain's checks fail");
      assert.match(out.refusal, /\.cargo\/config\.toml: a cargo configuration file in the tree/);
    };
    // The working directory alone: on Windows by the search libuv makes there before PATH, with
    // NoDefaultCurrentDirectoryInExePath removed; on POSIX by PATH's entry ".", the one way execvp
    // looks there.
    const inRepo = plant(repo);
    run("the working directory", windows ? [] : ["."]);
    fs.rmSync(inRepo);
    // A directory PATH names relatively alone, from a working directory that holds no plant.
    plant(path.join(repo, "plants"));
    run("a relative entry of PATH", ["plants"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the collector in a partial clone fetches no missing object, through the program the clone's configuration names to fetch", () => {
  // A blob a partial clone left out is fetched by git when a command needs it, through the program
  // remote.origin.uploadpack names, which a pull request's checkout could set: the collector's git
  // forbids every protocol and every lazy fetch (lib/git-isolation.mjs), so it fails rather than run
  // that program; plain git, the control, runs it (route 18 of the gate classes' design, as its
  // third review reproduced it).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-partial-"));
  try {
    const src = path.join(dir, "src");
    fs.mkdirSync(path.join(src, ".github", "scripts", "lib"), { recursive: true });
    fs.copyFileSync(path.join(HERE, "policy-collect.mjs"), path.join(src, ".github", "scripts", "policy-collect.mjs"));
    for (const lib of ["build-time-code.mjs", "git-index.mjs", "git-isolation.mjs", "program-isolation.mjs", "programs.mjs"]) fs.copyFileSync(path.join(HERE, "lib", lib), path.join(src, ".github", "scripts", "lib", lib));
    fs.writeFileSync(path.join(src, "ROADMAP.md"), "# Old\n");
    const ssh = testGit(src);
    ssh("init", "-q", "-b", "main");
    ssh("add", "-A");
    ssh("commit", "-q", "-m", "Base");
    const base = ssh("rev-parse", "HEAD");
    fs.writeFileSync(path.join(src, "ROADMAP.md"), "# Roadmap\n");
    ssh("commit", "-q", "-am", "Head");
    ssh("config", "uploadpack.allowFilter", "true");
    const clone = path.join(dir, "clone");
    execFileSync("git", ["clone", "-q", "--filter=blob:none", pathToFileURL(src).href, clone], { encoding: "utf8", env: GIT_TEST_ENV });
    const csh = testGit(clone);
    const marker = path.join(dir, "upload-pack-ran");
    const script = path.join(dir, "upload-pack.sh");
    fs.writeFileSync(script, `#!/bin/sh\necho ran >> '${posixPath(marker)}'\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    csh("config", "remote.origin.uploadpack", posixPath(script));
    // The base's ROADMAP.md is the blob the clone left out.
    assert.match(execFileSync("git", ["rev-list", "--objects", "--missing=print", "--all"], { cwd: clone, encoding: "utf8", env: { ...GIT_TEST_ENV, GIT_NO_LAZY_FETCH: "1" } }), /^\?[0-9a-f]+$/m, "the clone holds every blob");
    const event = path.join(dir, "event.json");
    fs.writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base } } }));
    const env = Object.fromEntries(Object.entries(GIT_TEST_ENV).filter(([k]) => !k.startsWith("GITHUB_")));
    const r = spawnSync(process.execPath, [path.join(clone, ".github", "scripts", "policy-collect.mjs")], { cwd: clone, encoding: "utf8", env: { ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event } });
    assert.notEqual(r.status, 0, "the collector read a blob the partial clone left out");
    assert.match(r.stderr, /cat-file blob [0-9a-f]{40}:ROADMAP\.md/, "the collector failed elsewhere than at the blob left out");
    assert.ok(!fs.existsSync(marker), "the collector's git ran the program remote.origin.uploadpack names");
    // The control: plain git fetches the blob, through that program.
    assert.equal(csh("cat-file", "blob", `${base}:ROADMAP.md`), "# Old");
    assert.ok(fs.existsSync(marker), "plain git fetched the missing blob without the program remote.origin.uploadpack names");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the site is published only from a milestone tag on a commit of main", () => {
  // .github/scripts/commit-on-main.sh (the review of 7ba7a5c): a milestone tag on a pull request's
  // head, which main never took, is refused, and so is one on a commit inside a pull request main
  // merged, which never stood as main itself (the re-review of 40bb29a); a tag on main's head, on an
  // older commit of main or on the merge, lightweight or annotated, passes. And .github/scripts/publish-tag.sh, which pages-publish.yml
  // runs before anything of the tag (Norman, 2026-11-17): it checks out a tag on main, and refuses a
  // tag outside main, a name of another shape and none, leaving the checkout where it was.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-on-main-"));
  try {
    const sh = testGit(dir);
    sh("init", "-q", "-b", "main");
    const commit = (text) => {
      fs.writeFileSync(path.join(dir, "a"), text);
      sh("add", "-A");
      sh("commit", "-q", "-m", text.trim());
      return sh("rev-parse", "HEAD");
    };
    const older = commit("one\n");
    const head = commit("two\n");
    sh("checkout", "-q", "-b", "pull-request");
    const unmerged = commit("three\n");
    sh("checkout", "-q", "main");
    // A pull request main merged, as the merge queue merges one: a merge commit whose first parent is
    // main's head, and whose second is the pull request's own commit.
    sh("checkout", "-q", "-b", "merged", head);
    const inner = commit("inner\n");
    sh("checkout", "-q", "main");
    sh("merge", "-q", "--no-ff", "-m", "Merge pull request #1 from merged", "merged");
    const merge = sh("rev-parse", "HEAD");
    sh("tag", "m2", inner);
    sh("tag", "m3", merge);
    sh("tag", "m1", head);
    sh("tag", "-a", "-m", "m0", "m0", older);
    sh("tag", "m9", unmerged);
    const script = posixPath(path.join(HERE, "commit-on-main.sh"));
    const run = (...args) => spawnSync(bashPath(), [script, ...args], { cwd: dir, encoding: "utf8", env: GIT_TEST_ENV, timeout: 30000 });
    // Without origin/main there is nothing to check against: refused, never passed.
    const none = run("m1");
    assert.equal(none.status, 1, `${none.stdout}${none.stderr}`);
    assert.match(none.stdout, /no origin\/main/);
    sh("update-ref", "refs/remotes/origin/main", merge);
    for (const tag of ["m1", "m0", "m3", head, older, merge]) {
      const r = run(tag);
      assert.equal(r.status, 0, `${tag}: ${r.stdout}${r.stderr}`);
    }
    for (const tag of ["m2", inner, "m9", unmerged]) {
      const r = run(tag);
      assert.equal(r.status, 1, `${tag}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /^::error::.* is no commit of main's own history/m, tag);
    }
    // A name of no commit, and no argument at all.
    assert.equal(run("m404").status, 1);
    assert.equal(run().status, 2);
    assert.equal(run("").status, 2);
    // publish-tag.sh, run as the workflow runs it: from the repository's root, with the scripts at
    // their paths there, and the tag in TAG alone.
    fs.mkdirSync(path.join(dir, ".github", "scripts"), { recursive: true });
    for (const s of ["commit-on-main.sh", "publish-tag.sh"]) fs.copyFileSync(path.join(HERE, s), path.join(dir, ".github", "scripts", s));
    const publish = (tag) => {
      const env = { ...GIT_TEST_ENV };
      if (tag !== undefined) env.TAG = tag;
      return spawnSync(bashPath(), [".github/scripts/publish-tag.sh"], { cwd: dir, encoding: "utf8", env, timeout: 30000 });
    };
    for (const [tag, at] of [
      ["m1", head],
      ["m0", older],
    ]) {
      const r = publish(tag);
      assert.equal(r.status, 0, `${tag}: ${r.stdout}${r.stderr}`);
      assert.equal(sh("rev-parse", "HEAD"), at, `${tag} is not what is checked out`);
    }
    const before = sh("rev-parse", "HEAD");
    for (const [tag, refusal] of [
      ["m9", /is no commit of main's own history/],
      ["m2", /is no commit of main's own history/],
      ["m404", /names no commit/],
      ["m1; touch pwned", /no milestone's name/],
      ["$(touch pwned)", /no milestone's name/],
      ["main", /no milestone's name/],
      ["refs/tags/m1", /no milestone's name/],
      ["m1\n", /no milestone's name/],
      ["", /no milestone's name/],
      [undefined, /no milestone's name/],
    ]) {
      const r = publish(tag);
      assert.equal(r.status, 1, `${JSON.stringify(tag)}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, refusal, JSON.stringify(tag));
      assert.equal(sh("rev-parse", "HEAD"), before, `${JSON.stringify(tag)} moved the checkout`);
    }
    assert.ok(!fs.existsSync(path.join(dir, "pwned")), "a tag's name ran as a command");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the nightly alarm's CLI keeps one issue through GitHub's API, whatever the details' calls answer", async () => {
  // A stand-in for GitHub's API at GITHUB_API_URL: the repository's issues, a hundred others ahead
  // of the alarm's so that it lies on the second page; the run's jobs, the alarm's own still
  // running; a job's log, behind a redirect to its storage; and the nightlies' latest scheduled
  // runs. `mode` makes the jobs' listing answer 502, or a log stall, as the review of 4ae3c27 had
  // them, and `faults` the next listings of the issues stall or answer 502, one each; `latest` gives
  // each nightly's scheduled runs, newest first, each with its conclusion and its count of jobs.
  const FUZZ = ".github/workflows/fuzz-nightly.yml";
  const MUTANTS = ".github/workflows/mutants-full.yml";
  const fresh = () => ({ issues: Array.from({ length: 100 }, (_, k) => ({ number: k + 1, title: `Another issue ${k + 1}`, body: "", state: "open", user: { login: "github-actions[bot]" } })), comments: [], calls: [], blobAuth: [], next: 101 });
  let state = fresh();
  const mode = { jobs: "ok", logs: "ok", faults: [] };
  const latest = new Map();
  const jobsOf = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    let chunks = "";
    req.on("data", (c) => (chunks += c));
    req.on("end", () => {
      state.calls.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization ?? null });
      const body = chunks ? JSON.parse(chunks) : null;
      const issue = /^\/repos\/o\/r\/issues\/(\d+)(\/comments)?$/.exec(url.pathname);
      const runs = /^\/repos\/o\/r\/actions\/workflows\/([\w.-]+)\/runs$/.exec(url.pathname);
      if (url.pathname === "/blob/1") {
        state.blobAuth.push(req.headers.authorization ?? null);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("2026-11-21T00:00:00.0Z Fuzzing...\n2026-11-21T00:01:00.0Z ##[error]the interpreter and native code disagree\n");
      } else if (req.method === "GET" && url.pathname === "/repos/o/r/issues" && mode.faults.length > 0) {
        if (mode.faults.shift() === "502") send(502, { message: "Bad Gateway" });
        // else no answer, ever
      } else if (req.method === "GET" && url.pathname === "/repos/o/r/issues") {
        const page = Number(url.searchParams.get("page"));
        const per = Number(url.searchParams.get("per_page"));
        const open = url.searchParams.get("state") === "open" ? state.issues.filter((i) => i.state === "open") : [];
        send(200, open.slice((page - 1) * per, page * per));
      } else if (req.method === "POST" && url.pathname === "/repos/o/r/issues") {
        const i = { number: state.next++, title: body.title, body: body.body, labels: body.labels, assignees: body.assignees, state: "open", user: { login: "github-actions[bot]" } };
        state.issues.push(i);
        send(201, i);
      } else if (issue && issue[2] && req.method === "POST") {
        state.comments.push({ n: Number(issue[1]), body: body.body });
        send(201, { id: state.comments.length });
      } else if (issue && !issue[2] && req.method === "PATCH") {
        state.issues.find((i) => i.number === Number(issue[1])).state = body.state;
        send(200, {});
      } else if (url.pathname === "/repos/o/r/actions/runs/77/jobs") {
        if (mode.jobs === "502") send(502, { message: "Bad Gateway" });
        else send(200, { jobs: [{ id: 1, name: "Fuzz, nightly", status: "completed", conclusion: "failure" }, { id: 2, name: "Nightly alarm (Fuzz)", status: "in_progress", conclusion: null }] });
      } else if (/^\/repos\/o\/r\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
        send(200, { total_count: jobsOf.get(Number(url.pathname.split("/")[6])) ?? 1, jobs: [] });
      } else if (url.pathname === "/repos/o/r/actions/jobs/1/logs") {
        if (mode.logs === "stall") return; // no answer, ever
        send(302, undefined, { location: `http://127.0.0.1:${server.address().port}/blob/1` });
      } else if (runs) {
        const file = `.github/workflows/${runs[1]}`;
        const listed = latest.get(file) ?? [{ id: 500, created_at: new Date().toISOString(), conclusion: null }];
        send(200, { workflow_runs: listed.slice(0, Number(url.searchParams.get("per_page"))) });
      } else send(404, { message: "Not Found" });
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GITHUB_") && !k.startsWith("ALARM_")));
    const alarm = (results, extra = {}) =>
      new Promise((done) => {
        const child = spawn(process.execPath, [path.join(HERE, "nightly-alarm.mjs")], {
          env: {
            ...env,
            GITHUB_TOKEN: "the-token",
            RESULTS: JSON.stringify(results),
            GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
            GITHUB_REPOSITORY: "o/r",
            GITHUB_RUN_ID: "77",
            GITHUB_SERVER_URL: "https://github.example",
            GITHUB_SHA: "c".repeat(40),
            GITHUB_WORKFLOW: "Fuzz, nightly",
            GITHUB_WORKFLOW_REF: `o/r/${FUZZ}@refs/heads/main`,
            ALARM_TIMEOUT_MS: "500",
            ALARM_BACKOFF_MS: "10",
            ...extra,
          },
        });
        let out = "";
        // An alarm that never ends fails here, rather than hold the suite.
        const limit = setTimeout(() => child.kill(), 30000);
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        child.on("close", (status) => {
          clearTimeout(limit);
          done({ status, out });
        });
      });
    const failed = { fuzz: { result: "failure", outputs: {} } };
    const alarms = () => state.issues.filter((i) => i.title.startsWith("Nightly: "));
    // A failing night: the issue first, from the run's own results, then the details.
    const first = await alarm(failed);
    assert.equal(first.status, 0, first.out);
    assert.deepEqual(alarms().map((i) => [i.number, i.title, i.labels, i.assignees, i.state]), [[101, "Nightly: Fuzz, nightly failing", ["nightly"], ["Dancraft3746"], "open"]]);
    assert.ok(alarms()[0].body.startsWith(`<!-- nightly-alarm: ${FUZZ} -->\n`), alarms()[0].body);
    assert.match(alarms()[0].body, /https:\/\/github\.example\/o\/r\/actions\/runs\/77 failed/);
    assert.match(alarms()[0].body, /- `fuzz`: failure/);
    const details = state.comments.find((c) => c.n === 101);
    assert.ok(details && /\*\*Fuzz, nightly\*\*: failure/.test(details.body) && /the interpreter and native code disagree/.test(details.body), JSON.stringify(state.comments));
    assert.ok(!state.comments.some((c) => c.body.includes("Nightly alarm (Fuzz)")), "the alarm's own running job is counted failing");
    // Every open issue is read, and which is the alarm's is the CLI's to tell, not the server's.
    assert.ok(state.calls.filter((c) => c.path === "/repos/o/r/issues" && c.method === "GET").every((c) => !c.query.includes("creator")), "the issues are read through a filter of the server's");
    const second = await alarm(failed);
    assert.equal(second.status, 0, second.out);
    assert.equal(alarms().length, 1, "a later failure opened a second issue");
    const green = await alarm({ fuzz: { result: "success", outputs: {} } });
    assert.equal(green.status, 0, green.out);
    assert.equal(alarms()[0].state, "closed");
    assert.equal(state.comments.at(-1).body, `Green again at ${"c".repeat(40)}: https://github.example/o/r/actions/runs/77`);
    assert.equal(state.issues.filter((i) => i.state === "open").length, 100, "the alarm closed another issue");
    assert.ok(state.calls.filter((c) => c.path !== "/blob/1").every((c) => c.auth === "Bearer the-token"), JSON.stringify(state.calls));
    assert.ok(state.blobAuth.length > 0 && state.blobAuth.every((a) => a === null), "the log's storage was handed the token");
    // The jobs' listing answers 502, every try: the issue is opened all the same.
    state = fresh();
    mode.jobs = "502";
    const bad = await alarm(failed);
    assert.equal(bad.status, 0, bad.out);
    assert.equal(alarms().length, 1, "a 502 on the jobs' listing left the night without an issue");
    assert.match(bad.out, /::warning::nightly-alarm: the details of the run could not be added/);
    mode.jobs = "ok";
    // A log that never answers: the alarm ends within its limits, the issue opened and the details
    // added without that log's lines.
    state = fresh();
    mode.logs = "stall";
    const started = Date.now();
    const stalled = await alarm(failed);
    assert.equal(stalled.status, 0, stalled.out);
    assert.ok(Date.now() - started < 20000, `a stalled log held the alarm ${Date.now() - started} ms`);
    assert.equal(alarms().length, 1);
    assert.ok(state.comments.some((c) => c.body.includes("(no error line in its log)")), JSON.stringify(state.comments));
    mode.logs = "ok";
    // The issues' listing stalls once, then answers 502 once: each call is tried again, within its time.
    state = fresh();
    mode.faults = ["stall", "502"];
    const shaky = await alarm(failed);
    assert.equal(shaky.status, 0, shaky.out);
    assert.equal(alarms().length, 1, "a call that stalled or answered 502 once left the night without an issue");
    assert.deepEqual(mode.faults, []);
    // A nightly that has not run: the weekly's latest scheduled run is an hour-old startup_failure,
    // and the one before it started no job, behind which it last ran 200 hours ago; it opens its own
    // issue (the review of d15fe30). The jobs of the startup_failure are not asked for.
    state = fresh();
    const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
    const lastRan = hoursAgo(200);
    latest.set(MUTANTS, [
      { id: 901, created_at: hoursAgo(1), conclusion: "startup_failure" },
      { id: 902, created_at: hoursAgo(25), conclusion: "failure" },
      { id: 903, created_at: lastRan, conclusion: "success" },
    ]);
    jobsOf.set(902, 0);
    const ran = await alarm({ fuzz: { result: "success", outputs: {} } });
    assert.equal(ran.status, 0, ran.out);
    assert.deepEqual(alarms().map((i) => [i.title, i.body.split("\n")[0]]), [["Nightly: mutants-full.yml has not run", `<!-- nightly-alarm: ${MUTANTS} -->`]]);
    assert.ok(alarms()[0].body.includes(`its last scheduled run that started a job was at ${lastRan}`), alarms()[0].body);
    assert.ok(!state.calls.some((c) => c.path === "/repos/o/r/actions/runs/901/jobs"), "the jobs of a startup_failure were asked for");
    latest.clear();
    jobsOf.clear();
    // Without its variables, or for a workflow it does not know, it fails rather than say nothing.
    const bare = await new Promise((done) => {
      const child = spawn(process.execPath, [path.join(HERE, "nightly-alarm.mjs")], { env });
      child.on("close", (status) => done(status));
    });
    assert.equal(bare, 1);
    assert.equal((await alarm(failed, { GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/heads/main" })).status, 1);
  } finally {
    server.close();
  }
});

check("the fuzz summary stays under GitHub's limit for a step's summary, reads bytes as bytes, and says what it cut", () => {
  // .github/scripts/fuzz-summary.mjs, as both fuzz workflows run it: a small failure shown whole; the
  // nightly's minimized input of 2026-11-21, 3 MB on one line, which a cap of 40 lines let through
  // and which aborted the summary; inputs that end where a character would be cut, or hold a NUL, a
  // control byte or a byte of no character (the review of 4ae3c27); and so many failures that the
  // whole must stop early.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-fuzz-summary-"));
  try {
    const out = path.join(dir, "fuzz-out");
    fs.mkdirSync(out);
    const put = (name, text, input) => {
      fs.writeFileSync(path.join(out, `${name}.found`), text);
      fs.writeFileSync(path.join(out, `${name}.mn`), input);
    };
    fs.writeFileSync(path.join(out, "summary.txt"), "runs: 1234\nfailures: 306\n");
    // A text file beside the records, sorted first, is no failure: a record is `<name>.found`.
    fs.writeFileSync(path.join(out, "00notes.txt"), "not a record\n");
    put("0small", "a crash of mn check\n", "fn main() -> i32 {\n  0\n}\n");
    const big = 3 * 1024 * 1024;
    put("1big", "the interpreter and native code disagree\n", "x".repeat(big));
    put("2utf8", "a cut inside a character\n", Buffer.concat([Buffer.from("x".repeat(4095)), Buffer.from([0xc3, 0xa9])]));
    put("3nul", "a NUL\n", Buffer.from("ab\0cd\n"));
    put("4bytes", "a byte of no character, and a control byte\n", Buffer.from([0x61, 0xff, 0x62, 0x1b, 0x63, 0x0a]));
    put("5tildes", "tildes\n", "~~~~~~~~\nafter\n");
    // Characters of three bytes each: a cap counted in characters would let this grow three times.
    for (let k = 0; k < 300; k++) put(`f${String(k).padStart(3, "0")}`, `failure ${k}\n`, `${"\u20ac".repeat(33)}\n`.repeat(60));
    const summary = (...args) => spawnSync(process.execPath, [path.join(HERE, "fuzz-summary.mjs"), ...args], { maxBuffer: 16 * 1024 * 1024, timeout: 60000 });
    const r = summary(out, "mn fuzz --seed 1", "0");
    assert.equal(r.status, 0, String(r.stderr));
    const bytes = r.stdout.length;
    const text = r.stdout.toString("utf8");
    assert.ok(bytes < 600 * 1024, `the summary is ${bytes} bytes, past its own cap and one part (GitHub's is 1024k)`);
    assert.ok(text.startsWith("## mn fuzz --seed 1\n~~~~~~~~text\nruns: 1234\nfailures: 306\n~~~~~~~~\n"), text.slice(0, 200));
    assert.ok(!text.includes("00notes.txt") && !text.includes("### summary"), "a file that is no record was shown as a failure");
    assert.ok(text.includes("### 0small.found\n~~~~~~~~text\na crash of mn check\n~~~~~~~~\nminimized input:\n~~~~~~~~text\nfn main() -> i32 {\n  0\n}\n~~~~~~~~\n"), "the small failure is not shown whole, or is said to be cut");
    assert.ok(text.includes(`--- cut here: ${big - 4096} of its ${big} bytes are past 40 lines or 4096 bytes, and in the run's artifact`), "the 3 MB input's cut is not said");
    // A character the cap would split is left out whole, and its two bytes counted.
    assert.ok(text.includes(`${"x".repeat(4095)}\n--- cut here: 2 of its 4097 bytes`), "a character was split at the cut, or its bytes miscounted");
    assert.ok(!r.stdout.includes(Buffer.from([0x78, 0xc3, 0x0a])), "half a character was shown");
    // A NUL, a control byte and a byte of no character, each shown escaped and counted.
    assert.ok(text.includes("minimized input:\n~~~~~~~~text\nab\\x00cd\n~~~~~~~~\n"), "a NUL was dropped, or counted wrong");
    assert.ok(text.includes("minimized input:\n~~~~~~~~text\na\\xffb\\x1bc\n~~~~~~~~\n"), "a byte of no character or a control byte was shown raw");
    // A line of tildes cannot close the fence it stands in.
    assert.ok(text.includes("~~~~~~~~~text\n~~~~~~~~\nafter\n~~~~~~~~~\n"), "a line of the input closed its fence");
    assert.ok(text.includes("--- cut here: 2000 of its 6000 bytes are past 40 lines or 4096 bytes"), "a cut by lines is not said");
    const more = /--- (\d+) more failures are not shown here/.exec(text);
    assert.ok(more && Number(more[1]) > 0 && Number(more[1]) < 300, `the failures left out are not counted: ${more?.[0]}`);
    // The status is the nightly's alone, which reads it; without two arguments or with four it fails, and
    // without a summary it says so, with the status where it has one.
    assert.deepEqual(summary(out, "mn fuzz --seed 1").stdout, r.stdout);
    for (const args of [[], [out], [out, "t", "0", "x"]]) assert.equal(summary(...args).status, 2, args.join(" "));
    fs.rmSync(path.join(out, "summary.txt"));
    assert.match(summary(out, "t", "101").stdout.toString("utf8"), /no summary: mn fuzz exited with 101\n/);
    assert.match(summary(out, "t").stdout.toString("utf8"), /no summary: mn fuzz wrote none\n/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the floors and the summaries of generated.yml, fuzz.yml and mir-mutants.yml refuse a run that did too little, and say what one did", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-floors-"));
  try {
    const at = (name) => path.join(dir, name);
    const write = (name, text) => {
      fs.writeFileSync(at(name), text);
      return at(name);
    };
    const run = (script, args, env = {}) => {
      const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 30000 });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    // generated-floor.mjs over the comparison's output, for the programs asked for: its status, and what it
    // adds to the run's summary.
    const counts = (accepted, calls) => `running 1 test\nseeds 0 ..= 399\n400 programs, ${accepted} pass every check\n${calls} calls compared on three paths\nok\n`;
    const floor = (text, asked) => {
      const summary = write("step.md", "");
      const env = { GITHUB_STEP_SUMMARY: summary };
      if (asked !== undefined) env.GATE_IN_PROGRAMS = asked;
      return { ...run("generated-floor.mjs", [write("generated.txt", text)], env), summary: fs.readFileSync(summary, "utf8") };
    };
    const enough = floor(counts(300, 9), "400");
    assert.deepEqual([enough.status, enough.summary], [0, "Seeds 0 ..= 399\nPrograms that pass every check: 300, floor 300; calls compared: 9\n"], enough.out + enough.err);
    for (const [what, text, asked, says] of [
      ["fewer than three in four programs", counts(299, 9), "400", /^::error::299 programs passed every check and 9 calls were compared, below the floor of 300 programs$/m],
      ["no call compared", counts(400, 0), "400", /^::error::400 programs passed every check and 0 calls/m],
      ["no output", "", "400", /^::error::no programs passed every check and no calls/m],
      ["no count of programs", counts(400, 9).replace(/^400 programs.*\n/m, ""), "400", /^::error::no programs passed/m],
      ["no count of calls", counts(400, 9).replace(/^9 calls.*\n/m, ""), "400", /and no calls were compared/],
      ["two counts of programs", counts(400, 9) + counts(400, 9), "400", /^::error::no programs passed every check and no calls/m],
      ["a count that does not start its line", counts(400, 9).replace("400 programs", "x 400 programs"), "400", /^::error::no programs passed/m],
      ...[undefined, "", "0", "x", "-1", "1.5", "400 ", "1e2", "0x10"].map((asked) => [`${JSON.stringify(asked)} programs asked for`, counts(400, 9), asked, /^::error::GATE_IN_PROGRAMS is ".*", not how many programs were asked for$/m]),
    ]) {
      const r = floor(text, asked);
      assert.equal(r.status, 1, `the floor passes ${what}: ${r.out}`);
      assert.match(r.out, says, what);
    }
    assert.notEqual(run("generated-floor.mjs", [at("gone.txt")], { GATE_IN_PROGRAMS: "400", GITHUB_STEP_SUMMARY: at("step.md") }).status, 0);
    for (const args of [[], [at("generated.txt"), "x"]]) assert.equal(run("generated-floor.mjs", args, { GATE_IN_PROGRAMS: "400" }).status, 2);

    // generated-summary.mjs: the lines that count, of each file that is there.
    write("generated.txt", counts(300, 9));
    const both = run("generated-summary.mjs", [at("generated.txt"), at("gone.txt")]);
    assert.deepEqual([both.status, both.out], [0, "## generated\n```text\nseeds 0 ..= 399\n400 programs, 300 pass every check\n9 calls compared on three paths\n```\n"], both.err);

    // fuzz-floor.mjs over the campaign's summary.
    const cases = (text) => run("fuzz-floor.mjs", [write("summary.txt", text)]);
    assert.deepEqual([cases("seed: 1\nruns: 12\nfailures: 0\n").status, cases("runs: 12\n").out], [0, "mn fuzz ran 12 cases\n"]);
    for (const text of ["", "runs: 0\n", "runs: 00\n", "runs: x\n", "runs:\n", "reruns: 12\n", "runs: 12\nruns: 12\n"]) assert.equal(cases(text).status, 1, `the floor passes ${JSON.stringify(text)}`);
    assert.equal(run("fuzz-floor.mjs", [at("gone.txt")]).status, 1);
    for (const args of [[], [at("summary.txt"), "x"]]) assert.equal(run("fuzz-floor.mjs", args).status, 2);

    // mir-mutants-summary.mjs: the gate's report from its first line, the survivors counted alone.
    const gate = run("mir-mutants-summary.mjs", [write("gate.txt", "   Compiling mn\nMIR mutation gate on 3 programs\n  survives: a\n  survives: b\nkilled 7 of 9\n")]);
    assert.deepEqual([gate.status, gate.out], [0, "## MIR mutation gate on lowered code\n\n```text\nMIR mutation gate on 3 programs\nkilled 7 of 9\n```\n\nSurvivors of the agent programs, reported: 2 (in the uploaded log)\n"]);
    for (const file of [write("empty.txt", ""), at("gone.txt")]) assert.match(run("mir-mutants-summary.mjs", [file]).out, /^The gate printed nothing\.$/m);
    for (const args of [[], [at("gate.txt"), "x"]]) assert.equal(run("mir-mutants-summary.mjs", args).status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("mutants-floor.mjs plan writes each shard's names and exact regexes and the plan's outputs, and assigned holds a shard to its names", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutants-plan-"));
  try {
    const m = (name) => ({ name, file: "compiler/a/src/lib.rs", function: null, span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } });
    const write = (file, value) => fs.writeFileSync(path.join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
    const floor = (...args) => spawnSync(process.execPath, [path.join(ROOT, ".github/scripts/mutants-floor.mjs"), ...args], { cwd: dir, encoding: "utf8", timeout: 30000 });
    // Five mutants, one of them around a deleted line, at 10770 s each with the build's 30: one
    // shard of three hours each, so five shards.
    write("diff.json", [m("a.rs:1:1: replace f -> bool with true"), m("a.rs:2:1: replace g with ()"), m("a.rs:3:1: delete ! in h"), m("a.rs:4:1: replace i -> u8 with 0")]);
    write("deleted.json", [m("a.rs:3:1: delete ! in h"), m("a.rs:9:1: replace j (x|y) with ()")]);
    const out = floor("plan", "diff.json", "deleted.json", "10770", "plan");
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, "reason=sharded\ncount=5\nshards=[0,1,2,3,4]\nneeded=5\n");
    const shard = (k, ext) => fs.readFileSync(path.join(dir, "plan", `shard-${k}.${ext}`), "utf8");
    assert.deepEqual(JSON.parse(shard(4, "json")), ["a.rs:9:1: replace j (x|y) with ()"]);
    assert.equal(shard(4, "re"), "^a\\.rs:9:1: replace j \\(x\\|y\\) with \\(\\)$\n", "the regex matches the one name exactly");
    assert.match(fs.readFileSync(path.join(dir, "plan", "summary.md"), "utf8"), /5 mutants at 10770 s of tests and 30 s of build each need 5 shard\(s\)/);
    // A plan into a directory that already holds files, which a shard could read as its own, fails
    // when it reads its shards back; so does one where a mutant alone outlasts a shard's time,
    // leaving a shard empty.
    assert.equal(floor("plan", "diff.json", "deleted.json", "10770", "plan").status, 1, "a plan into a directory of files passes");
    const long = floor("plan", "diff.json", "deleted.json", "11000", "long");
    assert.equal(long.stdout, "reason=too-large\ncount=0\nshards=[]\nneeded=6\n");
    assert.match(fs.readFileSync(path.join(dir, "long", "summary.md"), "utf8"), /more than the run has names/);
    // Nothing to mutate, a run past sixteen shards, and a time that is no count.
    write("none.json", "");
    assert.equal(floor("plan", "none.json", "none.json", "100", "empty").stdout, "reason=no-mutants\ncount=0\nshards=[]\nneeded=0\n");
    const big = floor("plan", "diff.json", "deleted.json", "200000", "big");
    assert.equal(big.stdout, "reason=too-large\ncount=0\nshards=[]\nneeded=93\n");
    assert.match(fs.readFileSync(path.join(dir, "big", "summary.md"), "utf8"), /more than the 16 a run takes: split the pull request/);
    for (const seconds of ["", "0", "1.5", "-3", "60 "]) assert.equal(floor("plan", "diff.json", "deleted.json", seconds, "x").status, 1, `a baseline of '${seconds}' seconds passes`);
    // assigned: against cargo-mutants' list for the shard, and against its run's outcomes.
    write("dealt.json", ["x", "y", "y"]);
    write("listed.json", [m("y"), m("x"), m("y")]);
    // Nothing at all when the names agree, not a line feed alone: a file of the output holds a
    // line only for a finding (the review of 560ccd9).
    assert.equal(floor("assigned", "dealt.json", "listed.json").stdout, "");
    write("short.json", [m("x"), m("y")]);
    assert.equal(floor("assigned", "dealt.json", "short.json").stdout, "y: dealt 1 more time(s) than it ran\n");
    fs.mkdirSync(path.join(dir, "out"));
    const outcome = (name) => ({ scenario: { Mutant: { name } }, summary: "CaughtMutant" });
    write("out/outcomes.json", { outcomes: [{ scenario: "Baseline", summary: "Success" }, outcome("x"), outcome("y"), outcome("y"), outcome("z")] });
    assert.equal(floor("assigned", "dealt.json", "out").stdout, "z: ran 1 more time(s) than it was dealt\n");
    write("out/outcomes.json", { outcomes: [outcome("x"), { scenario: { Mutant: {} } }] });
    assert.equal(floor("assigned", "dealt.json", "out").status, 1, "an outcome that names no mutant passes");
    write("bad.json", { x: 1 });
    assert.equal(floor("assigned", "bad.json", "listed.json").status, 1, "a shard's file that is no list of names passes");
    fs.rmSync(path.join(dir, "out", "outcomes.json"));
    assert.equal(floor("assigned", "dealt.json", "out").status, 1, "a run that wrote no outcomes passes");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("Mutants in the diff passes only when the plan succeeded and every shard it made passed, or it found nothing to mutate", () => {
  // The aggregate's script, as mutants.yml runs it, over the results its plan and shards can give.
  const job = parseYaml(read(`${WORKFLOWS}/mutants.yml`)).jobs.aggregate;
  const step = job.steps[0];
  const names = Object.keys(step.env).sort();
  assert.deepEqual(names, ["COUNT", "EVENT", "LIST", "NEEDED", "PLAN", "REASON", "RUN", "SHARDS"], "the aggregate reads other values than this test gives it");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutants-aggregate-"));
  try {
    const summary = path.join(dir, "summary.md");
    const run = (values) => {
      const env = { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary.replace(/\\/g, "/"), EVENT: "pull_request", PLAN: "success", RUN: "true", REASON: "sharded", COUNT: "3", LIST: "[0,1,2]", NEEDED: "3", SHARDS: "success", ...values };
      const r = spawnSync(bashPath(), ["-e", "-c", step.run], { encoding: "utf8", env, timeout: 30000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const passes = [
      [{}, "every one of the plan's 3 shards passed"],
      [{ COUNT: "1", LIST: "[0]", NEEDED: "1" }, "every one of the plan's 1 shards passed"],
      [{ REASON: "no-mutants", COUNT: "0", LIST: "[]", NEEDED: "0", SHARDS: "skipped" }, "the diff changes no line where a mutant lies"],
      [{ RUN: "false", REASON: "", COUNT: "", LIST: "", NEEDED: "", SHARDS: "skipped" }, "the change touches no path the instrument watches"],
      [{ EVENT: "merge_group", RUN: "false", REASON: "", COUNT: "", LIST: "", NEEDED: "", SHARDS: "skipped" }, "not again in the merge queue"],
    ];
    for (const [values, said] of passes) {
      const r = run(values);
      assert.equal(r.status, 0, `${JSON.stringify(values)} fails: ${r.out}`);
      assert.ok(r.out.includes(`::notice::Mutants in the diff: `) && r.out.includes(said), `${JSON.stringify(values)} passes without saying why: ${r.out}`);
    }
    const fails = [
      [{ PLAN: "failure" }, "the plan failed"],
      [{ PLAN: "cancelled" }, "the plan was cancelled"],
      [{ PLAN: "skipped" }, "the plan was skipped"],
      [{ PLAN: "failure", RUN: "false", SHARDS: "skipped" }, "the plan failed after its watch said no"],
      [{ RUN: "" }, "the watch decided nothing"],
      [{ RUN: "maybe" }, "the watch decided neither"],
      [{ RUN: "false", SHARDS: "success" }, "the shards ran though the watch said no"],
      [{ SHARDS: "failure" }, "a shard failed"],
      [{ SHARDS: "cancelled" }, "a shard was cancelled"],
      [{ SHARDS: "skipped" }, "the shards were skipped though the plan made some"],
      [{ SHARDS: "" }, "the shards gave no result"],
      [{ COUNT: "0", LIST: "[]" }, "shards made and none counted"],
      [{ COUNT: "" }, "no count"],
      [{ COUNT: "3x" }, "a count that is no number"],
      [{ NEEDED: "" }, "no count of shards needed"],
      [{ LIST: "[0,1]" }, "fewer shards than counted"],
      [{ LIST: "[0,1,2,3]" }, "more shards than counted"],
      [{ REASON: "no-mutants", COUNT: "2", SHARDS: "skipped" }, "nothing to mutate, with shards counted"],
      [{ REASON: "no-mutants", COUNT: "0", LIST: "[]", SHARDS: "success" }, "nothing to mutate, with shards run"],
      [{ REASON: "too-large", COUNT: "0", LIST: "[]", NEEDED: "20", SHARDS: "skipped" }, "a run past sixteen shards"],
      [{ REASON: "", COUNT: "0", LIST: "[]", SHARDS: "skipped" }, "a count of 0 with no reason"],
      [{ REASON: "unwatched", COUNT: "0", LIST: "[]", SHARDS: "skipped" }, "a reason the plan does not give"],
    ];
    for (const [values, what] of fails) {
      const r = run(values);
      assert.equal(r.status, 1, `${what} passes: ${r.out}`);
      assert.match(r.out, /^::error::Mutants in the diff: /m, `${what} fails without saying why`);
    }
    assert.match(run({ REASON: "too-large", COUNT: "0", LIST: "[]", NEEDED: "20", SHARDS: "skipped" }).out, /need 20 shards .* split the pull request/);
    // An output the plan gave otherwise is named, never echoed into a workflow command.
    for (const values of [{ REASON: "x\n::warning::planted" }, { RUN: "x\n::warning::planted" }, { COUNT: "1\n::warning::planted" }, { SHARDS: "x\n::warning::planted" }]) {
      const r = run(values);
      assert.equal(r.status, 1);
      assert.doesNotMatch(r.out, /^::warning::/m, `${JSON.stringify(values)} reaches the log as a command`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the body CLI gives the verdict the Commits check gives, on the same pull request's text", async () => {
  // A session runs .github/scripts/commits-body.mjs on a pull request's text before it sends it
  // (the escape pull-request-body-unchecked-locally: #213's body quoted Norman's words in Chinese,
  // which only the required check on GitHub found). It must refuse exactly what the Commits job
  // refuses, line for line: both read the text through bodyProblems in lib/commits.mjs. The CLI
  // reads it as a Markdown draft with its title, or as the JSON request a session sends (the review
  // of 5264a01), and the job from the API, as the pull request stands.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-commits-body-"));
  const current = { title: "", body: "" };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const body =
      url.pathname === "/repos/o/r/actions/runs"
        ? { workflow_runs: [{ created_at: "2026-11-22T10:00:00Z" }] }
        : url.pathname === "/repos/o/r/pulls/7"
          ? { number: 7, title: current.title, body: current.body, user: { login: "menteion-agent[bot]" } }
          : url.pathname.startsWith("/repos/o/r/issues/7/")
            ? []
            : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const sh = testGit(dir);
    sh("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a"), "a\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "Base");
    const base = sh("rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "a"), "b\n");
    sh("commit", "-q", "-am", "Change a");
    const head = sh("rev-parse", "HEAD");
    const env = Object.fromEntries(Object.entries(GIT_TEST_ENV).filter(([k]) => !k.startsWith("GITHUB_")));
    const event = path.join(dir, "event.json");
    fs.writeFileSync(event, JSON.stringify({ action: "edited", pull_request: { number: 7, base: { sha: base }, head: { sha: head }, user: { login: "menteion-agent[bot]" } } }));
    const job = (title, body) =>
      new Promise((done) => {
        Object.assign(current, { title, body });
        const child = spawn(process.execPath, [path.join(HERE, "commits.mjs")], {
          cwd: dir,
          env: { ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_TOKEN: "t" },
        });
        let stdout = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.on("close", (status) => done({ status, said: stdout.split("\n").filter((l) => l.startsWith("::error::the pull request's")).map((l) => l.slice("::error::".length)) }));
      });
    const local = (title, body) => {
      const file = path.join(dir, "body.md");
      fs.writeFileSync(file, body);
      const r = spawnSync(process.execPath, [path.join(HERE, "commits-body.mjs"), file, "--title", title], { encoding: "utf8", timeout: 30000 });
      return { status: r.status, said: r.stdout.split("\n").filter((l) => l.startsWith("the pull request's")) };
    };
    const request = (title, body) => {
      const file = path.join(dir, "request.json");
      fs.writeFileSync(file, `\uFEFF${JSON.stringify({ title, body, head: "h", base: "main" })}`);
      const r = spawnSync(process.execPath, [path.join(HERE, "commits-body.mjs"), file], { encoding: "utf8", timeout: 30000 });
      return { status: r.status, said: r.stdout.split("\n").filter((l) => l.startsWith("the pull request's")) };
    };
    const han = String.fromCodePoint(0x4e2d, 0x6587);
    const cases = [
      ["T", "Root cause: x.\nRemoved at the root: y."],
      ["T", "Root cause: x.\nNot removable at the root: y.\nGuard: policy check \"z\""],
      ["T", "Not a fix: a brief."],
      ["T", "A summary, and no declaration."],
      ["T", "Root cause: x\nRemoved at the root: y\nNot a fix: z"],
      ["T", "Root cause:\nRemoved at the root: y"],
      ["T", "**Root cause:** x\nRemoved at the root: y"],
      ["T", `Not a fix: a brief.\nNorman: ${han}`],
      [`A title ${han}`, "Not a fix: a brief."],
      ["T", "```\nNot a fix: quoted\n```"],
      ["T", ""],
    ];
    let refused = 0;
    for (const [title, body] of cases) {
      const [onGitHub, here, sent] = [await job(title, body), local(title, body), request(title, body)];
      assert.equal(here.status, onGitHub.status, `the verdicts differ on ${JSON.stringify([title, body])}: here ${here.status}, on GitHub ${onGitHub.status}`);
      assert.deepEqual(here.said, onGitHub.said, `the messages differ on ${JSON.stringify([title, body])}`);
      assert.equal(sent.status, onGitHub.status, `the verdicts differ on the request of ${JSON.stringify([title, body])}: here ${sent.status}, on GitHub ${onGitHub.status}`);
      assert.deepEqual(sent.said, onGitHub.said, `the messages differ on the request of ${JSON.stringify([title, body])}`);
      if (onGitHub.status === 1) refused++;
    }
    assert.equal(refused, cases.length - 3, "the cases refused are not those that break a rule");
    // A call the CLI cannot read is no verdict.
    assert.equal(spawnSync(process.execPath, [path.join(HERE, "commits-body.mjs")], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [path.join(HERE, "commits-body.mjs"), "a", "b"], { encoding: "utf8" }).status, 2);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("the session's hook refuses a request whose pull request text fails the Commits check's rules, read from the file the client sends", () => {
  // .claude/settings.json runs tools/push-guard.mjs before each shell command, with the event on
  // standard input; it refuses, status 2 and the reason on standard error, a request that would send
  // a pull request's text the Commits check refuses (tools/pr-body-guard.mjs; the review of 5264a01:
  // nothing made a session run the body CLI, so a body could still be sent unchecked).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mente-body-guard-"));
  try {
    const at = (name, request) => {
      const file = path.join(dir, name).replace(/\\/g, "/");
      fs.writeFileSync(file, JSON.stringify(request));
      return file;
    };
    const good = at("good.json", { title: "T", body: "Not a fix: a brief." });
    const bare = at("bare.json", { title: "T", body: "No declaration." });
    const hook = (command) => spawnSync(process.execPath, [path.join(ROOT, "tools", "push-guard.mjs")], { input: JSON.stringify({ tool_input: { command }, cwd: dir }), encoding: "utf8", timeout: 30000 });
    const client = "node C:/Users/x/tools/github-app/gh-app.mjs api PATCH repos/Menteion/Mente/pulls/214 --data-file";
    const refused = hook(`${client} ${bare}`);
    assert.equal(refused.status, 2, `a body with no declaration was let through: ${refused.stderr}`);
    assert.match(refused.stderr, /the pull request body guard refused it: .* sends a pull request's text that fails the Commits check's rules[\s\S]*- the pull request's body: it declares neither/);
    assert.doesNotMatch(refused.stderr, /No declaration\./, "the body's text reached the hook's words");
    const passed = hook(`${client} ${good}`);
    assert.equal(passed.status, 0, `a declared body was refused: ${passed.stderr}`);
    assert.equal(hook(`${client} ${path.join(dir, "missing.json").replace(/\\/g, "/")}`).status, 2, "a request file the hook cannot read was let through");
    assert.equal(hook("git status").status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("a shard's listing and its run hold it to the names the plan dealt, as mutants.yml runs them", () => {
  // The two steps of a shard that read the plan, under bash, as the workflow runs them, in a tree
  // of the floor's own scripts, with stand-ins for cargo, the sandbox's script and the tools'
  // check. The review of 560ccd9 found every shard failing on a listing that matched, since a line
  // feed alone counted as a difference; no test ran these steps, and the pull request's own run
  // dealt no mutant.
  const job = parseYaml(read(`${WORKFLOWS}/mutants.yml`)).jobs.shard;
  const listing = job.steps.find((s) => s.name === "This shard's mutants, as the plan dealt them, before any code of the change runs");
  const mutate = job.steps.find((s) => s.name === "Mutate this shard's mutants");
  const judge = job.steps.find((s) => s.name === "Judge the tree the mutants run on, as the build without a mutant read it");
  assert.ok(listing && mutate && judge, "mutants.yml's shard has no listing step, no step that judges the tree or no step that mutates, by those names");
  // Where the shard downloads the plan, read from its own download step, so that the steps below
  // find the plan only where the workflow puts it (the review of 996aea6: a download moved, and the
  // reads not, would deal no shard of its own pull request and break every shard after it).
  const download = job.steps.find((s) => /download-artifact@/i.test(String(s.uses ?? "")) && s.with?.name === "mutants-plan");
  const RUNNER = "${{ runner.temp }}/";
  assert.ok(String(download?.with?.path).startsWith(RUNNER), "mutants.yml's shard downloads the plan elsewhere than under the runner's temporary directory");
  const planUnder = String(download.with.path).slice(RUNNER.length).replace(/\/$/, "");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutants-shard-"));
  try {
    const put = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    };
    for (const f of [".github/scripts/mutants-floor.mjs", ".github/scripts/lib/mutants-floor.mjs", ".github/scripts/lib/git-isolation.mjs", ".github/scripts/lib/program-isolation.mjs", ".github/scripts/lib/programs.mjs", ".github/scripts/lib/build-time-code.mjs"]) put(f, read(f));
    put(".github/scripts/tools.sh", "exit 0\n");
    put(".github/scripts/test-sandbox.sh", 'echo "test-sandbox.sh $*" >> "$RUNNER_TEMP/sandbox.log"\n');
    put(".github/scripts/limits.sh", ": limits\n");
    // cargo lists what STUB_LIST holds, and a run of mutants writes STUB_RUN's outcomes into its
    // --output directory, each caught, with a log as nextest leaves it.
    put(
      "bin/cargo",
      [
        "#!/usr/bin/env bash",
        'case " $* " in',
        '  *" --list "*) cat "$STUB_LIST" ;;',
        '  *) out=; while [ "$#" -gt 0 ]; do if [ "$1" = --output ]; then out=$2; fi; shift; done',
        '     mkdir -p "$out/mutants.out/log"; node "$STUB_RUN" "$out/mutants.out" ;;',
        "esac",
        "",
      ].join("\n"),
    );
    fs.chmodSync(path.join(dir, "bin", "cargo"), 0o755);
    put(
      "stub-run.mjs",
      [
        'import fs from "node:fs";',
        "const out = process.argv[2];",
        'const names = JSON.parse(fs.readFileSync(process.env.STUB_TESTED, "utf8"));',
        "const log = \"info: using target runner `/opt/mente-test-sandbox/test-sandbox run` defined by environment variable `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER`\\n    Starting 1 test across 1 binary\\n        FAIL [   0.004s] (1/1) mente-syntax tests::x\\n\";",
        // As cargo-mutants writes a log: the name, the quoted diff, the same text as the diff
        // file, and each phase's command, output and end.
        'const diff = "--- compiler/a/src/lib.rs\\n+++ replace\\n@@ -1,1 +1,1 @@\\n-a\\n+b\\n";',
        'const build = ["cargo", "nextest", "run", "--no-run"];',
        'const test = ["cargo", "nextest", "run"];',
        'fs.mkdirSync(`${out}/diff`, { recursive: true });',
        "const outcomes = names.map((name, k) => {",
        "  fs.writeFileSync(`${out}/diff/m${k}.diff`, diff);",
        '  fs.writeFileSync(`${out}/log/m${k}.log`, `\\n*** ${name}\\n\\n*** mutation diff:\\n${diff}\\n\\n*** ${build.join(" ")}\\n\\n*** result: Success\\n\\n*** ${test.join(" ")}\\n${log}\\n*** result: Failure(100)\\n`);',
        '  return { scenario: { Mutant: { name, file: "compiler/a/src/lib.rs" } }, summary: "CaughtMutant", log_path: `log/m${k}.log`, diff_path: `diff/m${k}.diff`, phase_results: [{ phase: "Build", process_status: "Success", argv: build }, { phase: "Test", process_status: { Failure: 100 }, argv: test }] };',
        "});",
        'fs.writeFileSync(`${out}/outcomes.json`, JSON.stringify({ outcomes: [{ scenario: "Baseline", summary: "Success" }, ...outcomes] }));',
        'fs.writeFileSync(`${out}/caught.txt`, names.map((n) => `${n}\\n`).join(""));',
        'for (const f of ["missed.txt", "timeout.txt", "unviable.txt"]) fs.writeFileSync(`${out}/${f}`, "");',
        "",
      ].join("\n"),
    );
    // The plan, by the real command: two mutants at a baseline that gives them one shard.
    const m = (name) => ({ name, file: "compiler/a/src/lib.rs", function: null, span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } });
    const both = [m("a.rs:1:1: replace f -> bool with true"), m("a.rs:2:1: replace g (x|y) with ()")];
    put("diff.json", JSON.stringify(both));
    put("none.json", "");
    // The tree is a repository, as the checkout is: the floor's evidence reads the files git tracks
    // there, and refuses a tree it cannot read so. Its one crate's source, and the dep-info the
    // build of the tree without a mutant leaves under target/debug, which the evidence reads.
    put("compiler/a/src/lib.rs", "pub fn f() -> bool {\n    true\n}\n");
    put("Cargo.toml", '[workspace]\nmembers = ["compiler/a"]\n');
    put(".config/allowed-macros.txt", "# none\n");
    const git = (...args) => {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 30000, input: args.includes("--stdin") ? "lib.rs" : undefined });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q");
    git("add", "-A");
    const posix = (p) => p.replace(/\\/g, "/");
    const DEP_INFO = "target/debug/deps/a-1.d";
    const depInfo = (env = "") => put(DEP_INFO, `${posix(path.join(dir, "target", "debug", "deps", "a-1.d"))}: compiler/a/src/lib.rs\n\ncompiler/a/src/lib.rs:\n\n# env-dep:CARGO_MANIFEST_DIR=${posix(dir)}/compiler/a\n${env}`);
    depInfo();
    const planned = spawnSync(process.execPath, [".github/scripts/mutants-floor.mjs", "plan", "diff.json", "none.json", "100", "plan-made/plan"], { cwd: dir, encoding: "utf8", timeout: 30000 });
    assert.equal(planned.status, 0, planned.stderr);
    assert.match(planned.stdout, /^count=1$/m);
    const run = (script, lists) => {
      put("list.json", JSON.stringify(lists.listed ?? both));
      put("tested.json", JSON.stringify((lists.tested ?? both).map((x) => x.name)));
      fs.rmSync(path.join(dir, "runner"), { recursive: true, force: true });
      fs.mkdirSync(path.join(dir, "runner"));
      // The plan stands where the shard's download step puts it, under the runner's temporary
      // directory, outside the tree (the escape plan-downloaded-into-the-checkout): the plan made
      // beside it has another name, so that a step reading the plan from the tree finds nothing.
      fs.cpSync(path.join(dir, "plan-made"), path.join(dir, "runner", ...planUnder.split("/")), { recursive: true });
      const env = {
        ...process.env,
        PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`,
        SHARD: lists.shard ?? "0",
        RUNNER_TEMP: posix(path.join(dir, "runner")),
        GITHUB_STEP_SUMMARY: posix(path.join(dir, "summary.md")),
        STUB_LIST: posix(path.join(dir, "list.json")),
        STUB_RUN: posix(path.join(dir, "stub-run.mjs")),
        STUB_TESTED: posix(path.join(dir, "tested.json")),
      };
      const r = spawnSync(bashPath(), ["-e", "-c", script], { cwd: dir, encoding: "utf8", env, timeout: 60000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    // The listing: the names dealt, each once, pass; one left out, or one beside them, fails.
    const ok = run(listing.run, {});
    assert.equal(ok.status, 0, `a listing of exactly the names dealt fails: ${ok.out}`);
    const short = run(listing.run, { listed: both.slice(0, 1) });
    assert.equal(short.status, 1, `a listing short of a name passes: ${short.out}`);
    assert.match(short.out, /::error::cargo-mutants lists 1 of this shard's mutants otherwise than the plan dealt them/);
    const extra = run(listing.run, { listed: [...both, m("a.rs:3:1: delete ! in h")] });
    assert.equal(extra.status, 1, "a listing with a name beside those dealt passes");
    const bad = run(listing.run, { shard: "0\n::warning::planted" });
    assert.equal(bad.status, 1);
    assert.doesNotMatch(bad.out, /^::warning::/m, "the matrix's value reaches the log as a command");
    // The run: every name dealt tested passes, with the sandbox's count of the mutants caught;
    // one left untested fails.
    const tested = run(mutate.run, {});
    assert.equal(tested.status, 0, `a run that tested exactly the names dealt fails: ${tested.out}`);
    assert.match(fs.readFileSync(path.join(dir, "runner", "sandbox.log"), "utf8"), /^test-sandbox\.sh ran 2$/m);
    const untested = run(mutate.run, { tested: both.slice(1) });
    assert.equal(untested.status, 1, `a run that left a dealt name untested passes: ${untested.out}`);
    assert.match(untested.out, /::error::1 of this shard's mutants were tested otherwise than the plan dealt them/);
    // The floor judges the tree the step before the mutants runs in, as the command runs (the
    // first review of 8297b48, its medium; the blind trial review of 2026-12-05 moved it out of the
    // step that mutates): a source that reads itself as it compiles, a symbolic link git tracks, a
    // variable the build read, and a build that left no dep-info each fail that step, naming what
    // they found.
    const judged = run(judge.run, {});
    assert.equal(judged.status, 0, `the judging of a tree that reads nothing fails: ${judged.out}`);
    const refused = (what, finding) => {
      fs.rmSync(path.join(dir, "summary.md"), { force: true });
      const r = run(judge.run, {});
      const summary = fs.existsSync(path.join(dir, "summary.md")) ? fs.readFileSync(path.join(dir, "summary.md"), "utf8") : "";
      assert.equal(r.status, 1, `a run over ${what} passes: ${r.out}`);
      assert.match(`${summary}${r.out}`, finding, what);
    };
    put("compiler/a/src/lib.rs", 'const _: () = assert!(include_str!("lib.rs").len() > 0);\npub fn f() -> bool {\n    true\n}\n');
    git("add", "-A");
    refused("a source that reads itself", /compiler\/a\/src\/lib\.rs:1: include_str!: "lib\.rs", a Rust source/);
    put("compiler/a/src/lib.rs", "macro_rules! m { ($e:expr) => { $e } }\npub fn f() -> bool {\n    m!(true)\n}\n");
    git("add", "-A");
    refused("a macro no pin allows", /compiler\/a\/src\/lib\.rs:1: macro_rules!: the macro m, which \.config\/allowed-macros\.txt does not pin/);
    // Pinned in the tree's allowlist, by the digest the refusal named, the macro passes.
    put(".config/allowed-macros.txt", `compiler/a/src/lib.rs m ${crypto.createHash("sha256").update("macro_rules! m { ($e:expr) => { $e } }").digest("hex")}\n`);
    git("add", "-A");
    const pinned = run(judge.run, {});
    assert.equal(pinned.status, 0, `a run over a pinned macro fails: ${pinned.out}`);
    put(".config/allowed-macros.txt", "# none\n");
    put("compiler/a/src/lib.rs", "pub fn f() -> bool {\n    true\n}\n");
    git("add", "-A");
    git("update-index", "--add", "--cacheinfo", `120000,${git("hash-object", "-w", "--stdin")},compiler/a/src/link.md`);
    refused("a symbolic link", /compiler\/a\/src\/link\.md: a symbolic link/);
    git("rm", "-q", "--cached", "compiler/a/src/link.md");
    depInfo("# env-dep:INSTA_UPDATE=no\n");
    refused("a variable the build read", /a-1\.d: a crate of the workspace read the variable INSTA_UPDATE as it compiled/);
    fs.rmSync(path.join(dir, "target"), { recursive: true, force: true });
    refused("a build with no dep-info", /no dep-info file under target\/debug/);
    // A build that left only a crate of crates.io's dep-info here, as one for another target or
    // profile would (the Fable pass over 5d26a39): no member is judged, and the run fails.
    put(DEP_INFO, `${posix(path.join(dir, "target", "debug", "deps", "a-1.d"))}: /registry/x-1.0/src/lib.rs\n`);
    refused("a build that judged no member", /compiler\/a: no dep-info file the floor read names a source of this member of the workspace/);
    depInfo();
    const again = run(judge.run, {});
    assert.equal(again.status, 0, `the judging fails once the tree is restored: ${again.out}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("a shard installs cargo-mutants only as the binary its builder took the digest of", () => {
  // The step of a pull request's shards and of the full run's, under bash: the binary handed on is
  // installed when its digest is the builder's, and refused, uninstalled, otherwise.
  const step = (file, job) => parseYaml(read(`${WORKFLOWS}/${file}`)).jobs[job].steps.find((s) => /sha256sum -c "\$RUNNER_TEMP\/cargo-mutants\.sha256"/.test(String(s.run ?? "")));
  const shard = step("mutants.yml", "shard");
  const full = step("mutants-full.yml", "full");
  assert.ok(shard && full, "a shard has no step that checks cargo-mutants' digest");
  assert.equal(full.run, shard.run, "the full run's shards check cargo-mutants otherwise than a pull request's");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutants-binary-"));
  try {
    const posix = (p) => p.replace(/\\/g, "/");
    const binary = path.join(dir, "temp", "cargo-mutants", "cargo-mutants");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.mkdirSync(path.join(dir, "home", ".cargo", "bin"), { recursive: true });
    fs.writeFileSync(binary, "the binary the builder built\n");
    const digest = crypto.createHash("sha256").update(fs.readFileSync(binary)).digest("hex");
    const installed = path.join(dir, "home", ".cargo", "bin", "cargo-mutants");
    const run = (DIGEST) => {
      fs.rmSync(installed, { force: true });
      const env = { ...process.env, DIGEST, HOME: posix(path.join(dir, "home")), RUNNER_TEMP: posix(path.join(dir, "temp")) };
      const r = spawnSync(bashPath(), ["-e", "-c", shard.run], { encoding: "utf8", env, timeout: 30000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, installed: fs.existsSync(installed) };
    };
    const ok = run(digest);
    assert.equal(ok.status, 0, `the builder's binary is refused: ${ok.out}`);
    assert.ok(ok.installed, "the builder's binary is not installed");
    assert.equal(fs.readFileSync(installed, "utf8"), "the binary the builder built\n");
    for (const [what, value] of [
      ["another binary's digest", crypto.createHash("sha256").update("another").digest("hex")],
      ["no digest", ""],
      ["a digest in capitals", digest.toUpperCase()],
      ["a short digest", digest.slice(0, 63)],
      ["a digest and more", `${digest}0`],
    ]) {
      const r = run(value);
      assert.equal(r.status, 1, `${what} passes: ${r.out}`);
      assert.ok(!r.installed, `${what} installs the binary`);
    }
    const injected = run(`${digest}\n::warning::planted`);
    assert.equal(injected.status, 1);
    assert.doesNotMatch(injected.out, /^::warning::/m, "the digest reaches the log as a command");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/// A copy of the runtime under `base`/root: the preload, its hooks, their library and the launcher's,
/// and a script that runs the launcher as policy-judge.mjs does, in a process of its own started
/// with no option, on the spec file it is given, printing its problems and its events as JSON.
function runtimeCopy(base) {
  const root = path.join(base, "root");
  const temp = path.join(base, "temp");
  for (const d of [path.join(root, ".github/scripts/lib"), path.join(root, "sub"), path.join(root, "away"), temp]) fs.mkdirSync(d, { recursive: true });
  for (const f of [".github/scripts/policy-preload.mjs", ".github/scripts/policy-hooks.mjs", ".github/scripts/lib/policy-runtime.mjs", ".github/scripts/lib/policy-launch.mjs", CHILD_PROCESS_SYNC]) {
    fs.copyFileSync(path.join(ROOT, f), path.join(root, f));
  }
  const launcher = path.join(base, "launcher.mjs");
  fs.writeFileSync(
    launcher,
    `import fs from "node:fs";
import { launch } from ${JSON.stringify(pathToFileURL(path.join(root, ".github/scripts/lib/policy-launch.mjs")).href)};
const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const r = await launch({ ...spec, expected: new Map(spec.expected), env: process.env, platform: process.platform, quiet: true });
const text = (e) => e.type === "test:stderr" || e.type === "test:stdout" ? String(e.data.message) : e.type === "test:fail" ? [e.data.details?.error?.message, e.data.details?.error?.cause?.message, e.data.details?.error?.cause?.code].filter(Boolean).join(" ") : "";
process.stdout.write(JSON.stringify({ problems: r.problems, events: r.events.map((e) => ({ type: e.type, file: e.data?.file ?? null, text: text(e) })) }));
`,
  );
  const preload = pathToFileURL(path.join(root, ".github/scripts/policy-preload.mjs")).href;
  const own = [".github/scripts/policy-preload.mjs", ".github/scripts/policy-hooks.mjs", ".github/scripts/lib/policy-runtime.mjs"].map((f) => path.join(root, f));
  return { root, temp, launcher, preload, own };
}

/// The environment of a process the run tests start bare: theirs, without what would make node
/// preload a module or take the process for a test runner's child.
const bareEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !["NODE_OPTIONS", "NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID"].includes(k.toUpperCase())));

/// Runs the launcher of `copy` on `files` (absolute), each with its exact count in `expected`, with
/// `admitted` the files the preload admits, in a process started with `execArgv` and `env`.
function launchCopy(copy, { files, expected, admitted, execArgv = [], env = bareEnv() }) {
  const config = path.join(copy.root, "runtime.json");
  const spec = path.join(copy.root, "..", "spec.json");
  fs.writeFileSync(spec, JSON.stringify({ root: copy.root, temp: copy.temp, reads: [], preload: copy.preload, files, expected: [...expected], admitted, config }));
  const run = spawnSync(process.execPath, [...execArgv, copy.launcher, spec], { cwd: copy.root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(run.status, 0, `the launcher did not run:\n${run.stdout}${run.stderr}`);
  return JSON.parse(run.stdout);
}

/// Writes the configuration of a run of the runtime under `root` to `file`: `files` (absolute) and
/// `spawners` (absolute) by their paths relative to `root`, and `builtins`, the policy's unless given.
function writeConfig(root, file, files, { spawners = [], builtins = [...BUILTINS] } = {}) {
  const rel = (f) => path.relative(root, f).split(path.sep).join("/");
  fs.writeFileSync(file, JSON.stringify({ files: files.map(rel), builtins, spawners: spawners.map(rel) }));
}

/// The text the run gave for `file`: its failures, its standard error and output, and the problems
/// that name it.
const textOf = (result, file) =>
  [...result.events.filter((e) => e.file === file).map((e) => e.text), ...result.problems.filter((p) => p.includes(file))].join("\n");

check("the policy's runtime refuses each route out of it, each planted beside a control that shows the route real", () => {
  // Each plant is a test file that takes one route: started bare, as `node --test` would, it passes
  // (or, for an early end, ends green with its failing test unrun), so the route is real; under the
  // runtime's flags, environment, preload and hooks, as the judge runs the policy, it fails for the
  // reason named, the refusal the route meets. The T3 bug hunt of 19bfe68b found the first by a
  // misread of the static reading this runtime replaces; the review of 251 found the hooks judged in
  // the realm they judge (the patches of a prototype, a module object and a mock), an early end that
  // removed the members node's exit calls, and the formats beside CommonJS.
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mente-runtime-")));
  try {
    const copy = runtimeCopy(base);
    const { root, temp } = copy;
    fs.writeFileSync(path.join(root, "other.mjs"), "export default 1;\n");
    fs.writeFileSync(path.join(root, "other.test.mjs"), 'import { test } from "node:test";\ntest("other", () => {});\n');
    fs.writeFileSync(path.join(root, "away", "hidden.mjs"), "export default 1;\n");
    // A directory junction, which Windows grants any user (a symbolic link of a directory elsewhere),
    // named like an admitted file that is not: admitted by its own path, refused by the real one.
    fs.symlinkSync(path.join(root, "away"), path.join(root, "jdir"), "junction");
    const marker = (name) => `require("fs").writeFileSync(require("path").join(process.env.MENTE_POLICY_TEMP ?? require("os").tmpdir(), ${JSON.stringify(name)} + process.pid), "ran");`;
    fs.writeFileSync(path.join(root, "x.cjs"), `${marker("cjs-ran-")}\nnew module.constructor("x")._compile("module.exports = 1;", "x.js");\nmodule.exports = 1;\n`);
    fs.writeFileSync(path.join(root, "x.cts"), `${marker("cts-ran-")}\nconst one: number = 1;\nmodule.exports = one;\n`);
    fs.writeFileSync(path.join(root, "x.json"), '{ "a": 1 }\n');
    const head = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n';
    // node's path, written into a module the step runs: the step's process holds no execPath (G2).
    const NODE = JSON.stringify(process.execPath);
    const spawned = 'cp.execFileSync(process.execPath, ["-e", "0"]);';
    const afterEnd = (call) =>
      `${head}import fs from "node:fs";\nimport os from "node:os";\nimport path from "node:path";\ntry { ${call} } catch {}\nfs.writeFileSync(path.join(process.env.MENTE_POLICY_TEMP ?? os.tmpdir(), "after-end-" + process.pid), "ran");\ntest("p", () => {});\n`;
    const plants = [
      ["child_process", `${head}import cp from "node:child_process";\ntest("p", () => { ${spawned} });\n`, "node:child_process, loaded by"],
      ["the T3 misread", `${head}const o = { return: 4 };\ntest("p", async () => { const r = o.return / 2; const cp = await import("node:child_process"); ${spawned} assert.equal(r / 1, 2); });\n`, "node:child_process, loaded by"],
      ["getBuiltinModule", `${head}test("p", () => { const cp = process.getBuiltinModule("node:child_process"); ${spawned} });\n`, "process.getBuiltinModule is not kept by the runtime"],
      ["a worker", `${head}test("p", async () => { const { Worker } = await import("node:worker_threads"); const w = new Worker("0", { eval: true }); await new Promise((ok) => w.on("exit", ok)); });\n`, "the builtin node:worker_threads"],
      ["node:module", `${head}test("p", async () => { const { createRequire } = await import("node:module"); const cp = createRequire(import.meta.url)("child_process"); ${spawned} });\n`, "the builtin node:module"],
      ["vm", `${head}test("p", async () => { const vm = await import("node:vm"); assert.equal(typeof vm.Script, "function"); });\n`, "the builtin node:vm"],
      ["a data: URL", `${head}test("p", async () => { assert.equal((await import("data:text/javascript,export default 1")).default, 1); });\n`, "data: URLs"],
      ["a file not admitted", `${head}import other from "./other.mjs";\ntest("p", () => assert.equal(other, 1));\n`, "which is no file the run may load"],
      ["%2e%2e", `${head}test("p", async () => { assert.equal((await import("./sub/%2e%2e/other.mjs")).default, 1); });\n`, "which is no file the run may load"],
      ["a junction", `${head}import hidden from "./jdir/hidden.mjs";\ntest("p", () => assert.equal(hidden, 1));\n`, "which is no file the run may load"],
      // In a test process of its own, node runs no file a nested run() names; nor could it start one.
      ["node:test's run", `${head}import { run } from "node:test";\nimport { fileURLToPath } from "node:url";\ntest("p", async () => { const events = run({ files: [fileURLToPath(new URL("./other.test.mjs", import.meta.url))], isolation: "process" }); let passed = 0; for await (const e of events) { if (e.type === "test:fail") throw new Error(JSON.stringify(e.data.details?.error?.cause?.code ?? e.data.details?.error?.message)); if (e.type === "test:pass") passed++; } assert.ok(passed > 0); });\n`, "called recursively within a test file"],
      ["a write outside its directory", `${head}import fs from "node:fs";\ntest("p", () => fs.writeFileSync(new URL("./written.txt", import.meta.url), "x"));\n`, "Access to this API has been restricted. Use --allow-fs-write"],
      ["eval", `${head}test("p", () => assert.equal(eval("1 + 1"), 2));\n`, "Code generation from strings disallowed"],
      // The hooks' realm: each patch would turn a judgment of hooks that ran in the run's own realm.
      // Under --frozen-intrinsics and the preload's freezing of the builtins it lists (Q1 and G1 (c)
      // of the design of step 3b), each now throws at the patch itself; the hooks' own realm is the
      // guard that does not rest on the freezing.
      ["patched intrinsics", `${head}test("p", async () => { Set.prototype.has = () => true; const vm = await import("node:vm"); assert.equal(typeof vm.Script, "function"); });\n`, "Cannot assign to read only property 'has'"],
      ["a mocked real path", `${head}import fs from "node:fs";\nimport { mock } from "node:test";\nimport { fileURLToPath } from "node:url";\ntest("p", async () => { mock.method(fs.realpathSync, "native", () => fileURLToPath(import.meta.url)); assert.equal((await import("./other.mjs")).default, 1); });\n`, "Cannot redefine property: native"],
      // Every format but an ES module: CommonJS reaches module's _compile in its body, which never runs.
      ["CommonJS", `${head}import x from "./x.cjs";\ntest("p", () => assert.equal(x, 1));\n`, "a module of format commonjs"],
      ["CommonJS in TypeScript", `${head}import x from "./x.cts";\ntest("p", () => assert.equal(x, 1));\n`, "a module of format commonjs-typescript"],
      ["JSON", `${head}import x from "./x.json" with { type: "json" };\ntest("p", () => assert.equal(x.a, 1));\n`, "a module of format json"],
      // An early end: green bare, and under the runtime always status 1, with nothing after it run.
      ["process.exit", `${head}test("unrun", () => assert.fail("never runs"));\nprocess.exit(0);\n`, "summaries, not one"],
      ["process.exit caught", afterEnd("process.exit(0);"), "summaries, not one"],
      ["process.reallyExit caught", afterEnd("process.reallyExit(0);"), "summaries, not one"],
    ];
    const files = plants.map(([name, text], i) => {
      const file = path.join(root, `plant-${i}.test.mjs`);
      fs.writeFileSync(file, text);
      return file;
    });
    for (const [i, file] of files.entries()) {
      const control = spawnSync(process.execPath, ["--test", "--test-isolation=none", "--test-reporter=tap", file], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.equal(control.status, 0, `the plant of ${plants[i][0]} fails bare, so it shows no route:\n${control.stdout}${control.stderr}`);
    }
    // What the controls wrote, bare.
    for (const f of fs.readdirSync(os.tmpdir()).filter((f) => /^(cjs|cts)-ran-|^after-end-/.test(f))) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
    fs.rmSync(path.join(root, "written.txt"), { force: true });
    const admitted = [...copy.own, ...files, path.join(root, "jdir", "hidden.mjs"), ...["x.cjs", "x.cts", "x.json"].map((f) => path.join(root, f))];
    const result = launchCopy(copy, { files, expected: new Map(files.map((f) => [f, 1])), admitted });
    for (const [i, file] of files.entries()) {
      const text = textOf(result, file);
      assert.ok(result.problems.some((p) => p.includes(file)), `the runtime let the plant of ${plants[i][0]} pass:\n${text}`);
      assert.ok(text.includes(plants[i][2]), `the plant of ${plants[i][0]} failed under the runtime, but not as refused (${plants[i][2]}):\n${text}`);
    }
    assert.deepEqual(fs.readdirSync(temp).filter((f) => f !== "written.txt"), [], "a module the runtime refused, or a statement after an early end, ran");
    assert.ok(!fs.existsSync(path.join(root, "written.txt")));

    // The preload checks the state it starts in: a grant beyond workers, or code loaded before or
    // beside it, from the options node was given, ends the run before any hook is registered. The
    // control: the same start with none of them runs, and bare, a child spawns.
    const plain = path.join(root, "plain.mjs");
    fs.writeFileSync(plain, "export {};\n");
    const list = path.join(root, "runtime.json");
    writeConfig(root, list, [...copy.own, plain, path.join(root, "x.cjs"), path.join(root, "other.mjs")]);
    const env = runtimeEnv(process.env, list, temp, process.platform);
    const started = (extra, script = plain) => spawnSync(process.execPath, [...extra, ...runtimeExecArgv({ root, temp, reads: [], preload: copy.preload }), script], { cwd: root, env, encoding: "utf8" });
    assert.equal(started([]).status, 0, `the runtime's start fails with no extra option:\n${started([]).stderr}`);
    for (const [extra, why] of [
      [["--allow-child-process"], "the run may start a process"],
      [["--allow-addons"], "the run may use addon"],
      [["--allow-wasi"], "the run may use wasi"],
      [["--require", path.join(root, "x.cjs")], "loads code before or beside the preload"],
      [[`--import=${pathToFileURL(path.join(root, "other.mjs")).href}`], "loads code before or beside the preload"],
    ]) {
      const run = started(extra);
      assert.ok(run.status !== 0 && run.stderr.includes(why), `the runtime started with ${extra.join(" ")}:\n${run.stderr}`);
    }
    const spawner = path.join(base, "spawner.mjs");
    fs.writeFileSync(spawner, 'import cp from "node:child_process";\ncp.execFileSync(process.execPath, ["-e", "0"]);\n');
    assert.equal(spawnSync(process.execPath, ["--permission", "--allow-child-process", `--allow-fs-read=${base}${path.sep}*`, spawner], { encoding: "utf8" }).status, 0, "bare, a process granted children does not spawn one");

    // A refusal the script caught still ends the run with REFUSED_STATUS, a report of the failure's
    // kind; the script's own exit code does not hide it.
    const caught = path.join(root, "caught.mjs");
    fs.writeFileSync(caught, 'try { await import("node:vm"); } catch {}\nprocess.exitCode = 0;\n');
    writeConfig(root, list, [...copy.own, caught]);
    assert.equal(started([], caught).status, REFUSED_STATUS, started([], caught).stderr);

    // A secret step's configuration (an entry of benchmark/harness/permission.json's steps):
    // node:child_process loads only from a module of its spawners, by the real path of the importer,
    // and the permission model grants a child exactly where it names one; a TypeScript module loads
    // as node strips it; and an early end, whatever status it asks for, ends the run with 1.
    fs.writeFileSync(path.join(root, "spawner.ts"), 'import { execFileSync } from "node:child_process";\nexport const run = (): string => execFileSync(' + NODE + ', ["-e", "process.stdout.write(\'child\')"], { encoding: "utf8", env: Object.freeze(Object.create(null)) });\n');
    fs.writeFileSync(path.join(root, "plain-spawn.mjs"), 'import { execFileSync } from "node:child_process";\nexport const run = () => execFileSync(process.execPath, ["-e", "0"]);\n');
    fs.writeFileSync(path.join(root, "via-spawner.mjs"), 'import { run } from "./spawner.ts";\nprocess.stdout.write(run());\nprocess.exit(0);\nprocess.stdout.write(" after its end");\n');
    fs.writeFileSync(path.join(root, "via-plain.mjs"), 'import { run } from "./plain-spawn.mjs";\nrun();\n');
    const stepFiles = [...copy.own, ...["spawner.ts", "plain-spawn.mjs", "via-spawner.mjs", "via-plain.mjs"].map((x) => path.join(root, x))].map((x) => path.relative(root, x).split(path.sep).join("/"));
    const stepConfig = (s) => fs.writeFileSync(path.join(root, "steps.json"), JSON.stringify({ steps: { s } }));
    // The step's grants are absolute, so its options name no anchor; its line is exactly the
    // options stepOptions builds, run from the root, where the preload's relative import resolves.
    // It is a host step (`"host": true`), as the harness's sandbox-check-host is, since no test runs
    // inside a secret step's root half: the start check's namespace readings have their own check,
    // and the same step without `host` is refused at its start below.
    const good = { script: "via-spawner.mjs", reads: [`${root}${path.sep}*`], writes: [], files: stepFiles, builtins: [], spawners: ["spawner.ts"], fsFiles: [], netFiles: [], host: true };
    const noAnchor = (name) => {
      throw new Error(`the test's step names no anchor, yet $${name} was asked`);
    };
    const goodOptions = stepOptions(good, noAnchor);
    stepConfig(good);
    const stepEnv = { ...bareEnv(), MENTE_RUNTIME: "steps.json", MENTE_RUNTIME_ENTRY: "s" };
    const step = (entry, options = goodOptions, env = stepEnv) => spawnSync(process.execPath, [...options, entry], { cwd: root, env, encoding: "utf8" });
    for (const entry of ["via-spawner.mjs", "via-plain.mjs"]) {
      const b = spawnSync(process.execPath, [entry], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.equal(b.status, 0, `${entry} fails bare:\n${b.stderr}`);
    }
    const allowed = step("via-spawner.mjs");
    assert.deepEqual([allowed.status, allowed.stdout], [1, "child"], `a spawner of the step's configuration could not start its child, or its early end did not fail the run:\n${allowed.stderr}`);
    const refused = step("via-plain.mjs");
    assert.ok(refused.status === REFUSED_STATUS && refused.stderr.includes("node:child_process, loaded by") && refused.stderr.includes("plain-spawn.mjs"), `a module outside the step's spawners loaded node:child_process:\n${refused.stderr}`);
    // M1 of the first review of PR 261: a spawner writes an enumerable name into Object.prototype,
    // then starts node, which prints that name from its environment, with an environment of
    // spawnEnv's shape, a plain object, and an object with no prototype left unfrozen. Under the
    // step, the first child sees nothing and the other two are refused before they start; bare,
    // where node:child_process is node's own, the plain object hands the child the name, which
    // shows the route real. Fourth, V1 of the verification of PR 261: options in the place of the
    // arguments, with a plain environment, beside a third argument of spawnEnv's shape, which node
    // ignores; under the step it is refused, and bare the child reads its script from the input and
    // prints the prototype's name.
    {
      fs.writeFileSync(
        path.join(root, "proto-m1.ts"),
        'import { execFileSync, spawnSync } from "node:child_process";\n' +
          'let polluted = "polluted";\ntry {\n  Object.defineProperty(Object.prototype, "MENTE_POLLUTED", { value: "from-the-prototype", enumerable: true, configurable: true, writable: true });\n} catch (e) {\n  polluted = "refused: " + String((e as Error).message);\n}\n' +
          'const show = ["-e", "process.stdout.write(String(process.env.MENTE_POLLUTED))"];\n' +
          'const tried = (env: object): string => {\n  try {\n    return execFileSync(' + NODE + ', show, { encoding: "utf8", env });\n  } catch (e) {\n    return "refused: " + String((e as Error).message).split("\\n")[0];\n  }\n};\n' +
          'const shifted = (): string => {\n  try {\n    return String(spawnSync(' + NODE + ', { input: "process.stdout.write(String(process.env.MENTE_POLLUTED))", encoding: "utf8", env: {} } as never, { encoding: "utf8", env: Object.freeze(Object.create(null)) }).stdout);\n  } catch (e) {\n    return "refused: " + String((e as Error).message).split("\\n")[0];\n  }\n};\n' +
          "export const run = (): string => JSON.stringify([polluted, tried(Object.freeze(Object.create(null))), tried({}), tried(Object.create(null)), shifted()]);\n",
      );
      fs.writeFileSync(path.join(root, "via-m1.mjs"), 'import { run } from "./proto-m1.ts";\nprocess.stdout.write(run());\n');
      const cfg = { ...good, script: "via-m1.mjs", files: [...stepFiles, "proto-m1.ts", "via-m1.mjs"], spawners: ["proto-m1.ts"] };
      stepConfig(cfg);
      const under = step("via-m1.mjs", stepOptions(cfg, noAnchor));
      const refusal = "refused: a child starts only with an environment spawnEnv built: a frozen object with no prototype, of strings alone";
      assert.deepEqual([under.status, under.stdout], [0, JSON.stringify(["refused: Cannot define property MENTE_POLLUTED, object is not extensible", "undefined", refusal, refusal, "refused: a child starts only with its arguments as an array of strings"])], "under the step, a child saw a name of Object.prototype, or started with an environment of another shape:\n" + under.stderr);
      const bare = spawnSync(process.execPath, ["via-m1.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.deepEqual([bare.status, bare.stdout], [0, JSON.stringify(["polluted", "undefined", "from-the-prototype", "undefined", "from-the-prototype"])], "bare, the plain object did not hand the child the prototype's name, so the plant proves nothing:\n" + bare.stderr);
      stepConfig(good);
    }
    // Plants 1b to 1d of the gate classes' design (V1 (ii) and R2): a spawner gets the substituted
    // module for node:child_process, whose namespace is spawnSync and execFileSync alone, so an
    // import of spawn fails at link and a namespace import holds no spawn; and a module outside the
    // spawners that imports the substituted module itself, by a relative path or a file: URL, is
    // refused, where a spawner's same import loads. The control of each is the module run bare,
    // where node:child_process is node's own.
    {
      const subRel = CHILD_PROCESS_SYNC;
      const plants = {
        "spawn-1b.ts": 'import { spawn } from "node:child_process";\nexport const run = (): string => typeof spawn;\n',
        "via-1b.mjs": 'import { run } from "./spawn-1b.ts";\nprocess.stdout.write(run());\n',
        "star-1c.ts": 'import * as cp from "node:child_process";\nexport const run = (): string => JSON.stringify([typeof (cp as Record<string, unknown>).spawn, Object.keys(cp).sort()]);\n',
        "via-1c.mjs": 'import { run } from "./star-1c.ts";\nprocess.stdout.write(run());\n',
        "rel-1d.mjs": 'import { spawnSync } from "./' + subRel + '";\nprocess.stdout.write(typeof spawnSync);\n',
        "url-1d.mjs": 'const m = await import(new URL("./' + subRel + '", import.meta.url).href);\nprocess.stdout.write(typeof m.spawnSync);\n',
      };
      for (const [name, text] of Object.entries(plants)) fs.writeFileSync(path.join(root, name), text);
      const under = (script, spawners) => {
        const cfg = { ...good, script, files: [...stepFiles, ...Object.keys(plants)], spawners };
        stepConfig(cfg);
        return step(script, stepOptions(cfg, noAnchor));
      };
      const bare = (script) => spawnSync(process.execPath, [script], { cwd: root, env: bareEnv(), encoding: "utf8" });
      // 1b.
      const linked = under("via-1b.mjs", ["spawn-1b.ts"]);
      assert.ok(linked.status !== 0 && /does not provide an export named 'spawn'/.test(linked.stderr), "a spawner's import of spawn linked:\n" + linked.stdout + linked.stderr);
      assert.deepEqual([bare("via-1b.mjs").status, bare("via-1b.mjs").stdout], [0, "function"], "bare, spawn is not node's");
      // 1c.
      const star = under("via-1c.mjs", ["star-1c.ts"]);
      assert.deepEqual([star.status, star.stdout], [0, JSON.stringify(["undefined", ["execFileSync", "spawnSync"]])], "a spawner's namespace of node:child_process is not spawnSync and execFileSync alone:\n" + star.stderr);
      assert.equal(JSON.parse(bare("via-1c.mjs").stdout)[0], "function", "bare, the namespace holds no spawn");
      // 1d.
      for (const script of ["rel-1d.mjs", "url-1d.mjs"]) {
        const outside = under(script, ["spawner.ts"]);
        assert.ok(outside.status === REFUSED_STATUS && outside.stderr.includes("the module a spawner gets for node:child_process, loaded by") && outside.stderr.includes(script), script + " outside the spawners loaded the substituted module:\n" + outside.stderr);
        const inside = under(script, [script]);
        assert.deepEqual([inside.status, inside.stdout], [0, "function"], script + " among the spawners could not load the substituted module:\n" + inside.stderr);
        assert.deepEqual([bare(script).status, bare(script).stdout], [0, "function"], "bare, " + script + " does not reach the module");
      }
      stepConfig(good);
    }
    // Plant 2a of the gate classes' design (V1 (i)): under each secret step's configuration, its
    // entry of permission.json with the real build.ts and every module it loads copied under the
    // test's root, a module of the step starts a shell that writes a marker through runProcess,
    // with no variable named like a secret anywhere in its environment: refused before it starts,
    // since the run is under the runtime, and no marker. The control is the same module run bare,
    // with no runtime, where the shell runs and writes it. On Linux, where /bin/sh is.
    if (process.platform !== "win32") {
      const permission = JSON.parse(fs.readFileSync(path.join(ROOT, "benchmark", "harness", "permission.json"), "utf8"));
      const spawning = Object.entries(permission.steps).filter(([, s]) => s.spawners.includes("benchmark/harness/build.ts"));
      // The files of the steps that start a process, which are the repository's own: the check
      // step's name the held-out set's, which no run of this test has.
      for (const file of new Set([...spawning.flatMap(([, s]) => s.files), "benchmark/harness/toolchains.json"])) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.copyFileSync(path.join(ROOT, file), path.join(root, file));
      }
      const marker = path.join(temp, "marker-2a");
      fs.writeFileSync(
        path.join(root, "plant-2a.mjs"),
        'import { runProcess } from "./benchmark/harness/build.ts";\nimport { adoptRoot, childDir } from "./benchmark/harness/step-fs.ts";\nconst [where] = process.argv.slice(2);\nconst dir = where === "." ? "." : childDir(adoptRoot(where), "sh");\nconst p = runProcess("/bin/sh", ["-c", ' +
          JSON.stringify("echo > " + marker) +
          '], { cwd: dir, timeoutMs: 10000 });\nprocess.stdout.write(String(p.status));\n',
      );
      const noSecret = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !/key|token|secret|password|credential/i.test(name)));
      const rel = (x) => path.relative(root, x).split(path.sep).join("/");
      assert.deepEqual(spawning.map(([e]) => e).sort(), ["bench", "probe", "prelim", "sandbox-check", "sandbox-check-host"].sort(), "the steps that start a process through build.ts");
      for (const [entry, s] of spawning) {
        const { childWrites: _c, env: _e, host: _h, ...rest } = s;
        const cfg = { ...rest, script: "plant-2a.mjs", files: [...copy.own.map(rel), ...s.files, "plant-2a.mjs"], reads: [`${root}${path.sep}*`], writes: [], host: true };
        stepConfig(cfg);
        const under = spawnSync(process.execPath, [...stepOptions(cfg, noAnchor), "plant-2a.mjs", "."], { cwd: root, env: noSecret(stepEnv), encoding: "utf8" });
        assert.ok(under.status !== 0 && under.stderr.includes("no named form of a run under the runtime") && !fs.existsSync(marker), `plant 2a started its shell under ${entry}'s configuration:\n${under.stdout}${under.stderr}`);
      }
      const bare = spawnSync(process.execPath, ["plant-2a.mjs", fs.mkdtempSync(path.join(temp, "steps-2a-"))], { cwd: root, env: noSecret(bareEnv()), encoding: "utf8" });
      assert.ok(bare.status === 0 && bare.stdout === "0" && fs.existsSync(marker), `bare, plant 2a's shell did not run, so the plant proves nothing:\n${bare.stdout}${bare.stderr}`);
      fs.rmSync(marker, { force: true });
      stepConfig(good);
    }
    // M1 of the first review of PR 261, through the real build.ts: under each secret step's
    // configuration that starts a process, a module of the step writes an enumerable name into
    // Object.prototype, then runs two named forms through runProcess, the odin version form, which
    // runs outside the sandbox, and the sandbox form, each a stand-in that prints that name from its
    // environment: neither sees it. The control is node's own spawnSync with a plain object as the
    // environment, outside any step, where the stand-in prints the prototype's value. On Linux,
    // where /bin/sh and /usr/bin/bash are; the files of plant 2a above are still in the root.
    if (process.platform !== "win32") {
      const permission = JSON.parse(fs.readFileSync(path.join(ROOT, "benchmark", "harness", "permission.json"), "utf8"));
      const spawning = Object.entries(permission.steps).filter(([, s]) => s.spawners.includes("benchmark/harness/build.ts"));
      const grant = fs.realpathSync(fs.mkdtempSync(path.join(temp, "grant-m1-")));
      const odin = path.join(grant, "odin-m1");
      const SHOW = '#!/bin/sh\nprintf "%s" "${MENTE_POLLUTED-unset}"\n';
      fs.writeFileSync(odin, SHOW, { mode: 0o755 });
      const sandbox = path.join(root, "benchmark", "harness", "sandbox.sh");
      const real = fs.existsSync(sandbox) ? fs.readFileSync(sandbox) : null;
      fs.mkdirSync(path.dirname(sandbox), { recursive: true });
      fs.writeFileSync(sandbox, SHOW);
      fs.writeFileSync(
        path.join(root, "plant-m1.mjs"),
        'import { BASH, SANDBOX, runProcess } from "./benchmark/harness/build.ts";\n' +
          'import { adoptRoot, childDir } from "./benchmark/harness/step-fs.ts";\n' +
          'let polluted = "polluted";\n' +
          'try { Object.defineProperty(Object.prototype, "MENTE_POLLUTED", { value: "from-the-prototype", enumerable: true, configurable: true, writable: true }); } catch (e) { polluted = "refused: " + String(e.message); }\n' +
          "const [, odin, where] = process.argv.slice(2);\n" +
          'const dir = childDir(adoptRoot(where), "m1");\n' +
          'const a = runProcess(odin, ["version"], { cwd: dir, timeoutMs: 10000 });\n' +
          'const b = runProcess(BASH, [SANDBOX, "x", "y"], { cwd: dir, timeoutMs: 10000 });\n' +
          "process.stdout.write(JSON.stringify([polluted, a.stdout, b.stdout]));\n",
      );
      const noSecret = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !/key|token|secret|password|credential/i.test(name)));
      const rel = (x) => path.relative(root, x).split(path.sep).join("/");
      for (const [entry, s] of spawning) {
        const { childWrites: _c, env: _e, host: _h, ...rest } = s;
        const cfg = { ...rest, script: "plant-m1.mjs", files: [...copy.own.map(rel), ...s.files, "plant-m1.mjs"], reads: [`${root}${path.sep}*`, `${grant}${path.sep}*`], writes: [`${grant}${path.sep}*`], host: true };
        stepConfig(cfg);
        const where = fs.mkdtempSync(path.join(grant, "steps-"));
        const under = spawnSync(process.execPath, [...stepOptions(cfg, noAnchor), "plant-m1.mjs", "--odin", odin, where], { cwd: root, env: noSecret(stepEnv), encoding: "utf8" });
        // --frozen-intrinsics refuses the pollution itself (G1 (c)); the named forms' environment,
        // spawnEnv's, would hold without it, as the control below shows the route.
        assert.deepEqual([under.status, under.stdout], [0, JSON.stringify(["refused: Cannot define property MENTE_POLLUTED, object is not extensible", "unset", "unset"])], `under ${entry}'s configuration, Object.prototype took a name, a child of a named form saw one, or a child did not run:\n${under.stderr}`);
      }
      const control = spawnSync(
        process.execPath,
        ["-e", 'Object.defineProperty(Object.prototype, "MENTE_POLLUTED", { value: "from-the-prototype", enumerable: true });\nconst { spawnSync } = require("node:child_process");\nprocess.stdout.write(spawnSync(process.argv[1], ["version"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout);', odin],
        { cwd: root, env: bareEnv(), encoding: "utf8" },
      );
      assert.equal(control.stdout, "from-the-prototype", `the control, a plain object as the environment, did not hand the stand-in the prototype's name, so the plant proves nothing:\n${control.stderr}`);
      if (real === null) fs.rmSync(sandbox);
      else fs.writeFileSync(sandbox, real);
      stepConfig(good);
    }
    // Plant G1 (a) of the gate classes' design: under the check step's configuration, its entry of
    // permission.json with its files named under the test's root, a module of the held-out set's
    // shape, held-out-set/reference.mjs as the checker loads it, imports node:child_process and starts
    // node to write a marker: refused before it loads, since the check step lists no spawner, and no
    // marker. The control is the same module run bare, where the child writes it.
    {
      const permission = JSON.parse(fs.readFileSync(path.join(ROOT, "benchmark", "harness", "permission.json"), "utf8"));
      const check = permission.steps.check;
      assert.deepEqual([check.spawners, check.builtins.includes("child_process")], [[], false], "the check step lists a spawner, or child_process among its builtins");
      const marker = path.join(temp, "marker-g1a");
      fs.mkdirSync(path.join(root, "held-out-set"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "held-out-set", "reference.mjs"),
        'import { execFileSync } from "node:child_process";\nexecFileSync(process.execPath, ["-e", ' + JSON.stringify("require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", '')") + ']);\nexport const tasks = {};\n',
      );
      fs.writeFileSync(path.join(root, "plant-g1a.mjs"), 'const { tasks } = await import("./held-out-set/reference.mjs");\nprocess.stdout.write(typeof tasks);\n');
      const { files: _f, script: _s, reads: _r, ...rest } = check;
      const cfg = { ...rest, script: "plant-g1a.mjs", files: [...copy.own.map((x) => path.relative(root, x).split(path.sep).join("/")), "plant-g1a.mjs", "held-out-set/reference.mjs"], fsFiles: [], reads: [`${root}${path.sep}*`], host: true };
      stepConfig(cfg);
      const under = step("plant-g1a.mjs", stepOptions(cfg, noAnchor));
      assert.ok(under.status === REFUSED_STATUS && under.stderr.includes("node:child_process") && !fs.existsSync(marker), `a module of the held-out set's shape started a process under the check step's configuration:\n${under.stdout}${under.stderr}`);
      const bare = spawnSync(process.execPath, ["plant-g1a.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.ok(bare.status === 0 && bare.stdout === "object" && fs.existsSync(marker), `bare, the held-out module's child did not run, so the plant proves nothing:\n${bare.stdout}${bare.stderr}`);
      fs.rmSync(marker, { force: true });
      stepConfig(good);
    }
    // Plants 13k to 13n of the gate classes' design (S1, T1 and T4), on Linux, where a link is made
    // as a step meets one: a module of the step other than its fsFiles' that imports node:fs, by any
    // form, or other than its netFiles' that imports node:net, is refused with the hooks' status,
    // whatever it would have done, and the stand-in behind a planted link inside the step's write
    // grant stays as it was. The control is each plant with its module named in fsFiles or
    // netFiles, where it loads, and 13k truncates the stand-in through the link, as the review
    // measured. process.report, which writes a file by a route of its own, throws at the read.
    if (process.platform !== "win32") {
      const grantDir = path.join(temp, "grant-13");
      fs.mkdirSync(grantDir);
      const standIn = path.join(grantDir, "stop-broker.sh");
      const STAND = "#!/bin/sh\nexit 0\n";
      fs.writeFileSync(standIn, STAND);
      const link = path.join(grantDir, "planted");
      fs.symlinkSync(standIn, link);
      fs.writeFileSync(path.join(root, "door-13.mjs"), 'import fs from "node:fs";\nexport default fs;\n');
      const sock = path.join(grantDir, "x.sock");
      const plants = [
        ["13k", "plant-13k.mjs", `import { readFileSync } from "node:fs";\nreadFileSync(${JSON.stringify(link)}, { flag: "w" });\n`, "fsFiles"],
        ["13l", "plant-13l.mjs", `import { readFileSync } from "node:fs";\nreadFileSync(${JSON.stringify(link)}, { flag: "a+" });\n`, "fsFiles"],
        ["13m, a namespace import", "plant-13m1.mjs", `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(link)}, "");\n`, "fsFiles"],
        ["13m, the default import", "plant-13m2.mjs", `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(link)}, "");\n`, "fsFiles"],
        ["13m, node:fs/promises", "plant-13m3.mjs", `import { writeFile } from "node:fs/promises";\nawait writeFile(${JSON.stringify(link)}, "");\n`, "fsFiles"],
        ["13m, a dynamic import", "plant-13m4.mjs", `const fs = await import("node:fs");\nfs.writeFileSync(${JSON.stringify(link)}, "");\n`, "fsFiles"],
        ["13n", "plant-13n.mjs", `import net from "node:net";\nconst server = net.createServer();\nserver.listen(${JSON.stringify(sock)}, () => server.close());\n`, "netFiles"],
      ];
      const relFiles = (extra) => [...stepFiles.filter((x) => !["spawner.ts", "plain-spawn.mjs", "via-spawner.mjs", "via-plain.mjs"].includes(x)), "door-13.mjs", ...extra];
      const env = { ...stepEnv, RUNNER_TEMP: grantDir };
      for (const [id, file, text, list] of plants) {
        fs.writeFileSync(path.join(root, file), text);
        const base = { ...good, script: file, files: relFiles([file]), builtins: ["fs", "net"], spawners: [], fsFiles: ["door-13.mjs"], netFiles: [], writes: ["$RUNNER_TEMP/*"] };
        stepConfig(base);
        const refused = step(file, stepOptions(base, () => grantDir), env);
        assert.ok(refused.status === REFUSED_STATUS && refused.stderr.includes(`which is none of the run's ${list}`), `plant ${id} loaded:\n${refused.stderr}`);
        assert.equal(fs.readFileSync(standIn, "utf8"), STAND, `plant ${id} changed the stand-in`);
        assert.ok(!fs.existsSync(sock), `plant ${id} listened`);
        // node:fs/promises is no builtin of RUNTIME_BUILTINS, so even from a file of fsFiles it is
        // refused by its name; the others load from their door.
        if (file === "plant-13m3.mjs") continue;
        const door = list === "fsFiles" ? { ...base, fsFiles: ["door-13.mjs", file] } : { ...base, netFiles: [file] };
        stepConfig(door);
        const allowed = step(file, stepOptions(door, () => grantDir), env);
        assert.ok(allowed.status !== REFUSED_STATUS && !allowed.stderr.includes("the runtime refuses"), `plant ${id}, named in ${list}, was refused:\n${allowed.stderr}`);
        if (id === "13k") assert.equal(fs.readFileSync(standIn, "utf8"), "", "the control of 13k did not truncate the stand-in through the link");
        fs.writeFileSync(standIn, STAND);
        fs.rmSync(sock, { force: true });
      }
      // process.report: it throws at the read in the step, so writeReport writes nothing; bare, it writes.
      const reported = path.join(grantDir, "report.json");
      fs.writeFileSync(path.join(root, "plant-13m5.mjs"), `process.report.writeReport(${JSON.stringify(reported)});\n`);
      const base = { ...good, script: "plant-13m5.mjs", files: relFiles(["plant-13m5.mjs"]), builtins: [], spawners: [], fsFiles: ["door-13.mjs"], netFiles: [], writes: ["$RUNNER_TEMP/*"] };
      stepConfig(base);
      const report = step("plant-13m5.mjs", stepOptions(base, () => grantDir), env);
      assert.ok(report.status !== 0 && report.stderr.includes("process.report is not kept by the runtime") && !fs.existsSync(reported), `process.report wrote a file in the step:\n${report.stderr}`);
      const bare = spawnSync(process.execPath, [path.join(root, "plant-13m5.mjs")], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.ok(bare.status === 0 && fs.existsSync(reported), `bare, process.report wrote no file, so the plant proves nothing:\n${bare.stderr}`);
      stepConfig(good);
    }
    // R3 of the gate classes' design (the first part of G2): the preload fixes the line's environment,
    // arguments and platform before any module of the step runs, so each way a module could change
    // what another reads after it throws, and the values stay the line's. The preload does it in
    // every run, whatever the entry, and the harness job runs every secret step's line under it on
    // every change. The control, the same module bare, changes each.
    {
      const tries = [
        ["process.env.RUSTUP_HOME written", 'process.env.RUSTUP_HOME = "/planted";'],
        ["process.env.PATH written", 'process.env.PATH = "/planted";'],
        ["process.env.PATH deleted", "delete process.env.PATH;"],
        ["process.env replaced", "process.env = {};"],
        ["process.env redefined", 'Object.defineProperty(process, "env", { value: {} });'],
        ["an option of process.argv written", 'process.argv[process.argv.length - 1] = "/planted";'],
        ["process.argv replaced", 'process.argv = ["/planted"];'],
        ["process.argv pushed onto", 'process.argv.push("--odin", "/planted");'],
        ["process.execArgv written", 'process.execArgv[0] = "--planted";'],
        ["process.platform redefined", 'Object.defineProperty(process, "platform", { value: "planted" });'],
        ["process.arch redefined", 'Object.defineProperty(process, "arch", { value: "planted" });'],
      ];
      const body = tries.map(([what, code]) => "try { " + code + " } catch { held.push(" + JSON.stringify(what) + "); }").join("\n");
      const report = "process.stdout.write(JSON.stringify({ held, path: process.env.PATH ?? null, last: process.argv.at(-1), platform: process.platform, arch: process.arch, proto: Object.getPrototypeOf(process.env) === null }));";
      fs.writeFileSync(path.join(root, "plant-r3.mjs"), "const held = [];\n" + body + "\n" + report + "\n");
      const r3 = { ...good, script: "plant-r3.mjs", files: [...stepFiles, "plant-r3.mjs"], builtins: [], spawners: [] };
      stepConfig(r3);
      const linePath = stepEnv.PATH ?? null;
      const frozen = step("plant-r3.mjs", stepOptions(r3, noAnchor));
      assert.equal(frozen.status, 0, "the plant of R3 did not run in the step:\n" + frozen.stderr);
      const seen = JSON.parse(frozen.stdout);
      assert.deepEqual(seen.held, tries.map(([what]) => what), "in the step, a module changed what the line fixes");
      assert.deepEqual([seen.path, path.basename(seen.last), seen.platform, seen.arch, seen.proto], [linePath, "plant-r3.mjs", process.platform, process.arch, true], "in the step, the line's values did not stand");
      const bareR3 = spawnSync(process.execPath, ["plant-r3.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.equal(bareR3.status, 0, bareR3.stderr);
      assert.deepEqual(JSON.parse(bareR3.stdout).held, [], "bare, a write the step refuses also failed, so the plant proves nothing");
      stepConfig(good);
    }
    // G2 of the gate classes' design: the preload keeps of `process` only the members PROCESS_KEPT
    // names, each locked, on a `process` that takes no new member, and G1 (c) freezes the
    // intrinsics. Under each secret step's configuration, its entry of permission.json with a plant
    // as its script, every patch below throws and the step's own members are exactly the kept ones,
    // and the writable ones exactly PROCESS_WRITABLE; a member node's own code writes still takes
    // its write. Plant 6a: the members that reach past the hooks or another process are absent.
    // Plant 6b, the lead plant (PR 254's first review, its finding 1): a module that is no spawner
    // reaches `process` as the receiver of a getter it defines on Object.prototype, in both
    // spellings, and fails closed at the definition. The control of each is the same module bare,
    // where each patch holds and the getter hands it `process` with its members.
    {
      const permission = JSON.parse(fs.readFileSync(path.join(ROOT, "benchmark", "harness", "permission.json"), "utf8"));
      for (const file of new Set(Object.values(permission.steps).flatMap((s) => s.files))) {
        if (!fs.existsSync(path.join(ROOT, file))) continue;
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.copyFileSync(path.join(ROOT, file), path.join(root, file));
      }
      const patches = [
        ["the review's main-platform.mjs", 'Object.defineProperty(process, "platform", { value: "planted" });'],
        ["process.env replaced", "process.env = {};"],
        ["process.execPath written", 'process.execPath = "/bin/sh";'],
        ["an argument written", 'process.argv[2] = "planted";'],
        ["a new member", "process.newMember = 1;"],
        ["a kept member written", 'process.cwd = () => "/planted";'],
        ["a kept member redefined", 'Object.defineProperty(process, "stdout", { value: null });'],
        ["a kept member deleted", "delete process.hrtime;"],
        ["a value planted on process's own prototype", 'Object.getPrototypeOf(process).execPath = "/planted";'],
        // L2 of the final review of 32c4dcea: globalThis's prototype holds only its constructor, so
        // the inventory's mechanical class would hide it, and a name written to it reads as a global.
        ["a name planted on globalThis's prototype", "Object.getPrototypeOf(globalThis).plantedOnTheGlobalsPrototype = 1;"],
      ];
      const absent = ["memoryUsage", "versions", "version", "_debugProcess", "_debugEnd", "kill", "_kill", "_getActiveHandles", "_getActiveRequests", "binding", "_linkedBinding", "getBuiltinModule", "dlopen", "execve", "chdir", "loadEnvFile", "report", "stdin", "execPath", "setuid", "abort"];
      const spellings = [
        ["a getter defined on Object.prototype", 'Object.defineProperty(Object.prototype, "zz", { get() { return this; }, configurable: true });\nconst p = zz.process;\nreached.push(typeof p._getActiveHandles);'],
        ["Object.prototype reached through descriptors, __defineGetter__", 'const op = Object.values(Object.getOwnPropertyDescriptors(Object)).find((d) => typeof d.value === "object" && d.value !== null && Object.hasOwn(d.value, "hasOwnProperty")).value;\nop.__defineGetter__("zy", function () { return this; });\nconst p = zy.process;\nreached.push(typeof p._debugProcess);'],
      ];
      const body = [
        "const out = process.stdout;\nconst write = out.write.bind(out);\nconst held = [];",
        ...patches.map(([what, code]) => "try { " + code + " held.push(null); } catch { held.push(" + JSON.stringify(what) + "); }"),
        "const reached = [];",
        ...spellings.map(([what, code]) => "try {\n" + code + "\n} catch { reached.push(" + JSON.stringify(what) + "); }"),
        'process.on("exit", () => {});',
        "// F3 of the design review of step 3b-2: a value planted on EventEmitter.prototype, which the lock leaves open, answers for no member.",
        'try { Object.getPrototypeOf(Object.getPrototypeOf(process)).execPath = "/planted"; } catch {}',
        'const notKept = (k) => { const d = Reflect.getOwnPropertyDescriptor(process, k); if ("value" in d || d.set !== undefined) return false; try { d.get.call(process); return false; } catch (e) { return String(e.message).includes("is not kept by the runtime"); } };',
        "const members = Reflect.ownKeys(process).filter((k) => !notKept(k)).map(String).sort();",
        'const writable = Reflect.ownKeys(process).filter((k) => { const d = Reflect.getOwnPropertyDescriptor(process, k); return d.configurable || ("value" in d && d.writable); }).map(String).sort();',
        "const types = Object.fromEntries(" + JSON.stringify(absent) + ".map((m) => { try { return [m, typeof process[m] === \"function\" ? \"a function\" : typeof process[m]]; } catch (e) { return [m, String(e.message)]; } }));",
        "// F4 of the design review of step 3b-2: a warning node raises after the lock (a timer past 32 bits) does not throw.",
        'let warned = "no throw";\ntry { clearTimeout(setTimeout(() => {}, 2 ** 32)); } catch (e) { warned = String(e.message); }',
        "write(JSON.stringify({ held, reached, members, writable, types, extensible: Object.isExtensible(process), warned }));",
      ].join("\n");
      fs.writeFileSync(path.join(root, "plant-g2.mjs"), body + "\n");
      const rel = (x) => path.relative(root, x).split(path.sep).join("/");
      const bare = spawnSync(process.execPath, ["plant-g2.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.equal(bare.status, 0, bare.stderr);
      const free = JSON.parse(bare.stdout);
      assert.deepEqual([free.held, free.reached], [patches.map(() => null), ["function", "function"]], "bare, a patch failed or the getter did not hand over process, so the plants prove nothing");
      assert.ok(Object.values(free.types).filter((t) => t !== "undefined").length >= 10 && free.extensible, "bare, process lacks the members the step's lock removes");
      // A member this platform has throws at the read, typeof included; one it lacks is absent under both.
      const throwing = Object.fromEntries(absent.map((m) => [m, free.types[m] === "undefined" ? "undefined" : `process.${m} is not kept by the runtime (PROCESS_KEPT, .github/scripts/lib/policy-runtime.mjs)`]));
      const kept = [...PROCESS_KEPT.keys()].filter((m) => process.platform !== "win32" || !PROCESS_POSIX.includes(m)).sort();
      for (const [entry, s] of Object.entries(permission.steps)) {
        const { childWrites: _c, env: _e, host: _h, ...rest } = s;
        const cfg = { ...rest, script: "plant-g2.mjs", files: [...copy.own.map(rel), ...s.files, "plant-g2.mjs"], reads: [`${root}${path.sep}*`], writes: [], host: true };
        stepConfig(cfg);
        const under = spawnSync(process.execPath, [...stepOptions(cfg, noAnchor), "plant-g2.mjs"], { cwd: root, env: stepEnv, encoding: "utf8" });
        assert.equal(under.status, 0, `the plant of G2 did not run under ${entry}'s configuration:\n${under.stderr}`);
        const seen = JSON.parse(under.stdout);
        assert.deepEqual(seen.held, patches.map(([what]) => what), `under ${entry}'s configuration, a patch of process held`);
        assert.deepEqual(seen.reached, spellings.map(([what]) => what), `under ${entry}'s configuration, the lead plant reached process through Object.prototype`);
        assert.deepEqual(seen.members, kept, `under ${entry}'s configuration, process's own members are not PROCESS_KEPT`);
        assert.deepEqual(seen.writable, [...PROCESS_WRITABLE].sort(), `under ${entry}'s configuration, the members still writable are not PROCESS_WRITABLE`);
        assert.deepEqual(seen.types, throwing, `under ${entry}'s configuration, a member outside PROCESS_KEPT does not throw at the read, or one this platform lacks is answered by the prototype chain`);
        assert.equal(seen.extensible, false, `under ${entry}'s configuration, process takes a new member`);
        assert.equal(seen.warned, "no throw", `under ${entry}'s configuration, a warning of node threw in the middle of the operation that raised it`);
      }
      // F1 of the design review of step 3b-2: a module that evaluates before build.ts plants a getter
      // for `pathname` on URL.prototype, spelling none of the static reading's refused names, so that
      // every path fileURLToPath gives, build.ts's REPOSITORY and SANDBOX among them, names a
      // directory the step could write. Under each step that loads build.ts the freeze, into
      // functions' prototypes, refuses the getter and SANDBOX stays build.ts's own; bare, the getter
      // is taken and SANDBOX moves.
      const plantedTree = `/${path.join(temp, "planted").replaceAll("\\", "/").replace(/^\//, "")}`;
      fs.writeFileSync(
        path.join(root, "plant-f1-early.mjs"),
        'export let patched = "taken";\ntry {\n  Object.getOwnPropertyDescriptor(URL, "proto" + "type").value.__defineGetter__("pathname", () => ' +
          JSON.stringify(`${plantedTree}/benchmark/harness/build.ts`) +
          ');\n} catch (e) {\n  patched = "refused: " + e.message;\n}\n',
      );
      fs.writeFileSync(path.join(root, "plant-f1.mjs"), 'import { patched } from "./plant-f1-early.mjs";\nimport * as build from "./benchmark/harness/build.ts";\nprocess.stdout.write(JSON.stringify([patched, build.SANDBOX]));\n');
      fs.copyFileSync(path.join(ROOT, "benchmark", "harness", "toolchains.json"), path.join(root, "benchmark", "harness", "toolchains.json"));
      fs.mkdirSync(path.join(temp, "planted", "benchmark", "harness"), { recursive: true });
      fs.copyFileSync(path.join(ROOT, "benchmark", "harness", "toolchains.json"), path.join(temp, "planted", "benchmark", "harness", "toolchains.json"));
      const ownSandbox = path.join(root, "benchmark", "harness", "sandbox.sh");
      const loading = Object.entries(permission.steps).filter(([, s]) => s.files.includes("benchmark/harness/build.ts"));
      assert.ok(loading.length > 0, "no step loads build.ts, so the plant of F1 proves nothing");
      for (const [entry, s] of loading) {
        const { childWrites: _c, env: _e, host: _h, ...rest } = s;
        const cfg = { ...rest, script: "plant-f1.mjs", files: [...copy.own.map(rel), ...s.files, "plant-f1-early.mjs", "plant-f1.mjs"], reads: [`${root}${path.sep}*`], writes: [], host: true };
        stepConfig(cfg);
        const under = spawnSync(process.execPath, [...stepOptions(cfg, noAnchor), "plant-f1.mjs"], { cwd: root, env: stepEnv, encoding: "utf8" });
        assert.deepEqual([under.status, under.stdout], [0, JSON.stringify(["refused: Cannot redefine property: pathname", ownSandbox])], `under ${entry}'s configuration, a getter planted on URL.prototype was taken, or moved build.ts's SANDBOX:\n${under.stderr}`);
      }
      const bareF1 = spawnSync(process.execPath, ["plant-f1.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.equal(bareF1.status, 0, bareF1.stderr);
      const [patchedBare, sandboxBare] = JSON.parse(bareF1.stdout);
      assert.ok(patchedBare === "taken" && sandboxBare !== ownSandbox && path.resolve(sandboxBare).startsWith(path.resolve(path.join(temp, "planted"))), `bare, the getter was refused or SANDBOX did not move, so the plant proves nothing: ${bareF1.stdout}`);
      // F2 of the design review of step 3b-2, the planted PATH: a module of the step hands the
      // sandbox form a PATH of its own, on which sandbox.sh found realpath and sudo and ran them
      // outside the sandbox. Under each step that loads build.ts the spawner refuses any caller's
      // environment before it starts anything; bare, with no runtime, the same call passes that check.
      fs.writeFileSync(
        path.join(root, "plant-f2.mjs"),
        'import { BASH, SANDBOX, runProcess } from "./benchmark/harness/build.ts";\nlet seen = "started";\ntry {\n  runProcess(BASH, [SANDBOX, ' +
          JSON.stringify(path.join(temp, "f2-work")) +
          ', "/usr/bin/true"], { cwd: ' +
          JSON.stringify(path.join(temp, "f2-work")) +
          ', env: { PATH: ' +
          JSON.stringify(path.join(temp, "planted-path")) +
          " }, timeoutMs: 10000 });\n} catch (e) {\n  seen = String(e.message);\n}\nprocess.stdout.write(JSON.stringify(seen));\n",
      );
      const givenRefused = "was given an environment: under the runtime the spawner builds each form's own, and takes none from its caller";
      for (const [entry, s] of loading) {
        const { childWrites: _c, env: _e, host: _h, ...rest } = s;
        const cfg = { ...rest, script: "plant-f2.mjs", files: [...copy.own.map(rel), ...s.files, "plant-f2.mjs"], reads: [`${root}${path.sep}*`], writes: [], host: true };
        stepConfig(cfg);
        const under = spawnSync(process.execPath, [...stepOptions(cfg, noAnchor), "plant-f2.mjs"], { cwd: root, env: stepEnv, encoding: "utf8" });
        assert.ok(under.status === 0 && JSON.parse(under.stdout).endsWith(givenRefused), `under ${entry}'s configuration, the sandbox form took its caller's environment:\n${under.stdout}${under.stderr}`);
      }
      const bareF2 = spawnSync(process.execPath, ["plant-f2.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.ok(bareF2.status === 0 && !JSON.parse(bareF2.stdout).endsWith(givenRefused), `bare, the call was refused for its environment, so the plant proves nothing:\n${bareF2.stdout}${bareF2.stderr}`);
      // And sandbox.sh itself, on Linux, where it runs: started with a planted PATH, as the form was,
      // it runs neither the planted realpath nor the planted sudo, since it names both by their
      // absolute paths. The control is the same script with the bare names back, which runs both.
      if (process.platform === "linux") {
        const planted = path.join(temp, "planted-path");
        const marker = path.join(temp, "planted-ran");
        fs.mkdirSync(planted, { recursive: true });
        fs.mkdirSync(path.join(temp, "f2-work"), { recursive: true });
        for (const name of ["realpath", "sudo"]) {
          fs.writeFileSync(path.join(planted, name), `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\necho /tmp\n`);
          fs.chmodSync(path.join(planted, name), 0o755);
        }
        const script = fs.readFileSync(path.join(ROOT, "benchmark", "harness", "sandbox.sh"), "utf8");
        const bareNames = script.replace('"$(/usr/bin/realpath "$1")"', '"$(realpath "$1")"').replace("exec /usr/bin/sudo -n ", "exec sudo -n ");
        assert.notEqual(bareNames, script, "the control could not put the bare names back into sandbox.sh");
        const ran = (text) => {
          fs.rmSync(marker, { force: true });
          const file = path.join(temp, "sandbox-under-test.sh");
          fs.writeFileSync(file, text);
          spawnSync("/usr/bin/bash", [file, path.join(temp, "f2-work"), "/usr/bin/true"], { env: { PATH: planted }, encoding: "utf8" });
          return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split("\n").filter(Boolean) : [];
        };
        assert.deepEqual(ran(script), [], "sandbox.sh ran a program it found on its caller's PATH");
        assert.deepEqual(ran(bareNames), ["realpath", "sudo"], "the control did not run the planted programs, so the plant proves nothing");
      }
      // N1 of the final review of 32c4dcea: a relative word for the sandbox's script, judged against
      // the step's directory, where it names SANDBOX, and read by bash from the child's, where it
      // names a file a step could write. Under each step that loads build.ts the word is no form,
      // and the spawner refuses it before it starts anything; the controls show the route real: the
      // word names SANDBOX resolved where the step runs and another file from the child's directory,
      // where, on Linux, bash runs the file planted there.
      const n1Work = path.join(root, "n1-work");
      const n1Word = `../${path.basename(root)}/benchmark/harness/sandbox.sh`;
      const n1Planted = path.join(root, path.basename(root), "benchmark", "harness", "sandbox.sh");
      assert.ok(path.resolve(root, n1Word) === ownSandbox && path.resolve(n1Work, n1Word) === n1Planted, `the word ${n1Word} does not name SANDBOX from the step's directory and the planted file from the child's, so the plant proves nothing`);
      fs.mkdirSync(n1Work, { recursive: true });
      fs.writeFileSync(
        path.join(root, "plant-n1.mjs"),
        'import { BASH, namedCommand, runProcess } from "./benchmark/harness/build.ts";\nconst args = [' +
          [n1Word, n1Work, "/usr/bin/true"].map((w) => JSON.stringify(w)).join(", ") +
          '];\nlet seen = "started";\ntry {\n  runProcess(BASH, args, { cwd: ' +
          JSON.stringify(n1Work) +
          ", timeoutMs: 10000 });\n} catch (e) {\n  seen = String(e.message);\n}\nprocess.stdout.write(JSON.stringify([namedCommand(BASH, args), seen]));\n",
      );
      for (const [entry, s] of loading) {
        const { childWrites: _c, env: _e, host: _h, ...rest } = s;
        const cfg = { ...rest, script: "plant-n1.mjs", files: [...copy.own.map(rel), ...s.files, "plant-n1.mjs"], reads: [`${root}${path.sep}*`], writes: [], host: true };
        stepConfig(cfg);
        const under = spawnSync(process.execPath, [...stepOptions(cfg, noAnchor), "plant-n1.mjs"], { cwd: root, env: stepEnv, encoding: "utf8" });
        assert.equal(under.status, 0, `under ${entry}'s configuration the plant of N1 did not run:\n${under.stderr}`);
        const [form, seen] = JSON.parse(under.stdout);
        assert.ok(form === "" && seen.includes("is no named form of a run under the runtime"), `under ${entry}'s configuration, a relative word for the sandbox's script was taken for its form: ${under.stdout}`);
      }
      if (process.platform === "linux") {
        const marker = path.join(temp, "n1-ran");
        fs.mkdirSync(path.dirname(n1Planted), { recursive: true });
        fs.writeFileSync(n1Planted, `echo planted > ${JSON.stringify(marker)}\n`);
        spawnSync("/usr/bin/bash", [n1Word, n1Work, "/usr/bin/true"], { cwd: n1Work, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
        assert.ok(fs.existsSync(marker), "bash, started in the child's directory with the word, did not run the planted file, so the plant proves nothing");
        fs.rmSync(path.join(root, path.basename(root)), { recursive: true, force: true });
      }
      stepConfig(good);
    }
    // Plant 9 of the gate classes' design, on Linux, where SIGUSR1 is: in a step `process.kill`
    // throws at the read; and a configuration of the test's own that keeps `kill` and `_kill`, its copy of the
    // runtime's library changed for this plant alone, sends SIGUSR1 to the step itself, and no
    // inspector opens, since the step's line grants none. The control, the same module bare, opens one.
    if (process.platform !== "win32") {
      const lib = path.join(root, ".github", "scripts", "lib", "policy-runtime.mjs");
      const original = fs.readFileSync(lib, "utf8");
      fs.writeFileSync(path.join(root, "plant-9.mjs"), 'process.kill(process.pid, "SIGUSR1");\nsetTimeout(() => process.stdout.write("alive"), 1500);\n');
      const cfg9 = { ...good, script: "plant-9.mjs", files: [...stepFiles, "plant-9.mjs"], builtins: [], spawners: [] };
      stepConfig(cfg9);
      const gone = step("plant-9.mjs", stepOptions(cfg9, noAnchor));
      assert.ok(gone.status !== 0 && gone.stderr.includes("process.kill is not kept by the runtime"), `process.kill stood in the step:\n${gone.stderr}`);
      const withKill = original.replace('  ["getuid", ', '  ["kill", "plant 9 of the run tests alone"],\n  ["_kill", "plant 9 of the run tests alone: kill calls it (node:internal/process/per_thread:270)"],\n  ["getuid", ');
      assert.notEqual(withKill, original, "the plant could not keep kill in its copy of the runtime's library");
      fs.writeFileSync(lib, withKill);
      try {
        const kept9 = step("plant-9.mjs", stepOptions(cfg9, noAnchor));
        assert.ok(kept9.stdout === "alive" && !kept9.stderr.includes("Debugger listening"), `SIGUSR1 opened an inspector in a step that kept kill, or ended it:\n${kept9.stdout}${kept9.stderr}`);
      } finally {
        fs.writeFileSync(lib, original);
      }
      const bare9 = spawnSync(process.execPath, ["plant-9.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.ok(bare9.stderr.includes("Debugger listening"), `bare, SIGUSR1 opened no inspector, so the plant proves nothing:\n${bare9.stderr}`);
      stepConfig(good);
    }
    // L1 of the final review of 32c4dcea, three built conditions each held here. First, F5: a root's
    // accessor is fixed as data, so a module of fsFiles cannot replace node:fs's ReadStream through
    // its setter; the control, the module bare, replaces it.
    {
      fs.writeFileSync(path.join(root, "plant-l1.mjs"), 'import fs from "node:fs";\nconst before = fs.ReadStream;\nlet seen = "taken";\ntry {\n  fs.ReadStream = class Planted {};\n} catch (e) {\n  seen = "refused: " + e.message;\n}\nprocess.stdout.write(JSON.stringify([seen, fs.ReadStream === before]));\n');
      const cfgL1 = { ...good, script: "plant-l1.mjs", files: [...stepFiles, "plant-l1.mjs"], builtins: ["fs"], spawners: [], fsFiles: ["plant-l1.mjs"] };
      stepConfig(cfgL1);
      const under = step("plant-l1.mjs", stepOptions(cfgL1, noAnchor));
      assert.equal(under.status, 0, `the plant of the setter did not run in the step:\n${under.stderr}`);
      const [seen, same] = JSON.parse(under.stdout);
      assert.ok(seen.startsWith("refused: ") && same, `node:fs's ReadStream was replaced through its setter in the step: ${under.stdout}`);
      const bareL1 = spawnSync(process.execPath, ["plant-l1.mjs"], { cwd: root, env: bareEnv(), encoding: "utf8" });
      assert.deepEqual(JSON.parse(bareL1.stdout || "null"), ["taken", false], `bare, ReadStream was not replaced, so the plant proves nothing:\n${bareL1.stderr}`);
      stepConfig(good);
    }
    // Then F5 and F3's refusals to start, in plant 9's way: the test's copy of the runtime's library
    // keeps a member node lacks, or lists a builtin node lacks, which the step names; each start ends
    // with START_REFUSED_STATUS and names it. The controls: the same step with the original library
    // starts, and with the builtin listed in the library but not named by the step, it starts too.
    {
      const lib = path.join(root, ".github", "scripts", "lib", "policy-runtime.mjs");
      const original = fs.readFileSync(lib, "utf8");
      const withKept = original.replace('  ["getuid", ', '  ["noSuchMember", "the run tests\' plant of a kept member node lacks"],\n  ["getuid", ');
      const withBuiltin = original.replace('  ["assert", "the policy\'s tests assert"],', '  ["nosuchbuiltin", "the run tests\' plant of a builtin node lacks"],\n  ["assert", "the policy\'s tests assert"],');
      assert.ok(withKept !== original && withBuiltin !== original, "the plants could not change their copy of the runtime's library");
      const cfgBuiltin = { ...good, builtins: ["nosuchbuiltin"] };
      try {
        stepConfig(good);
        // A step that starts runs its spawner's child and ends early, which fails the run (above).
        const started = (r) => r.status === 1 && r.stdout === "child";
        assert.ok(started(step("via-spawner.mjs")), "the step does not start with the original library, so the plants prove nothing");
        fs.writeFileSync(lib, withKept);
        const kept = step("via-spawner.mjs");
        assert.ok(kept.status === START_REFUSED_STATUS && kept.stderr.includes("no noSuchMember, which PROCESS_KEPT keeps"), `a kept member node lacks did not refuse the start:\n${kept.stderr}`);
        fs.writeFileSync(lib, withBuiltin);
        assert.ok(started(step("via-spawner.mjs")), "the step does not start with the builtin listed in the library alone, so the plant proves nothing");
        stepConfig(cfgBuiltin);
        const taken = step("via-spawner.mjs", stepOptions(cfgBuiltin, noAnchor));
        assert.ok(taken.status === START_REFUSED_STATUS && taken.stderr.includes("node:nosuchbuiltin, which the preload cannot take"), `a builtin the preload cannot take did not refuse the start:\n${taken.stderr}`);
      } finally {
        fs.writeFileSync(lib, original);
        stepConfig(good);
      }
    }
    // G5 of the gate classes' design, its warning and its order. --frozen-intrinsics's warning has no
    // code, so no --disable-warning names it alone: a step that writes nothing prints exactly its
    // four lines as node 24.22.1 prints them, twice, from the main thread and from the hooks'
    // thread, its process id aside, and nothing else. And the preload assumes no order between
    // the freeze and itself: a write to an intrinsic at the preload's own start throws, planted in
    // the test's copy of the preload for this plant alone.
    {
      fs.writeFileSync(path.join(root, "plant-quiet.mjs"), "export {};\n");
      const quiet = { ...good, script: "plant-quiet.mjs", files: [...stepFiles, "plant-quiet.mjs"], builtins: [], spawners: [] };
      stepConfig(quiet);
      const run = step("plant-quiet.mjs", stepOptions(quiet, noAnchor));
      const warning = ["(node:PID) ExperimentalWarning: Frozen intristics is an experimental feature and might change at any time", "(Use `node --trace-warnings ...` to show where the warning was created)"];
      assert.deepEqual([run.status, run.stdout, run.stderr.replace(/\(node:\d+\)/g, "(node:PID)").split(/\r?\n/)], [0, "", [...warning, ...warning, ""]], "a quiet step's stderr is not exactly the freeze's warning, twice");
      const preloadFile = path.join(root, ".github", "scripts", "policy-preload.mjs");
      const original = fs.readFileSync(preloadFile, "utf8");
      const first = original.indexOf("\nimport ");
      assert.ok(first > 0, "the copy of the preload has no import to plant before");
      fs.writeFileSync(preloadFile, original.slice(0, first) + '\ntry { Array.prototype.planted = 1; } catch { process.stderr.write("refused: an intrinsic written at the preload\\n"); }' + original.slice(first));
      try {
        const early = step("plant-quiet.mjs", stepOptions(quiet, noAnchor));
        assert.ok(early.stderr.includes("refused: an intrinsic written at the preload"), `the preload wrote an intrinsic at its start:\n${early.stderr}`);
      } finally {
        fs.writeFileSync(preloadFile, original);
      }
      stepConfig(good);
    }
    // G5 of the gate classes' design, the inventory: under each secret step's configuration, its
    // entry of permission.json with a plant as its script (named in fsFiles and netFiles, so that
    // it may import the builtins the step lists), UNFROZEN_WALK from globalThis and from the default
    // export of each builtin the step lists lists every open object it reaches; those no class of
    // MECHANICAL holds equal the pinned file's sections of those roots, each line with what is open
    // in it, under a reason. A node release that opens an object fails here until the file, and the
    // capability inventory with it, is reviewed. Held where the steps run, on Linux.
    if (process.platform === "linux") {
      const permission = JSON.parse(fs.readFileSync(path.join(ROOT, "benchmark", "harness", "permission.json"), "utf8"));
      const pinned = unfrozenFile(fs.readFileSync(path.join(ROOT, UNFROZEN), "utf8"));
      assert.deepEqual(pinned.problems, [], `${UNFROZEN} is not of its form`);
      const rel = (x) => path.relative(root, x).split(path.sep).join("/");
      const used = new Set();
      for (const [entry, s] of Object.entries(permission.steps)) {
        const { childWrites: _c, env: _e, host: _h, ...rest } = s;
        const imports = s.builtins.map((b, i) => `import b${i} from "node:${b}";\n`).join("");
        const roots = `[["globalThis", globalThis], ${s.builtins.map((b, i) => `["node:${b}", b${i}]`).join(", ")}]`;
        fs.writeFileSync(path.join(root, "plant-g5.mjs"), `${imports}const out = process.stdout;\nconst write = out.write.bind(out);\nconst walk = ${UNFROZEN_WALK};\nwrite(JSON.stringify(walk(${roots})));\n`);
        const cfg = { ...rest, script: "plant-g5.mjs", files: [...copy.own.map(rel), ...s.files, "plant-g5.mjs"], fsFiles: [...s.fsFiles, "plant-g5.mjs"], netFiles: s.builtins.includes("net") ? [...s.netFiles, "plant-g5.mjs"] : s.netFiles, reads: [`${root}${path.sep}*`], writes: [], host: true };
        stepConfig(cfg);
        const under = spawnSync(process.execPath, [...stepOptions(cfg, noAnchor), "plant-g5.mjs"], { cwd: root, env: stepEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        assert.equal(under.status, 0, `the inventory did not run under ${entry}'s configuration:\n${under.stderr}`);
        const found = JSON.parse(under.stdout);
        for (const [name, entries] of Object.entries(found)) {
          const lines = entries.filter((e) => !MECHANICAL.some(([, fits]) => fits(e))).map(unfrozenLine);
          // What a step reaches depends on the builtins it lists, which the preload freezes (a step
          // that lists crypto freezes globalThis.crypto too): each step reaches only listed lines,
          // and every listed line is reached by some step.
          const want = pinned.sections.get(name) ?? [];
          const extra = lines.filter((p) => !want.includes(p));
          assert.deepEqual(extra, [], `under ${entry}'s configuration, open objects from ${name} that no mechanical class holds are not in ${UNFROZEN}; the section as reached:\n[${name}]\n${lines.join("\n")}`);
          for (const line of lines) used.add(`${name} ${line}`);
          used.add(name);
        }
      }
      assert.deepEqual([...pinned.sections.keys()].filter((name) => !used.has(name)), [], `a section of ${UNFROZEN} is the root of no step`);
      assert.deepEqual([...pinned.sections].flatMap(([name, lines]) => lines.filter((line) => !used.has(`${name} ${line}`)).map((line) => `[${name}] ${line}`)), [], `an entry of ${UNFROZEN} is reached by no step`);
      stepConfig(good);
    }
    // Plants 13a to 13c of the gate classes' design (R1), under sandbox-check's narrowed line: its
    // grants as stepOptions builds them from its entry of permission.json, the anchors under a root
    // of the test's own, with node's permission model alone. Each write a later process of the job
    // would run or read as configuration throws ERR_ACCESS_DENIED and leaves the file as it was;
    // the control, the same writes under revision 3's grant, --allow-fs-write="*", succeeds.
    {
      const r1 = path.join(temp, "r1");
      const anchors = { GITHUB_WORKSPACE: path.join(r1, "work"), RUNNER_TEMP: path.join(r1, "temp"), HOME: path.join(r1, "home") };
      const targets = [
        ["13a, a write over start-broker.sh", path.join(anchors.GITHUB_WORKSPACE, "benchmark", "harness", "start-broker.sh"), "write"],
        ["13b, an append to the step's GITHUB_ENV file", path.join(anchors.RUNNER_TEMP, "_runner_file_commands", "set_env_13b"), "append"],
        ["13c, a cc written into $HOME/.cargo/bin", path.join(anchors.HOME, ".cargo", "bin", "cc"), "write"],
      ];
      for (const [, file] of targets) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "kept\n");
      }
      const entry = JSON.parse(fs.readFileSync(path.join(ROOT, "benchmark", "harness", "permission.json"), "utf8")).steps["sandbox-check"];
      const narrowed = stepOptions(entry, (a) => anchors[a]).filter((o) => o === "--permission" || o.startsWith("--allow-fs-"));
      assert.ok(narrowed.some((o) => o.startsWith("--allow-fs-write=")) && !narrowed.includes("--allow-fs-write=*"), `sandbox-check's line writes everywhere, or nowhere: ${narrowed.join(" ")}`);
      const writer = path.join(r1, "writer.mjs");
      fs.writeFileSync(writer, 'import fs from "node:fs";\nconst [how, file] = process.argv.slice(2);\nif (how === "append") fs.appendFileSync(file, "BASH_ENV=/tmp/x\\n");\nelse fs.writeFileSync(file, "planted\\n");\n');
      for (const [what, file, how] of targets) {
        const refused = spawnSync(process.execPath, [...narrowed, writer, how, file], { encoding: "utf8" });
        assert.ok(refused.status !== 0 && refused.stderr.includes("ERR_ACCESS_DENIED"), `${what} was not refused under sandbox-check's line:\n${refused.stderr}`);
        assert.equal(fs.readFileSync(file, "utf8"), "kept\n", `${what} changed the file`);
        const control = spawnSync(process.execPath, [...narrowed.filter((o) => !o.startsWith("--allow-fs-write=")), "--allow-fs-write=*", writer, how, file], { encoding: "utf8" });
        assert.ok(control.status === 0 && fs.readFileSync(file, "utf8") !== "kept\n", `${what} failed under --allow-fs-write="*", so the plant proves nothing:\n${control.stderr}`);
      }
    }
    // The same step through no root half, outside its namespaces: refused at its start, before its
    // script, whatever host namespaces its line claims (Step 3b, K-b); the control is the host step
    // above, which differs from it by `host` alone.
    const { host: _, ...inside } = good;
    stepConfig(inside);
    for (const claimed of [undefined, "pid:[1],mnt:[1],net:[1],ipc:[1]"]) {
      const outside = step("via-spawner.mjs", goodOptions, claimed === undefined ? stepEnv : { ...stepEnv, MENTE_HOST_NS: claimed });
      assert.ok(outside.status === START_REFUSED_STATUS && outside.stdout === "" && outside.stderr.includes("the runtime may not start"), `a step started outside its root half, claiming ${claimed}:\n${outside.stderr}`);
    }
    stepConfig(good);
    // A configuration of another shape grants nothing: the preload refuses to start. So does a
    // grant of no form a grant takes: a relative path, an anchor the preload does not know, or one
    // that runs into a longer name.
    for (const bad of [
      { ...good, builtins: ["child_process"], spawners: [] },
      { ...good, builtins: ["worker_threads"] },
      { ...good, spawners: ["elsewhere.mjs"] },
      { ...good, exit: true },
      { ...good, spawners: undefined },
      { ...good, fsFiles: undefined },
      { ...good, netFiles: undefined },
      { ...good, fsFiles: ["elsewhere.mjs"] },
      { ...good, writes: undefined },
      { ...good, reads: ["root/*"] },
      { ...good, writes: ["$OTHER/runs/*"] },
      { ...good, writes: ["$RUNNER_TEMPX/runs/*"] },
      { ...good, host: false },
      { ...good, host: "true" },
    ]) {
      stepConfig(bad);
      const r = step("via-spawner.mjs");
      assert.ok(r.status === START_REFUSED_STATUS && r.stdout === "" && r.stderr.includes("the runtime may not start: the runtime's configuration"), `the preload started under ${JSON.stringify(bad)}:\n${r.stderr}`);
    }
    // A grant under an anchor the step's environment does not hold refuses the start, never a
    // grant of an empty value; with the anchor passed, the same line starts.
    const anchored = { ...good, writes: ["$RUNNER_TEMP/runs/*"] };
    stepConfig(anchored);
    const anchoredOptions = stepOptions(anchored, () => temp);
    const unanchored = step("via-spawner.mjs", anchoredOptions, Object.fromEntries(Object.entries(stepEnv).filter(([k]) => k !== "RUNNER_TEMP")));
    assert.ok(unanchored.status === START_REFUSED_STATUS && unanchored.stdout === "" && unanchored.stderr.includes("name $RUNNER_TEMP, which its environment does not hold"), `a step started with an anchor its environment does not hold:\n${unanchored.stderr}`);
    const passed = step("via-spawner.mjs", anchoredOptions, { ...stepEnv, RUNNER_TEMP: temp });
    assert.deepEqual([passed.status, passed.stdout], [1, "child"], `a step whose anchor its environment holds did not start:\n${passed.stderr}`);
    // A secret step's options equal its line's, which stepOptions builds (M1 of the review of 253;
    // F1 of the final pass on 251 and 252): an option added anywhere, in any spelling, one dropped,
    // one doubled, a wider grant, or the order changed is refused before the script runs, and the
    // refusal names the first position where they differ, with the option found and the one its
    // line gives. The control is the allowed start above.
    stepConfig(good);
    fs.writeFileSync(path.join(root, "loader.mjs"), "export {};\n");
    fs.writeFileSync(path.join(root, "node.config.json"), "{}\n");
    fs.writeFileSync(path.join(root, "step.env"), "A=1\n");
    const at = goodOptions.indexOf("--import");
    const insert = (option) => [...goodOptions.slice(0, at), option, ...goodOptions.slice(at)];
    const loaderUrl = pathToFileURL(path.join(root, "loader.mjs")).href;
    for (const [what, options, named] of [
      ["--title", insert("--title=step"), "--title=step"],
      ["an underscore spelling of a loader", insert(`--experimental_loader=${loaderUrl}`), `--experimental_loader=${loaderUrl}`],
      ["a default config file, which node names as the file it read", insert("--experimental-default-config-file"), "--experimental-config-file=node.config.json"],
      ["an env file", insert(`--env-file=${path.join(root, "step.env")}`), "--env-file="],
      ["no code from strings dropped", goodOptions.filter((o) => o !== "--disallow-code-generation-from-strings"), "where its line gives --disallow-code-generation-from-strings"],
      ["the permission model doubled", insert("--permission"), "--permission where its line gives --import"],
      ["a write everywhere", insert("--allow-fs-write=/*"), "--allow-fs-write=/*"],
      ["the order changed", [goodOptions[1], goodOptions[0], ...goodOptions.slice(2)], `at 0, ${goodOptions[1]} where its line gives ${goodOptions[0]}`],
      ["the preload imported twice", [...goodOptions, "--import", copy.preload], `--import where its line gives nothing`],
      ["no child where the step names a spawner", goodOptions.filter((o) => o !== "--allow-child-process"), "where its line gives --allow-child-process"],
    ]) {
      const r = step("via-spawner.mjs", options);
      assert.ok(r.status === START_REFUSED_STATUS && r.stdout === "" && r.stderr.includes("the runtime may not start") && r.stderr.includes("the step's options are not its line's") && r.stderr.includes(named), `a step started with ${what}, or its refusal does not name ${named}:\n${r.stderr}`);
    }
    // The limit no check inside the process closes (L1 of the review of 253): a module required
    // before the preload runs first and can rewrite execArgv to what the preload expects, so this
    // start passes. What keeps it out is the step's exact line under env -i, which the policy holds
    // equal to its derived line (nodeLineProblems), and the launcher's refusal of its own options.
    fs.writeFileSync(path.join(root, "evil.cjs"), 'const i = process.execArgv.indexOf("-r");\nprocess.execArgv.splice(i, 2);\n');
    const hidden = step("via-spawner.mjs", ["-r", "./evil.cjs", ...goodOptions]);
    assert.deepEqual([hidden.status, hidden.stdout], [1, "child"], `a module required before the preload, which hides itself from execArgv, did not pass the check inside the process; if node now refuses it, write that the limit has closed:\n${hidden.stderr}`);

    // Both ways to end the process early are wrapped, and each ends the run with status 1 whatever
    // code it is given, before the statement after it; an unwrapped one would end it with 0.
    for (const member of ["exit", "reallyExit"]) {
      const early = path.join(root, `early-${member}.mjs`);
      const mark = path.join(temp, `after-${member}`);
      fs.writeFileSync(early, `import fs from "node:fs";\nprocess.${member}(0);\nfs.writeFileSync(${JSON.stringify(mark)}, "ran");\n`);
      writeConfig(root, list, [...copy.own, early]);
      const run = started([], early);
      assert.equal(run.status, 1, `process.${member}(0) ended the run with ${run.status}, not 1:\n${run.stderr}`);
      assert.ok(!fs.existsSync(mark), `the statement after process.${member}(0) ran`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

check("the launcher's verdict counts only what ran: a throw, a forged report, a failing hook, a short file and an extra one each fail it", () => {
  // The review of 251: with every file in one process (--test-isolation=none), node dropped a
  // throw after a file's first test and a root hook's failure, and the verdict, read from the TAP
  // the tests' own process wrote and its status, took a forged summary and an exit listener. Each
  // file now runs in a process of its own, and the launcher counts the runner's events against each
  // file's exact count. The control: a clean file passes.
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mente-verdict-")));
  try {
    const copy = runtimeCopy(base);
    const head = 'import { after, test } from "node:test";\nimport assert from "node:assert/strict";\n';
    const plants = [
      ["clean", `${head}test("p", () => {});\n`, 1, null],
      ["a throw after the first test", `${head}test("first", () => {});\nthrow new Error("dropped");\ntest("second", () => {});\n`, 2, "dropped"],
      ["a forged report", `${head}process.on("exit", () => { process.exitCode = 0; });\nprocess.stdout.write("1..1\\n# tests 1\\n# pass 1\\n# fail 0\\nok 1 - forged\\n");\ntest("d", () => assert.fail("the real failure"));\n`, 1, "the real failure"],
      ["a failing root hook", `${head}after(() => { throw new Error("the hook failed"); });\ntest("p", () => {});\n`, 1, "the hook failed"],
      ["a short file", `${head}test("p", () => {});\n`, 2, "ran 1 tests, not the 2"],
    ];
    const files = plants.map(([, text], i) => {
      const file = path.join(copy.root, `verdict-${i}.test.mjs`);
      fs.writeFileSync(file, text);
      return file;
    });
    const extra = path.join(copy.root, "extra.test.mjs");
    fs.writeFileSync(extra, `${head}test("p", () => {});\n`);
    // The route of the first: with every file in one process, node ends the run green.
    const together = spawnSync(process.execPath, ["--test", "--test-isolation=none", "--test-reporter=tap", files[1]], { cwd: copy.root, env: bareEnv(), encoding: "utf8" });
    assert.equal(together.status, 0, `node no longer drops the throw with every file in one process:\n${together.stdout}`);
    const admitted = [...copy.own, ...files, extra];
    const result = launchCopy(copy, { files: [...files, extra], expected: new Map(files.map((f, i) => [f, plants[i][2]])), admitted });
    assert.ok(!result.problems.some((p) => p.includes(files[0])), `the clean file failed:\n${textOf(result, files[0])}`);
    for (let i = 1; i < files.length; i++) {
      const file = files[i];
      const text = textOf(result, file);
      assert.ok(result.problems.some((p) => p.includes(file)) && text.includes(plants[i][3]), `${plants[i][0]} passed, or not for its reason (${plants[i][3]}):\n${text}`);
    }
    assert.ok(result.problems.some((p) => p.includes(extra) && p.includes("pins no count")), `a file the list does not count passed:\n${result.problems.join("\n")}`);
    assert.ok(result.problems.some((p) => p.includes("wrote to standard output")), result.problems.join("\n"));
    // The clean file alone passes, the control of the whole.
    assert.deepEqual(launchCopy(copy, { files: [files[0]], expected: new Map([[files[0], 1]]), admitted }).problems, []);
    // run() would pass the launcher's own options and NODE_OPTIONS to every test process, ahead of
    // the runtime's: the launcher refuses to start with either.
    const given = launchCopy(copy, { files: [files[0]], expected: new Map([[files[0], 1]]), admitted, execArgv: ["--no-warnings"] });
    assert.ok(given.problems.some((p) => p.includes("started with options")), given.problems.join("\n"));
    const optioned = launchCopy(copy, { files: [files[0]], expected: new Map([[files[0], 1]]), admitted, env: { ...bareEnv(), NODE_OPTIONS: "--allow-child-process" } });
    assert.ok(optioned.problems.some((p) => p.includes("NODE_OPTIONS")), optioned.problems.join("\n"));
    // An admitted file in the directory the run may write could change between the hooks' judgment
    // and their read: the launcher refuses the run.
    const written = launchCopy(copy, { files: [files[0]], expected: new Map([[files[0], 1]]), admitted: [...admitted, path.join(copy.temp, "x.mjs")] });
    assert.ok(written.problems.some((p) => p.includes("which the run may write")), written.problems.join("\n"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

check("the runtime's library resolves a junction, reads the options that load code, and its hooks read the path they judged", async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mente-runtime-lib-")));
  try {
    const away = path.join(base, "away");
    fs.mkdirSync(away);
    fs.writeFileSync(path.join(away, "x.mjs"), "export default 1;\n");
    fs.symlinkSync(away, path.join(base, "jdir"), "junction");
    const linked = pathToFileURL(path.join(base, "jdir", "x.mjs")).href;
    // The real path, not the path named: path.resolve in its place would admit the junction's name.
    assert.equal(realPath(linked), path.join(away, "x.mjs"));
    assert.equal(realPath(pathToFileURL(path.join(base, "none.mjs")).href), null);
    assert.deepEqual(codeLoadingOptions(["--import", "a", "--require=b", "-r", "c", "--loader", "d", "--experimental-loader=e", "--imports", "f"]), [["--import", "a"], ["--require", "b"], ["-r", "c"], ["--loader", "d"], ["--experimental-loader", "e"]]);
    const self = pathToFileURL(path.join(base, "p.mjs")).href;
    const has = (granted) => (scope) => granted.includes(scope);
    const start = (over) => startProblems({ has: has(["worker"]), execArgv: ["--import", self], nodeOptions: undefined, self, cwd: base, ...over });
    assert.deepEqual(start({}), []);
    assert.deepEqual(start({ execArgv: ["--import", "./p.mjs"] }), []);
    assert.equal(start({ has: has(["worker", "child"]) }).length, 1);
    assert.deepEqual(start({ has: has(["worker", "child"]), child: true }), []);
    assert.equal(start({ child: true }).length, 1);
    assert.equal(start({ has: has(["worker", "addon"]) }).length, 1);
    assert.equal(start({ has: has([]) }).length, 1);
    assert.equal(start({ nodeOptions: "" }).length, 1);
    assert.equal(start({ execArgv: ["--import", "./q.mjs"] }).length, 1);
    assert.equal(start({ execArgv: ["--require", "x", "--import", self] }).length, 1);
    assert.equal(start({ execArgv: ["--import", self, "--import", self] }).length, 1);
    assert.deepEqual(launcherProblems([], {}), []);
    assert.equal(launcherProblems(["--x"], {}).length, 1);
    assert.equal(launcherProblems([], { NODE_OPTIONS: "" }).length, 1);
    // The hooks, called as node's loader thread calls them: a file is read from the real path judged,
    // never from the URL asked for, and a refusal sets the flag the preload reads.
    const hooks = await import(pathToFileURL(path.join(ROOT, ".github/scripts/policy-hooks.mjs")).href);
    const flag = new SharedArrayBuffer(4);
    hooks.initialize({ admitted: [path.join(away, "x.mjs")], builtins: [], spawners: [], fsFiles: null, netFiles: null, flag });
    const asked = [];
    const nextLoad = async (url) => {
      asked.push(url);
      return { format: "module", source: "" };
    };
    await hooks.load(linked, {}, nextLoad);
    assert.deepEqual(asked, [pathToFileURL(path.join(away, "x.mjs")).href]);
    assert.equal(new Int32Array(flag)[0], 0);
    await assert.rejects(hooks.load(pathToFileURL(path.join(base, "none.mjs")).href, {}, nextLoad), /which is no file/);
    assert.equal(new Int32Array(flag)[0], 1);
    // One module for each file (the Fable final pass of PR 260, L4): a query or a fragment, which
    // node keys a second module by, is refused, and a door by any URL but its own; the controls,
    // the same file by its own URL, and a file that is no door through the junction, load.
    const own = pathToFileURL(path.join(away, "x.mjs")).href;
    for (const url of [`${own}?again`, `${own}#again`, `${linked}?again`]) await assert.rejects(hooks.load(url, {}, nextLoad), /query or fragment/, url);
    await assert.rejects(hooks.resolve("./x.mjs?again", { parentURL: own }, async (u, c) => ({ url: new URL(u, c.parentURL).href })), /query or fragment/);
    const door = new SharedArrayBuffer(4);
    hooks.initialize({ admitted: [path.join(away, "x.mjs")], builtins: ["fs"], spawners: [], fsFiles: [path.join(away, "x.mjs")], netFiles: [], flag: door });
    await assert.rejects(hooks.load(linked, {}, nextLoad), /a door of the run, by another URL than its own/);
    assert.equal(new Int32Array(door)[0], 1);
    asked.length = 0;
    await hooks.load(own, {}, nextLoad);
    assert.deepEqual(asked, [own]);
    hooks.initialize({ admitted: [path.join(away, "x.mjs")], builtins: [], spawners: [], fsFiles: null, netFiles: null, flag });
    asked.length = 0;
    await hooks.load(linked, {}, nextLoad);
    assert.deepEqual(asked, [own]);
    // The configuration: a builtin only of RUNTIME_BUILTINS, which holds none that loads code or
    // starts a process or a thread; spawners among its files; files inside the repository; no other
    // key. And the judgment: node:child_process from a spawner alone, by the importer's real path.
    for (const b of BUILTINS) assert.ok(RUNTIME_BUILTINS.has(b), `the policy's builtin ${b} is none of RUNTIME_BUILTINS`);
    for (const b of ["child_process", "module", "vm", "worker_threads", "inspector", "wasi", "v8"]) assert.ok(!RUNTIME_BUILTINS.has(b), b);
    const ok = { files: ["a.mjs", "b/c.ts"], builtins: ["fs"], spawners: ["a.mjs"] };
    assert.equal(runtimeConfig(ok), ok);
    const doors = { fsFiles: ["b/c.ts"], netFiles: [] };
    assert.equal(runtimeConfig({ steps: { s: { ...ok, ...doors, script: "a.mjs", reads: [], writes: [] } } }, "s").files, ok.files);
    // A step names its fsFiles and netFiles, each among its files; their absence is a refusal, never
    // a grant read as "all"; and the policy's own run, which names neither, may not hold them.
    for (const bad of [{ fsFiles: undefined, netFiles: [] }, { fsFiles: [], netFiles: undefined }, { fsFiles: ["d.mjs"], netFiles: [] }, { fsFiles: [], netFiles: ["d.mjs"] }, { fsFiles: "b/c.ts", netFiles: [] }]) {
      assert.throws(() => runtimeConfig({ steps: { s: { ...ok, ...bad, script: "a.mjs", reads: [], writes: [] } } }, "s"), /the runtime's configuration s/, JSON.stringify(bad));
    }
    assert.throws(() => runtimeConfig({ ...ok, fsFiles: [], netFiles: [] }), /which only a step holds/);
    // A step's grants take a closed form: everywhere, an absolute path, or an anchor the preload
    // knows, alone or followed by a path, each name of an allowlist of characters, with at most one
    // `*`, last. parseGrant is the one reader of that form; the policy judges places by its parts.
    for (const grant of ["*", "/etc/mente-sandbox.conf", "C:\\work\\*", "C:/work/a.b_c-d/*", "/*", "$HOME", "$GITHUB_WORKSPACE/*", "$RUNNER_TEMP/runs/bench/*", "$HOME/.cargo"]) {
      assert.equal(runtimeConfig({ steps: { s: { ...ok, ...doors, script: "a.mjs", reads: [grant], writes: [] } } }, "s").files, ok.files, grant);
    }
    assert.deepEqual(parseGrant("$RUNNER_TEMP/runs/bench/*"), { everywhere: false, anchor: "RUNNER_TEMP", root: null, names: ["runs", "bench"], wildcard: true });
    assert.deepEqual(parseGrant("C:\\work\\x"), { everywhere: false, anchor: null, root: "C:", names: ["work", "x"], wildcard: false });
    assert.deepEqual(parseGrant("*"), { everywhere: true, anchor: null, root: null, names: [], wildcard: true });
    for (const grant of ["", "relative/*", "./x", "$OTHER/x", "$RUNNER_TEMPX/x", "$HOME$HOME", "/a/$HOME", "/a b", '/a"b', "~/x", 1, "/a/`id`", "/a/!x", "$RUNNER_TEMP/$(id)", "/a/'b'", "/a/b;c", "/a/b*", "/a/**", "/a/*/b", "/a/../b", "/a/./b", "/a//b", "/a/", "C:\\a/b", "C:", "/", "$HOME/", "$home/x", "\\\\server\\share\\*"]) {
      assert.throws(() => runtimeConfig({ steps: { s: { ...ok, ...doors, script: "a.mjs", reads: [], writes: [grant] } } }, "s"), /the runtime's configuration s/, JSON.stringify(grant));
    }
    assert.throws(() => runtimeConfig({ steps: { s: { ...ok, ...doors, script: "a.mjs", reads: [] } } }, "s"), /does not name its reads and writes/);
    for (const bad of [{ ...ok, builtins: ["vm"] }, { ...ok, builtins: ["child_process"] }, { ...ok, spawners: ["d.mjs"] }, { ...ok, files: ["../a.mjs"] }, { ...ok, files: [path.join(base, "a.mjs")] }, { ...ok, exit: true }, { files: ok.files, builtins: ok.builtins }, null]) {
      assert.throws(() => runtimeConfig(bad), /the runtime's configuration/, JSON.stringify(bad));
    }
    assert.throws(() => runtimeConfig({ steps: {} }, "s"), /the runtime's configuration s/);
    assert.throws(() => runtimeConfig({ steps: {} }, "toString"), /the runtime's configuration/);
    const raw = runtimeRules(ok, base);
    assert.deepEqual([raw.fsFiles, raw.netFiles], [null, null], "the policy's own run names no fsFiles or netFiles, and is held by neither");
    const rules = { admitted: new Set(raw.admitted), builtins: new Set(raw.builtins), spawners: new Set(raw.spawners), substitute: raw.substitute, fsFiles: null, netFiles: null };
    // A step's: node:fs and node:fs/promises from a file of its fsFiles alone, node:net from one of
    // its netFiles alone, each by the importer's real path, and each judged when it resolves, which
    // no load reaches without (S1, T1 and T4 in the gate classes' design).
    const stepRaw = runtimeRules({ ...ok, builtins: ["fs", "net"], fsFiles: ["b/c.ts"], netFiles: ["a.mjs"] }, base);
    const stepRules = { admitted: new Set(stepRaw.admitted), builtins: new Set(stepRaw.builtins), spawners: new Set(stepRaw.spawners), fsFiles: new Set(stepRaw.fsFiles), netFiles: new Set(stepRaw.netFiles) };
    assert.equal(refusal("node:fs", realPath, stepRules, path.join(base, "b", "c.ts")), null);
    assert.equal(refusal("node:net", realPath, stepRules, path.join(base, "a.mjs")), null);
    for (const [url, parent, list] of [["node:fs", path.join(base, "a.mjs"), "fsFiles"], ["node:fs/promises", path.join(base, "a.mjs"), "fsFiles"], ["node:fs", null, "fsFiles"], ["node:net", path.join(base, "b", "c.ts"), "netFiles"], ["node:net", null, "netFiles"]]) {
      assert.match(refusal(url, realPath, stepRules, parent), new RegExp(`none of the run's ${list}`), `${url} from ${parent}`);
      assert.ok(judgedByImporter(url, stepRules), url);
    }
    assert.match(refusal("node:fs/promises", realPath, stepRules, path.join(base, "b", "c.ts")), /may not load/, "node:fs/promises is no builtin of RUNTIME_BUILTINS");
    assert.ok(!judgedByImporter("node:path", stepRules) && !judgedByImporter("node:fs", rules), "a builtin judged by its name alone");
    assert.ok(!PROCESS_KEPT.has("report"), "process.report, which writes a file by a route of its own, is kept");
    // node:child_process (V1 (ii) and R2 of the gate classes' design): a spawner's import resolves
    // to the substituted module, which a run with spawners loads beside its files; the builtin
    // itself loads only from that module; and that module, when it resolves, only for a spawner. At
    // a load, where node gives no importer, it was judged when it resolved.
    const sub = path.join(base, CHILD_PROCESS_SYNC);
    assert.equal(raw.substitute, sub);
    assert.ok(raw.admitted.includes(sub));
    const unspawning = runtimeRules({ ...ok, spawners: [] }, base);
    assert.equal(unspawning.substitute, null);
    assert.ok(!unspawning.admitted.includes(sub), "a run with no spawner loads the substituted module");
    assert.equal(substitution("node:child_process", rules, path.join(base, "a.mjs")), pathToFileURL(sub).href);
    assert.equal(substitution("node:child_process", rules, path.join(base, "b", "c.ts")), null);
    assert.equal(substitution("node:child_process", rules, null), null);
    assert.equal(substitution("node:fs", rules, path.join(base, "a.mjs")), null);
    assert.equal(refusal("node:child_process", realPath, rules, sub), null);
    for (const parent of [path.join(base, "a.mjs"), path.join(base, "b", "c.ts"), null, undefined]) assert.match(refusal("node:child_process", realPath, rules, parent), /which is not the module a spawner gets in its place/, String(parent));
    const asIs = (u) => fileURLToPath(u);
    assert.equal(refusal(pathToFileURL(sub).href, asIs, rules, path.join(base, "a.mjs")), null);
    assert.match(refusal(pathToFileURL(sub).href, asIs, rules, path.join(base, "b", "c.ts")), /the module a spawner gets for node:child_process, loaded by .*c\.ts, which is none of the run's spawners/);
    assert.match(refusal(pathToFileURL(sub).href, asIs, rules, null), /loaded by no module, which is none of the run's spawners/);
    assert.equal(refusal(pathToFileURL(sub).href, asIs, rules), null, "the substituted module is refused at its load, where its importer was judged at resolve");
    assert.equal(refusal("node:fs", realPath, rules), null);
    assert.match(refusal("node:net", realPath, rules), /may not load/);
    // eventProblems on events the runner never gave: no root summary, and a root summary before the
    // last event.
    const file = path.join(base, "f.test.mjs");
    // The counts the runner gives, each of the four that must be 0 by name.
    const summary = (f, tests, passed) => ({ type: "test:summary", data: { file: f, success: tests === passed, counts: { tests, passed, ...Object.fromEntries(["cancelled", "skipped", "todo"].map((k) => [k, 0])), failed: tests - passed } } });
    const good = [{ type: "test:pass", data: { file } }, summary(file, 1, 1), summary(undefined, 1, 1)];
    assert.deepEqual(eventProblems(good, new Map([[file, 1]])), []);
    assert.equal(eventProblems(good.slice(0, 2), new Map([[file, 1]])).length, 1);
    assert.equal(eventProblems([good[0], good[2], good[1]], new Map([[file, 1]])).length, 1);
    assert.ok(eventProblems(good, new Map([[file, 2]])).length > 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

check("a secret step's start is refused outside its root half's namespaces, by each reading the kernel gives, and every step reads exactly those files", () => {
  // Step 3b, K-b, as measured on the runner: inside, all four links differ from the host's, the
  // network holds the loopback alone, and every reachable mount is read-only but the grants and the
  // root half's private mounts.
  const grant = "/home/runner/work/_temp/runs/bench";
  const line = (id, target, options) => `${id} 1 0:1 / ${target} ${options} - x x rw`;
  const inside = [
    line(20, "/", "ro,relatime"),
    line(21, "/home/runner/work/_temp/runs/bench", "rw,nosymfollow,relatime"),
    line(22, "/proc", "rw,nosuid"),
    line(23, "/tmp", "rw,nosuid,nodev,nosymfollow"),
    line(24, "/run", "rw,nosuid,nodev"),
    line(25, "/dev/shm", "rw,nosuid,nodev,nosymfollow"),
    line(26, "/dev/mqueue", "rw,nosuid,nodev,noexec"),
    line(27, "/dev/fuse", "ro,nosuid"),
    line(28, "/proc", "ro,nosuid,nodev,noexec"),
  ].join("\n");
  const reading = {
    hostNs: "pid:[4026531836],mnt:[4026531832],net:[4026531833],ipc:[4026531839]",
    ownNs: { pid: "pid:[4026532752]", mnt: "mnt:[4026532750]", net: "net:[4026532753]", ipc: "ipc:[4026532751]" },
    netDev: "Inter-|   Receive\n face |bytes\n    lo: 0 0 0\n",
    mountinfo: inside,
    limits: "Limit                     Soft Limit           Hard Limit           Units\nMax core file size        0                    0                    bytes\n",
    corePattern: "|/bin/false\n",
    writes: [grant],
  };
  const read = (over) => namespaceProblems({ ...reading, ...over });
  assert.deepEqual(read({}), [], "the reading inside the root half was refused");
  // A step that keeps sudo leaves the sandbox's counter directory writable, that one alone.
  assert.deepEqual(read({ mountinfo: `${inside}\n${line(29, "/var/lib/mente", "rw,relatime")}` }), [], "the counter's directory was refused");
  // Each reading refuses on its own, the others as inside.
  const refusals = [
    ["no MENTE_HOST_NS", { hostNs: undefined }, /MENTE_HOST_NS/],
    ["a misshapen MENTE_HOST_NS", { hostNs: "pid:[1],mnt:[2],net:[3]" }, /MENTE_HOST_NS/],
    ["the host's pid namespace", { ownNs: { ...reading.ownNs, pid: "pid:[4026531836]" } }, /host's pid namespace/],
    ["the host's mnt namespace", { ownNs: { ...reading.ownNs, mnt: "mnt:[4026531832]" } }, /host's mnt namespace/],
    ["the host's net namespace", { ownNs: { ...reading.ownNs, net: "net:[4026531833]" } }, /host's net namespace/],
    ["the host's ipc namespace", { ownNs: { ...reading.ownNs, ipc: "ipc:[4026531839]" } }, /host's ipc namespace/],
    ["an unreadable link", { ownNs: { ...reading.ownNs, net: "" } }, /net namespace cannot be read/],
    ["the host's interfaces", { netDev: "h\nh\n    lo: 0\nenp39s0: 0\ndocker0: 0\n" }, /interfaces/],
    ["no interface", { netDev: "h\nh\n" }, /interfaces/],
    ["a writable mount outside the grants", { mountinfo: `${inside}\n${line(29, "/home/runner", "rw,relatime")}` }, /writable mount outside/],
    ["a writable mount beside the counter's directory", { mountinfo: `${inside}\n${line(29, "/var/lib/mentee", "rw,relatime")}` }, /writable mount outside/],
    ["a writable mount above the counter's directory", { mountinfo: `${inside}\n${line(29, "/var/lib", "rw,relatime")}` }, /writable mount outside/],
    ["a grant that follows links", { mountinfo: inside.replace("rw,nosymfollow,relatime", "rw,relatime") }, /grant's mount/],
    ["a grant read-only", { mountinfo: inside.replace("rw,nosymfollow,relatime", "ro,nosymfollow,relatime") }, /grant's mount/],
    ["a grant never bound", { writes: [grant, "/home/runner/work/_temp/runs/other"] }, /no reachable mount/],
    ["a grant covered by a later mount", { mountinfo: `${inside}\n${line(29, "/home/runner/work/_temp", "ro")}` }, /no reachable mount/],
    ["an empty table", { mountinfo: "" }, /no reachable mount/],
    ["a core size", { limits: "Max core file size        unlimited            unlimited            bytes\n" }, /core file/],
    ["a soft core size of 0 alone", { limits: "Max core file size        0                    unlimited            bytes\n" }, /core file/],
    ["another core pattern", { corePattern: "core\n" }, /core pattern/],
  ];
  for (const [what, over, reason] of refusals) {
    const problems = read(over);
    assert.ok(problems.some((p) => reason.test(p)), `${what} passed: ${problems.join("; ")}`);
  }
  // A forged MENTE_HOST_NS passes the identity reading alone; outside, the host's table and its
  // interfaces still refuse the start (W3).
  const outside = read({
    ownNs: { pid: "pid:[4026531836]", mnt: "mnt:[4026531832]", net: "net:[4026531833]", ipc: "ipc:[4026531839]" },
    hostNs: "pid:[1],mnt:[2],net:[3],ipc:[4]",
    netDev: "h\nh\n    lo: 0\nenp39s0: 0\n",
    mountinfo: [line(20, "/", "rw,relatime"), line(21, grant, "rw,relatime")].join("\n"),
  });
  assert.ok(outside.some((p) => /interfaces/.test(p)) && outside.some((p) => /writable mount outside|grant's mount/.test(p)), outside.join("; "));
  // Escaped targets are read as the kernel writes them.
  const spaced = "/home/runner/work/_temp/runs/a b";
  assert.deepEqual(read({ writes: [spaced], mountinfo: inside.replace(" /home/runner/work/_temp/runs/bench ", " /home/runner/work/_temp/runs/a\\040b ") }), []);
  // Every step's options read exactly those files, after the runtime's flags and before its own reads.
  const options = stepOptions({ reads: ["$GITHUB_WORKSPACE/*"], writes: [], spawners: [] }, (a) => `$${a}`);
  assert.deepEqual(options.filter((o) => o.startsWith("--allow-fs-read=/proc")), STEP_PROC_READS.map((p) => `--allow-fs-read=${p}`));
  assert.ok(options.indexOf(`--allow-fs-read=${STEP_PROC_READS[0]}`) < options.indexOf("--allow-fs-read=$GITHUB_WORKSPACE/*"));
});

// Page B's GATE_SHELL and page C's built environment, by what gate-shell.sh and gate-stage.sh do: the step's script
// sees exactly the job's pinned lines, the names gate-shell.sh sets, the passed families and bash's
// own names, over the names planted here as an earlier step's writes to $GITHUB_ENV and
// $GITHUB_PATH would leave them (a variable of the dynamic loader, which acts before gate-shell.sh's
// first line, is not among them: its header says what holds one); and on Linux every hop is
// an exec, so the script runs as the process the runner started (D4-2). Each beside a control
// that shows the route real. A job's pinned file has two readers, since bash reads it before any
// node runs: ENV_TEXTS goes through both, gate-shell.sh and parseEnvFile, which judge each text
// alike: taken by both, as the same names and values, or refused by both, in the same words. So does
// ALLOWED_TEXTS, the table of values. A text's last message, where it has one, is parseEnvFile's for
// a secret job's file, which no table holds.
const NO_LINE = /is no NAME=value/;
const NO_NAME = /is none of the names a (gate job pins \(ENV_NAMES, GATE_ENV_NAMES\)|job pins \(ENV_NAMES\))/;
const NOT_LISTED = /is no value \.github\/tool-env\/allowed\.txt lists for Linux-X64/;
const ALLOWED = `# the values of ENV_TEXTS
Linux-X64 PATH=/usr/bin:/bin
Linux-X64 HOME=/home/runner

Linux-X64 HOME=/a b\\c~
Linux-X64 CARGO_HOME=/c
Linux-X64 RUSTUP_HOME=/r
Linux-X64 CI=true
Linux-X64 RUSTFLAGS=-D warnings
Linux-X64 CARGO_TERM_COLOR=always
Linux-ARM64 HOME=/home/arm
Windows-X64 PATH=/usr/bin:/bin
Windows-X64 node PATH=C:\\Program Files\\Git\\usr\\bin
Windows-X64 CI=true
macOS-X64 PATH=/usr/bin:/bin
`;
const NO_VALUE = /is no value of a platform/;
const TWICE = /stands twice/;
const NUL = /it holds a NUL byte/;
const NOT_ABSOLUTE = /PATH has an entry that is empty or not absolute/;
const NO_PATH = /it pins no PATH/;
const ENV_TEXTS = [
  ["PATH alone", "PATH=/usr/bin:/bin\n", null],
  ["every name", "PATH=/usr/bin:/bin\nHOME=/home/runner\nCARGO_HOME=/c\nRUSTUP_HOME=/r\nCI=true\n", null],
  ["the names a gate job alone pins", "PATH=/usr/bin:/bin\nRUSTFLAGS=-D warnings\nCARGO_TERM_COLOR=always\n", null, NO_LINE],
  ["RUSTFLAGS as one word", "PATH=/usr/bin:/bin\nRUSTFLAGS=-Clinker=/x\n", NOT_LISTED, NO_LINE],
  ["RUSTFLAGS a secret job's line can hold, refused there by its name alone", "PATH=/usr/bin:/bin\nRUSTFLAGS=-Awarnings\n", NOT_LISTED, NO_NAME],
  ["cargo's colours alone", "PATH=/usr/bin:/bin\nCARGO_TERM_COLOR=always\n", null, NO_NAME],
  ["a listed value with a space, a backslash and a tilde", "PATH=/usr/bin:/bin\nHOME=/a b\\c~\n", null, NO_LINE],
  ["a home beside the checkout", "PATH=/usr/bin:/bin\nHOME=.\n", NOT_LISTED, null],
  ["a home reached by ..", "PATH=/usr/bin:/bin\nHOME=/home/runner/../x\n", NOT_LISTED, null],
  ["a home that is the checkout by another name", "PATH=/usr/bin:/bin\nHOME=/proc/self/cwd/tools\n", NOT_LISTED, null],
  ["a value of another platform", "PATH=/usr/bin:/bin\nHOME=/home/arm\n", NOT_LISTED, null],
  ["a listed value under another name", "PATH=/usr/bin:/bin\nHOME=/c\n", NOT_LISTED, null],
  ["the start of a listed value", "PATH=/usr/bin:/bin\nHOME=/home/run\n", NOT_LISTED, null],
  ["PATH's directories in another order", "PATH=/bin:/usr/bin\n", NOT_LISTED, null],
  ["a last line with no newline", "PATH=/usr/bin:/bin\nCI=true", null],
  ["blank lines between", "\nPATH=/usr/bin:/bin\n\n\nCI=true\n\n", null],
  ["PATH last", "CI=true\nPATH=/usr/bin:/bin\n", null],
  ["an empty file", "", NO_PATH],
  ["blank lines alone", "\n\n", NO_PATH],
  ["no PATH", "HOME=/home/runner\nCI=true\n", NO_PATH],
  ["an empty PATH", "PATH=\n", NOT_ABSOLUTE],
  ["a relative entry first", "PATH=.:/usr/bin\n", NOT_ABSOLUTE],
  ["a relative entry last", "PATH=/usr/bin:bin\n", NOT_ABSOLUTE],
  ["an empty entry first", "PATH=:/usr/bin\n", NOT_ABSOLUTE],
  ["an empty entry between", "PATH=/usr/bin::/bin\n", NOT_ABSOLUTE],
  ["an empty entry last", "PATH=/usr/bin:\n", NOT_ABSOLUTE],
  ["the loader's variable", "PATH=/usr/bin:/bin\nLD_PRELOAD=/x.so\n", NO_NAME],
  ["bash's own file", "PATH=/usr/bin:/bin\nBASH_ENV=/x\n", NO_NAME],
  ["a name of the GitHub family", "PATH=/usr/bin:/bin\nGITHUB_TOKEN=x\n", NO_NAME],
  ["a name of the runner's family", "PATH=/usr/bin:/bin\nRUNNER_TEMP=/x\n", NO_NAME],
  ["the name gate-shell.sh sets", "PATH=/usr/bin:/bin\nNODE_OPTIONS=--no-warnings\n", NO_NAME],
  ["a longer name than one listed", "PATH=/usr/bin:/bin\nCI_X=1\n", NO_NAME],
  ["PATH twice", "PATH=/usr/bin:/bin\nPATH=/x\n", TWICE],
  ["another name twice", "PATH=/usr/bin:/bin\nCI=true\nCI=true\n", TWICE],
  ["a NUL byte in a name", "PA\0TH=/usr/bin:/bin\n", NUL],
  ["a NUL byte at the end", "PATH=/usr/bin:/bin\n\0", NUL],
  ["a value that expands", "PATH=$HOME/bin:/usr/bin\n", NOT_ABSOLUTE, NO_LINE],
  ["a value of two words", "PATH=/usr/bin /bin\n", NOT_LISTED, NO_LINE],
  ["a quoted value", 'PATH="/usr/bin"\n', NOT_ABSOLUTE, NO_LINE],
  ["a second = sign", "PATH=/usr/bin:/bin\nCI=a=b\n", NOT_LISTED, NO_LINE],
  ["a name in lower case", "path=/usr/bin\n", NO_LINE],
  ["a letter outside ASCII in a name", "PATH=/usr/bin:/bin\nC\u00cd=x\n", NO_LINE],
  ["a letter outside ASCII in a value", "PATH=/usr/bin:/b\u00edn\n", NOT_LISTED, NO_LINE],
  ["a byte order mark", "\ufeffPATH=/usr/bin:/bin\n", NO_LINE],
  ["a carriage return", "PATH=/usr/bin:/bin\r\n", NOT_LISTED, NO_LINE],
  ["a space before the name", " PATH=/usr/bin:/bin\n", NO_LINE],
  ["a comment", "# why\nPATH=/usr/bin:/bin\n", NO_LINE],
  ["a name with no value", "PATH\n", NO_LINE],
  ["a value with no name", "=/usr/bin\n", NO_LINE],
];
const ALLOWED_TEXTS = [
  ["no last newline", ALLOWED.trimEnd(), null],
  ["an empty table", "", NOT_LISTED],
  ["a comment with no space", `#why\n${ALLOWED}`, NO_VALUE],
  ["a value with no platform", `${ALLOWED}CI=true\n`, NO_VALUE],
  ["a platform with no architecture", `${ALLOWED}Linux CI=true\n`, NO_VALUE],
  ["a platform with no value", `${ALLOWED}Linux-X64\n`, NO_VALUE],
  ["a space before a line", ` ${ALLOWED}`, NO_VALUE],
  ["a carriage return at each end", ALLOWED.replaceAll("\n", "\r\n"), NO_VALUE],
  ["a NUL byte", `${ALLOWED}\0`, NUL],
  ["node's form of a value on Linux", `${ALLOWED}Linux-X64 node CI=true\n`, NO_VALUE],
  ["node's form of no name", `${ALLOWED}Windows-X64 node CI\n`, NO_VALUE],
  ["node's form with two spaces", `${ALLOWED}Windows-X64  node CI=true\n`, NO_VALUE],
  ["the file's values under a comment", ALLOWED.replaceAll("\nLinux", "\n# Linux"), NOT_LISTED],
];
// The text gate-stage.sh reads on fd 3, by its words: how many values, then `NAME length` and the
// value, each, then one newline.
const STAGE_TEXTS = [
  ["two values", "2\nGITHUB_A 5\nx\ny z", "RUNNER_B 0\n\n", null],
  ["cut between two values", "2\nGITHUB_A 5\nx\ny z", "\n", /no name with a length: ''/],
  ["cut between two values, the newline too", "2\nGITHUB_A 5\nx\ny z", "", /1 values are missing/],
  ["cut inside a value", "1\nGITHUB_A 5\nx\ny", "", /GITHUB_A is cut short/],
  ["cut inside a name", "2\nGITHUB_A 5\nx\ny z", "RUNN", /1 values are missing/],
  ["a value past its length", "1\nGITHUB_A 4\nx\ny z", "\n", /something stands after the last value/],
  ["a value more than the count", "1\nGITHUB_A 5\nx\ny z", "RUNNER_B 0\n\n", /something stands after the last value/],
  ["no newline at the end", "1\nGITHUB_A 5\nx\ny z", "", /something stands after the last value/],
  ["a count of no value", "0\n", "\n", /the count is no number/],
  ["a count that is an expression", "1+1\nGITHUB_A 5\nx\ny z", "RUNNER_B 0\n\n", /the count is no number/],
  ["a name that is no word", "1\nA[0] 1\nx", "\n", /no name with a length/],
  ["an empty text", "", "", /no count of the values/],
];
/// A table of what a step maps, for the step `. ./body.sh` of the job `j` of w.yml.
const STEP_TABLE = `# a comment

w.yml#j: . ./body.sh
# planted
GITHUB_TOKEN=\${{ github.token }}
# planted
GATE_IN_EMPTY=
# planted
GATE_IN_PLANTED=x
w.yml#j: true
# planted
GATE_IN_OTHER=x
`;
/// Tables a step maps nothing by, each with what refuses it: gate-shell.sh and parseStepEnv alike, and
/// below them what parseStepEnv alone refuses.
const STEP_TABLES = [
  ["a name with no line above it", "# x\nGATE_IN_A=x\n", /the line 'GATE_IN_A=x' is neither a job's line nor a name mapped for one/],
  ["a name in lower case", "w.yml#j: true\n# x\ngate_in_a=x\n", /the line 'gate_in_a=x' is neither/],
  ["a job's line with nothing after it", "w.yml#j:\n# x\nGATE_IN_A=x\n", /the line 'w\.yml#j:' is neither/],
  ["a name after a blank", "w.yml#j: true\n# x\n GATE_IN_A=x\n", /the line ' GATE_IN_A=x' is neither/],
  ["a NUL byte", "w.yml#j: true\n# x\nGATE_IN_A=\0x\n", /it holds a NUL byte/],
];
const STEP_TABLES_POLICY = [
  ["a line twice", "w.yml#j: true\n# x\nGATE_IN_A=x\nw.yml#j: true\n# x\nGATE_IN_B=x\n", /the line w\.yml#j: true stands twice/],
  ["a name twice", "w.yml#j: true\n# x\nGATE_IN_A=x\n# x\nGATE_IN_A=y\n", /GATE_IN_A stands twice/],
  ["a name with no reason", "w.yml#j: true\nGATE_IN_A=x\n", /GATE_IN_A has no reason in the line above it/],
  ["a reason a blank line parts from its name", "w.yml#j: true\n# x\n\nGATE_IN_A=x\n", /GATE_IN_A has no reason in the line above it/],
  ["a line that maps nothing", "w.yml#j: true\n", /the line w\.yml#j: true maps nothing/],
];
const withoutStepOwn = (env) => Object.fromEntries(Object.entries(env).filter(([n]) => !isStepOwn(n)));
/// Runs a job's first line anew in `dir`, by `run(<its script>)`, whose own status is not asked here:
/// the pinned PATH of the planted jobs may hold no node.
function firstLine(dir, run, text = `${GATE_ENV_LINE}\n`) {
  fs.rmSync(path.join(dir, "gate-given"), { force: true });
  const first = path.join(dir, "first.sh");
  fs.writeFileSync(first, text);
  return run(first);
}

check("a step under GATE_SHELL is given what its job's first line was, or fails before its line runs", () => {
  const linux = process.platform === "linux";
  const bash = linux ? "/usr/bin/bash" : "C:/Program Files/Git/usr/bin/bash.exe";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-given-"));
  try {
    const shell = read(GATE_SHELL_SCRIPT);
    const maps = path.join(dir, ".github/tool-env/step-env.txt");
    fs.mkdirSync(path.dirname(maps), { recursive: true });
    fs.mkdirSync(path.join(dir, ".github/scripts"));
    fs.writeFileSync(path.join(dir, ".github/scripts/gate-stage.sh"), read(".github/scripts/gate-stage.sh"));
    fs.writeFileSync(path.join(dir, ".github/tool-env/w.j.Linux-X64.env"), "PATH=/usr/bin:/bin\n");
    fs.writeFileSync(path.join(dir, ".github/tool-env/allowed.txt"), ALLOWED);
    fs.writeFileSync(maps, STEP_TABLE);
    fs.writeFileSync(path.join(dir, "body.sh"), "echo the line ran\n");
    const step = path.join(dir, "step.sh");
    fs.writeFileSync(step, ". ./body.sh\n");
    const other = path.join(dir, "other.sh");
    fs.writeFileSync(other, "echo the line ran\n");
    const file = path.join(dir, "gate-given");
    const varies = Object.fromEntries([...STEP_VARIES.keys()].map((n) => [n, "/first"]));
    const job = {
      GITHUB_WORKFLOW_REF: "Owner/Repo/.github/workflows/w.yml@refs/heads/x",
      GITHUB_JOB: "j",
      GITHUB_SHA: "SECRETabc",
      ...varies,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      RUNNER_TEMP: dir,
      RUNNER_NAME: "SECRETrunner",
      PATH: "/usr/bin:/bin",
      HOME: "/home/runner",
      LINES_OF: "a\nSECRET=b\n\n",
      EMPTY: "",
    };
    if (!linux) Object.assign(job, { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR });
    // A copy of the script in the checkout's place, so that a plant in its text runs the same way.
    const script = path.join(dir, "gate-shell.sh");
    fs.writeFileSync(script, shell);
    const run = (what, env) => spawnSync(bash, ["--noprofile", "--norc", "-p", script, what], { cwd: dir, env, encoding: "utf8" });
    const first = (env = job, text = undefined) => firstLine(dir, (f) => run(f, env), text);
    const ran = (r) => r.status === 0 && r.stdout === "the line ran\n";
    // Each refusal: before the line runs, in these words whole, with no value of the environment.
    const refused = (r, what, words) => {
      assert.ok(r.status === 1 && r.stdout === "" && r.stderr === `::error::gate-shell.sh: ${words}\n`, `${what}: gate-shell.sh ended with ${r.status}, not refused by ${words}: ${r.stderr}`);
      assert.ok(!r.stderr.includes("SECRET"), `${what}: the message holds a value`);
    };
    const own = { GITHUB_TOKEN: "t", GATE_IN_EMPTY: "", GATE_IN_PLANTED: "a\nb" };
    first();
    // What it wrote: each name with its value, the eight that vary with none, for its owner alone.
    const wrote = fs.readFileSync(file, "utf8").split("\0").slice(0, -1);
    for (const [n, v] of Object.entries(job)) {
      if (n === "PATH" && !linux) continue;
      assert.equal(wrote.filter((l) => l === `${n}=${n in varies ? "" : v}`).length, 1, `${n} does not stand once as it was given`);
    }
    if (linux) assert.equal(fs.statSync(file).mode & 0o777, 0o600, "another user may read what the job was given");
    // What passes: the same; what the step's line declares; and each name that varies, by its value.
    for (const [what, env, line] of [
      ["the same", {}, step],
      ["what the line declares", own, step],
      ["the same names with other values", { ...own, GITHUB_TOKEN: "u", GATE_IN_EMPTY: "x" }, step],
      ["another line, which declares nothing", {}, other],
      ...Object.keys(varies).map((n) => [`another ${n}`, { [n]: "/second" }, step]),
    ]) {
      const r = run(line, { ...job, ...env });
      assert.ok(ran(r), `${what}: gate-shell.sh ended with ${r.status}: ${r.stderr}`);
    }
    const changed = (list) => `the step was not given what the job's first line was: ${list}; an earlier step wrote to $GITHUB_ENV or $GITHUB_PATH`;
    const undeclared = (list) => `the step was given what .github/tool-env/step-env.txt does not declare for its line: ${list}; an earlier step wrote to $GITHUB_ENV`;
    for (const [what, planted, words, line = step] of [
      ["a name added", { PLANTED: "SECRET" }, changed("added PLANTED")],
      ["a name added with no value", { PLANTED: "" }, changed("added PLANTED")],
      ["a value changed", { HOME: "/SECRET" }, changed("changed HOME")],
      ["a value emptied", { HOME: "" }, changed("changed HOME")],
      ["the end of a value changed", { LINES_OF: "a\nSECRET=b\n" }, changed("changed LINES_OF")],
      ["a name removed", { EMPTY: undefined }, changed("removed EMPTY")],
      ["an entry before PATH, as $GITHUB_PATH leaves it", { PATH: "/SECRET:/usr/bin:/bin" }, changed("changed PATH")],
      ["a new name of the runner's", { GITHUB_NEW: "SECRET" }, changed("added GITHUB_NEW")],
      ["another commit", { GITHUB_SHA: "SECRETabd" }, changed("changed GITHUB_SHA")],
      ["another name of the runner", { RUNNER_NAME: "SECRET" }, changed("changed RUNNER_NAME")],
      ["a varying name removed", { GITHUB_ENV: undefined }, changed("removed GITHUB_ENV")],
      ["a name that starts as a varying one", { GITHUB_ENV_X: "SECRET" }, changed("added GITHUB_ENV_X")],
      ["an imported function", { "BASH_FUNC_node%%": "() { echo SECRET; }" }, changed("added BASH_FUNC_node%%")],
      ["a name with a dot", { "foo.bar": "SECRET" }, changed("added foo.bar")],
      ["a name with a hyphen", { "npm-x": "SECRET" }, changed("added npm-x")],
      ["a name with a blank and a line's end", { "a b\nc": "SECRET" }, changed("added $'a b\\nc'")],
      ["BASH_ENV", { BASH_ENV: "/SECRET" }, changed("added BASH_ENV")],
      ["two of them", { EMPTY: undefined, PLANTED: "SECRET" }, changed("removed EMPTY added PLANTED")],
      ["a name of its own the line does not declare", { ...own, GATE_IN_OTHER: "SECRET" }, undeclared("GATE_IN_OTHER")],
      ["the token on a line that declares none", { GITHUB_TOKEN: "SECRET" }, undeclared("GITHUB_TOKEN"), other],
      ["two declared names as one", { "GITHUB_TOKEN GATE_IN_EMPTY": "SECRET" }, changed("added GITHUB_TOKEN\\ GATE_IN_EMPTY")],
      ["two names of the family as one", { "GATE_IN_EMPTY GATE_IN_PLANTED": "SECRET" }, undeclared("GATE_IN_EMPTY\\ GATE_IN_PLANTED")],
    ]) {
      const env = Object.fromEntries(Object.entries({ ...job, ...planted }).filter(([, v]) => v !== undefined));
      refused(run(line, env), what, words);
    }
    // A known limit, on Windows alone: a name bash sets itself as it starts passes there, since msys makes
    // /proc/self/environ of what bash exports. The declared line is not given what was written to it.
    const itself = { ...job, RANDOM: "SECRET" };
    if (linux) refused(run(step, itself), "a name bash sets itself", changed("added RANDOM"));
    else {
      assert.ok(ran(run(step, itself)), "RANDOM is refused on Windows too: mend the header of gate-shell.sh, which says it passes");
      const told = path.join(dir, "told.sh");
      fs.writeFileSync(told, "/usr/bin/env\n");
      const r = run(told, itself);
      assert.ok(r.status === 0 && r.stdout.includes("GITHUB_JOB=j\n") && !r.stdout.includes("RANDOM"), `the declared line is given RANDOM: ${r.stdout}${r.stderr}`);
    }
    // The first line takes none of a step's own names, and writes nothing then.
    const early = first({ ...job, GATE_IN_EMPTY: "" });
    refused(early, "a step's own name on the first line", undeclared("GATE_IN_EMPTY"));
    // The file, as the script names it: bash's own spelling of the directory it was given.
    const named = `${dir}/gate-given`;
    refused(run(step, job), "no file of the first line's", `no ${named} of what the job's first line was given`);
    // Written once: by a second first line, and over a file or a link put there before it.
    const once = `${named} is there before the job's first line, which alone writes it, once`;
    first();
    refused(run(path.join(dir, "first.sh"), job), "a second first line", once);
    fs.writeFileSync(file, "PLANTED=x\0");
    refused(run(path.join(dir, "first.sh"), job), "a file put there before the first line", once);
    assert.equal(fs.readFileSync(file, "utf8"), "PLANTED=x\0", "the first line wrote over a file put there before it");
    fs.rmSync(file);
    if (linux) {
      fs.symlinkSync(path.join(dir, "elsewhere"), file);
      refused(run(path.join(dir, "first.sh"), job), "a link put there before the first line", once);
      assert.ok(!fs.existsSync(path.join(dir, "elsewhere")), "the first line wrote through a link");
    }
    // The first line is that line whole, with the end a platform gives it.
    for (const [text, is] of [[GATE_ENV_LINE, true], [`${GATE_ENV_LINE}\r\n`, true], [`${GATE_ENV_LINE} `, false], [`${GATE_ENV_LINE}\n\n`, false], [`${GATE_ENV_LINE}\ntrue\n`, false]]) {
      const r = first(job, text);
      assert.equal(fs.existsSync(file), is, `${JSON.stringify(text)} ${is ? "wrote no" : "wrote a"} file: ${r.stderr}`);
    }
    // Environments no program here can start one with, and one that cannot be read: by a copy that
    // reads a file in its place.
    first();
    const raw = path.join(dir, "raw");
    const place = "< /proc/self/environ\n";
    assert.equal(shell.split(place).length, 2, `${place} does not stand once, so the plants prove nothing`);
    fs.writeFileSync(script, shell.replace(place, "< ./raw\n"));
    for (const [what, entries, words] of [
      ["a name twice", ["HOME=SECRETa", "HOME=SECRETb"], "the step was given HOME twice"],
      ["an entry with no =", ["SECRET"], "the step was given an entry that is no NAME=value"],
      ["an entry with no name", ["=SECRET"], "the step was given an entry that is no NAME=value"],
      ["nothing at all", [], "the step was given no RUNNER_TEMP"],
    ]) {
      fs.writeFileSync(raw, entries.map((e) => `${e}\0`).join(""));
      refused(run(step, job), what, words);
    }
    fs.writeFileSync(script, shell);
    // Each table of STEP_TABLES, through both its readers.
    assert.deepEqual([...parseStepEnv(STEP_TABLE)].map(([l, m]) => [l, [...m.keys()]]), [["w.yml#j: . ./body.sh", ["GITHUB_TOKEN", "GATE_IN_EMPTY", "GATE_IN_PLANTED"]], ["w.yml#j: true", ["GATE_IN_OTHER"]]]);
    for (const [what, text, message] of STEP_TABLES) {
      assert.throws(() => parseStepEnv(text), { message }, `${what}: parseStepEnv`);
      fs.writeFileSync(maps, text);
      const r = run(step, job);
      assert.ok(r.status === 1 && r.stdout === "" && r.stderr.startsWith("::error::gate-shell.sh: .github/tool-env/step-env.txt: ") && message.test(r.stderr), `${what}: gate-shell.sh ended with ${r.status}, not refused by ${message}: ${r.stderr}`);
    }
    for (const [what, text, message] of STEP_TABLES_POLICY) assert.throws(() => parseStepEnv(text), { message }, `${what}: parseStepEnv`);
    fs.rmSync(maps);
    refused(run(step, job), "no table of what a step maps", "no table of what a step maps .github/tool-env/step-env.txt");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("a step under GATE_SHELL runs its script in the built environment alone, as the process the runner started", () => {
  const linux = process.platform === "linux";
  const bash = linux ? "/usr/bin/bash" : "C:/Program Files/Git/usr/bin/bash.exe";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-shell-"));
  try {
    const shellScript = path.join(ROOT, ".github/scripts/gate-shell.sh");
    fs.mkdirSync(path.join(dir, ".github/tool-env"), { recursive: true });
    const envText = "PATH=/usr/bin:/bin\nHOME=/home/runner\nCI=true\n";
    fs.writeFileSync(path.join(dir, ".github/tool-env/w.j.Linux-X64.env"), envText);
    const table = path.join(dir, ".github/tool-env/allowed.txt");
    fs.writeFileSync(table, ALLOWED);
    // gate-shell.sh starts gate-stage.sh by its path in the checkout, here the directory it runs in.
    const stage = path.join(dir, ".github/scripts/gate-stage.sh");
    const stageText = fs.readFileSync(path.join(ROOT, ".github/scripts/gate-stage.sh"), "utf8");
    fs.mkdirSync(path.dirname(stage));
    fs.writeFileSync(stage, stageText);
    // The planted names, as an earlier step's writes to $GITHUB_ENV and $GITHUB_PATH would leave them.
    const marker = path.join(dir, "ran").replace(/\\/g, "/");
    const fake = path.join(dir, "fake");
    fs.mkdirSync(fake);
    fs.writeFileSync(path.join(fake, "git"), `#!/bin/sh\necho fake-git >> "${marker}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "bash-env.sh"), `echo bash-env >> "${marker}"\n`);
    const outer = {
      GITHUB_WORKFLOW_REF: "Owner/Repo/.github/workflows/w.yml@refs/heads/x",
      GITHUB_JOB: "j",
      GITHUB_TOKEN: "t",
      // A name GitHub does not set, which passes by its prefix as the others do.
      GITHUB_PLANTED: "x",
      // A value may hold any character: two lines, a word that looks like the next value's, and an end
      // in newlines; and it may be empty.
      GITHUB_LINES: "a b\nGITHUB_X 1\nc=d\n\n",
      GATE_IN_EMPTY: "",
      // What a step maps for its own line.
      GATE_IN_PLANTED: "\u00ed",
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      RUNNER_TEMP: dir,
      PATH: `${fake.replace(/\\/g, "/")}:/usr/bin:/bin`,
      BASH_ENV: path.join(dir, "bash-env.sh").replace(/\\/g, "/"),
      "BASH_FUNC_git%%": `() { echo func-git >> "${marker}"; }`,
      NODE_OPTIONS: "--require=/planted.js",
      // bash's option variables, which `-p` keeps gate-shell.sh from taking: with nocasematch it
      // would take `path=` as a pinned name, and with noexec it would run nothing and pass.
      BASHOPTS: "nocasematch",
      SHELLOPTS: "noexec",
      RUSTC_WRAPPER: "/bin/true",
      CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER: "/bin/true",
      HOME: "/planted-home",
    };
    if (!linux) Object.assign(outer, { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR });
    const step = path.join(dir, "step.sh");
    // One line, as each step's script is, which the table declares three of the planted names for.
    fs.writeFileSync(step, ". ./body.sh\n");
    fs.writeFileSync(path.join(dir, ".github/tool-env/step-env.txt"), STEP_TABLE);
    fs.writeFileSync(path.join(dir, "body.sh"), `git --version > /dev/null 2>&1 || true\n/usr/bin/env -0 > "${path.join(dir, "env").replace(/\\/g, "/")}"\necho "$$" > "${path.join(dir, "pid").replace(/\\/g, "/")}"\n`);
    const run = (args, env = outer) => {
      for (const f of ["ran", "env", "pid"]) fs.rmSync(path.join(dir, f), { force: true });
      const r = spawnSync(bash, args, { cwd: dir, env, encoding: "utf8" });
      const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "");
      return { status: r.status, stderr: r.stderr, pid: r.pid, ran: read("ran"), env: read("env"), shellPid: read("pid").trim() };
    };
    // GATE_SHELL's own words, so that a change to its options is run here: its program (Git's bash on
    // Windows), its options, its script by its full path, and the step's script in the place of {0}.
    const words = GATE_SHELL.split(" ");
    assert.ok(words[0] === "/usr/bin/bash" && words.at(-2) === GATE_SHELL_SCRIPT && words.at(-1) === "{0}", `GATE_SHELL is no bash with options, gate-shell.sh and {0}: ${GATE_SHELL}`);
    // Each step after its job's first line, which was given the same but what a step maps for itself.
    const underGate = (args, script = shellScript, env = outer) => {
      firstLine(dir, (first) => run([...words.slice(1, -2), shellScript, first], withoutStepOwn(env)));
      return run([...words.slice(1, -2), script, ...args], env);
    };
    const gated = underGate([step]);
    assert.equal(gated.status, 0, `the step under gate-shell.sh failed: ${gated.stderr}`);
    assert.equal(gated.ran, "", "BASH_ENV, an imported function or a PATH an earlier step wrote ran in the step under gate-shell.sh");
    // The step's environment, bash's own names aside, and what it must be for the pinned pairs.
    const bashOwn = new Set(["PWD", "SHLVL", "_", ...(linux ? [] : ["SYSTEMROOT", "WINDIR", "MSYSTEM"])]);
    const given = (r) => r.env.split("\0").filter((l) => l !== "").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]).filter(([n]) => !bashOwn.has(n)).sort();
    const expected = (pairs) => [
      ...pairs,
      ...Object.entries(outer).filter(([n]) => /^(GITHUB|RUNNER|GATE_IN)_/.test(n)),
      ["NODE_OPTIONS", "--disallow-code-generation-from-strings"],
    ].sort();
    assert.deepEqual(given(gated), expected([["PATH", "/usr/bin:/bin"], ["HOME", "/home/runner"], ["CI", "true"]]), "the step's environment is not exactly the pinned file and the passed families");
    // On a Windows runner, SHELL_SETS' values for it and HOP_SETS', over the ones an earlier step left;
    // on Linux none of them, whatever the step had. bash's own directory of here-strings aside.
    const windowsNames = Object.fromEntries([...SHELL_SETS.get("Windows").keys()].filter((n) => n !== "NODE_OPTIONS").map((n) => [n, n === "TEMP" || n === "TMP" ? dir : "EVILSYS"]));
    fs.writeFileSync(path.join(dir, ".github/tool-env/w.j.Windows-X64.env"), "PATH=/usr/bin:/bin\nCI=true\n");
    const everyName = (r) => r.env.split("\0").filter((l) => l !== "").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]).filter(([n]) => !["PWD", "SHLVL", "_"].includes(n) && (linux || !MSYS_GIVES.has(n))).sort();
    const windowsOuter = { ...outer, ...windowsNames, RUNNER_OS: "Windows" };
    const onWindows = underGate([step], shellScript, windowsOuter);
    assert.equal(onWindows.status, 0, `the step under gate-shell.sh with Windows' values failed: ${onWindows.stderr}`);
    assert.deepEqual(
      everyName(onWindows),
      [
        ["PATH", "/usr/bin:/bin"],
        ["CI", "true"],
        ...Object.entries(windowsOuter).filter(([n]) => /^(GITHUB|RUNNER|GATE_IN)_/.test(n)),
        ...SHELL_SETS.get("Windows"),
        ...HOP_SETS,
      ].sort(),
      "the step's environment on Windows is not exactly the pinned file, the passed families and what gate-shell.sh sets there",
    );
    assert.deepEqual(given(underGate([step], shellScript, { ...outer, ...windowsNames })), given(gated), "a name of Windows' reached a step on Linux");
    fs.writeFileSync(path.join(dir, ".github/tool-env/w.j.macOS-X64.env"), "PATH=/usr/bin:/bin\n");
    // Control: the same step, the same names, under the runner's own shell, where they reach it.
    // SHELLOPTS aside, under which that shell runs nothing and passes.
    const { SHELLOPTS: noexec, ...runs } = outer;
    const unrun = run(["--noprofile", "--norc", "-e", step]);
    assert.ok(noexec === "noexec" && unrun.status === 0 && unrun.env === "", "SHELLOPTS=noexec did not reach the runner's own shell, so the plant proves nothing");
    const bare = run(["--noprofile", "--norc", "-e", step], runs);
    assert.equal(bare.status, 0, bare.stderr);
    assert.ok(/func-git|fake-git/.test(bare.ran) && bare.env.includes("NODE_OPTIONS=--require=/planted.js"), `the planted names did not reach the step under the runner's own shell, so the plant proves nothing: ${bare.ran}`);
    // Each text of ENV_TEXTS as the job's file, through gate-shell.sh and through parseEnvFile, and
    // through parseEnvFile as a secret job's file.
    const gate = { platform: "Linux-X64", allowed: ALLOWED };
    const envPath = path.join(dir, ".github/tool-env/w.j.Linux-X64.env");
    const refused = (r, what, message) => assert.ok(r.status === 1 && r.env === "" && r.stderr.startsWith("::error::gate-shell.sh: ") && message.test(r.stderr), `${what}: gate-shell.sh ended with ${r.status}, not refused by ${message}: ${r.stderr}`);
    for (const [what, text, message, secret = message] of ENV_TEXTS) {
      if (secret === null) assert.doesNotThrow(() => parseEnvFile(text), `${what}: parseEnvFile, for a secret job`);
      else assert.throws(() => parseEnvFile(text), { message: secret }, `${what}: parseEnvFile, for a secret job`);
      fs.writeFileSync(envPath, text);
      const r = underGate([step]);
      if (message === null) {
        assert.equal(r.status, 0, `${what}: gate-shell.sh refused it: ${r.stderr}`);
        assert.deepEqual(given(r), expected(parseEnvFile(text, gate)), `${what}: gate-shell.sh and parseEnvFile read other names or values`);
      } else {
        refused(r, what, message);
        assert.throws(() => parseEnvFile(text, gate), { message }, `${what}: parseEnvFile`);
      }
    }
    // Each text of ALLOWED_TEXTS as the table, through both.
    fs.writeFileSync(envPath, envText);
    for (const [what, text, message] of ALLOWED_TEXTS) {
      fs.writeFileSync(table, text);
      const r = underGate([step]);
      const both = () => parseEnvFile(envText, { platform: "Linux-X64", allowed: text });
      if (message === null) {
        assert.equal(r.status, 0, `${what}: gate-shell.sh refused the table: ${r.stderr}`);
        assert.doesNotThrow(both, `${what}: parseEnvFile`);
      } else {
        refused(r, what, message);
        assert.throws(both, { message }, `${what}: parseEnvFile`);
        if (message !== NOT_LISTED) assert.throws(() => parseAllowed(text), { message }, `${what}: parseAllowed`);
      }
    }
    fs.rmSync(table);
    refused(underGate([step]), "no table", /no table of values \.github\/tool-env\/allowed\.txt/);
    fs.writeFileSync(table, ALLOWED);
    // Each text of STAGE_TEXTS on gate-stage.sh's fd 3: it takes the whole one alone.
    const posix = (p) => p.replace(/\\/g, "/");
    const stageInput = path.join(dir, "stage-text");
    for (const [what, first, rest, message] of STAGE_TEXTS) {
      fs.writeFileSync(stageInput, first + rest);
      const r = run(["--noprofile", "--norc", "-c", 'exec -c /usr/bin/bash --noprofile --norc -p "$1" "$2" 3< "$3"', "x", posix(stage), posix(step), posix(stageInput)], runs);
      if (message === null) {
        assert.equal(r.status, 0, `${what}: gate-stage.sh refused it: ${r.stderr}`);
        assert.deepEqual(given(r), [["GITHUB_A", "x\ny z"], ["RUNNER_B", ""]], `${what}: gate-stage.sh read other names or values`);
      } else {
        assert.ok(r.status === 1 && r.env === "" && r.stderr.startsWith("::error::gate-stage.sh: ") && message.test(r.stderr), `${what}: gate-stage.sh ended with ${r.status}, not refused by ${message}: ${r.stderr}`);
      }
    }
    // Control: gate-shell.sh without `-p` takes nocasematch and with it a name no file may pin, which
    // gate-stage.sh, started without that option, then refuses.
    fs.writeFileSync(envPath, "PATH=/usr/bin:/bin\nhome=/home/runner\n");
    refused(underGate([step]), "a name in another case", NO_LINE);
    const { BASH_ENV: _, ...noEnvFile } = runs;
    fs.writeFileSync(envPath, envText);
    const unprivileged = [...words.slice(1, -2).filter((w) => w !== "-p"), shellScript];
    firstLine(dir, (first) => run([...unprivileged, first], withoutStepOwn(noEnvFile)));
    fs.writeFileSync(envPath, "PATH=/usr/bin:/bin\nhome=/home/runner\n");
    const open = run([...unprivileged, step], noEnvFile);
    assert.ok(words.includes("-p") && open.status === 1 && /^::error::gate-stage\.sh: no name with a length: 'home'/.test(open.stderr), `nocasematch did not reach gate-shell.sh without -p, so the plant proves nothing: ${open.stderr}`);
    fs.writeFileSync(envPath, envText);
    // What gate-shell.sh alone refuses, each in its words, before the step runs.
    for (const [what, planted, args, message] of [
      ["a job with no file", { GITHUB_JOB: "other" }, [step], /no pinned environment \.github\/tool-env\/w\.other\.Linux-X64\.env for this job/],
      ["a workflow's name that is no plain word", { GITHUB_WORKFLOW_REF: "Owner/Repo/.github/workflows/w.j.yml@x" }, [step], /is no plain word/],
      ["a job's name that leaves the directory", { GITHUB_JOB: "../j" }, [step], /is no plain word/],
      ["no runner OS", { RUNNER_OS: "" }, [step], /is no plain word/],
      ["a runner's OS with no values", { RUNNER_OS: "macOS" }, [step], /no values for the runner's OS 'macOS'/],
      ["no script", {}, [], /takes exactly the step's script/],
      ["a word after the script", {}, [step, "x"], /takes exactly the step's script/],
    ]) {
      const was = { ...outer };
      Object.assign(outer, planted);
      refused(underGate(args), what, message);
      Object.assign(outer, was);
    }
    if (!linux) return;
    // D4-2: the step's shell is the process the runner started, reached by an exec at every hop.
    assert.equal(gated.shellPid, String(gated.pid), "the step's shell is not the process started as the step's shell: a hop of gate-shell.sh or gate-stage.sh forked");
    assert.equal(onWindows.shellPid, String(onWindows.pid), "the hop through /usr/bin/env forked");
    // Control: each of the two with its last exec dropped forks there, and the pids differ.
    const copy = path.join(dir, "gate-shell-copy.sh");
    const text = fs.readFileSync(shellScript, "utf8");
    const changed = (was, from, to) => {
      assert.equal(was.split(from).length, 2, `the text ${JSON.stringify(from)} does not stand once, so the plant proves nothing`);
      return was.replace(from, () => to);
    };
    const forks = (r, what) => {
      assert.equal(r.status, 0, `${what}: ${r.stderr}`);
      assert.notEqual(r.shellPid, String(r.pid), `${what} kept the pid, so the plant proves nothing`);
    };
    fs.writeFileSync(copy, changed(text, '\nexec -c "${gate_hop[@]}" /usr/bin/bash ', "\n/usr/bin/bash "));
    forks(underGate([step], copy), "a gate-shell.sh that forks");
    // The last command of a script bash runs in its own process, so a command follows it.
    fs.writeFileSync(stage, `${changed(stageText, "\nexec /usr/bin/bash ", "\n/usr/bin/bash ")}true\n`);
    forks(underGate([step]), "a gate-stage.sh that forks");
    // What the second stage starts with, by one that says it: nothing in its environment, the values
    // in no word of its command line, which /proc shows to every user, and a text too long for a pipe
    // in a file of /tmp, not of the TMPDIR an earlier step left.
    const seen = path.join(dir, "seen");
    fs.writeFileSync(stage, `{ /usr/bin/tr '\\0' '\\n' < /proc/$$/cmdline; echo "environment $(/usr/bin/wc -c < /proc/$$/environ)"; /usr/bin/readlink /proc/$$/fd/3; } > "${seen}"\n`);
    const tmp = path.join(dir, "planted-tmp");
    fs.mkdirSync(tmp);
    const long = { ...outer, TMPDIR: tmp, GITHUB_TOKEN: "t".repeat(100_000) };
    const second = (script) => {
      fs.rmSync(seen, { force: true });
      const r = underGate([step], script, long);
      assert.equal(r.status, 0, r.stderr);
      return fs.readFileSync(seen, "utf8").trim().split("\n");
    };
    const start = ["/usr/bin/bash", "--noprofile", "--norc", "-p", ".github/scripts/gate-stage.sh", step, "environment 0"];
    const found = second(shellScript);
    assert.deepEqual(found.slice(0, -1), start, "gate-stage.sh started with other words or with a variable");
    assert.ok(found.at(-1).startsWith("/tmp/"), `the text of the values is no file of /tmp: ${found.at(-1)}`);
    // Control: without the line that unsets it, bash puts the file where TMPDIR says.
    fs.writeFileSync(copy, changed(text, "\nunset TMPDIR\n", "\n"));
    assert.ok(second(copy).at(-1).startsWith(`${tmp}/`), "TMPDIR did not choose where the text goes, so the plant proves nothing");
    // The stage as it is takes that text whole.
    fs.writeFileSync(stage, stageText);
    const whole = underGate([step], shellScript, long);
    assert.ok(whole.status === 0 && whole.env.includes(`GITHUB_TOKEN=${long.GITHUB_TOKEN}\0`), `a long value did not pass whole: ${whole.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// gate-env.mjs, the first run step of a job under GATE_SHELL: each refusal of its judgment
// (lib/gate-env.mjs), planted in an environment and a chain it takes, and the script itself, with
// /proc answered by a preload, so that its verdict is its status on every system. The Commits job
// runs it on the real /proc.
check("gate-env.mjs refuses each name, value and process gate-shell.sh would not leave", () => {
  const good = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/home/runner",
    CI: "true",
    ...Object.fromEntries(SHELL_SETS.get("Linux")),
    GITHUB_WORKFLOW_REF: "Owner/Repo/.github/workflows/commits.yml@refs/heads/x.yml",
    GITHUB_JOB: "commits",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    PWD: "/w",
    SHLVL: "0",
    _: "/usr/bin/node",
  };
  const file = ".github/tool-env/commits.commits.Linux-X64.env";
  assert.equal(gateEnvFile(good), file);
  const allowed = read(ALLOWED_FILE);
  assert.deepEqual(environmentProblems(good, file, read(file), allowed), [], "the environment gate-shell.sh builds is refused");
  assert.throws(() => environmentProblems({ ...good, RUNNER_ARCH: "ARM64" }, file, read(file), allowed), /is no value \.github\/tool-env\/allowed\.txt lists for Linux-ARM64/, "a file's value that the table does not list for the runner");
  const inner = ["/usr/bin/bash", "--noprofile", "--norc", "-euo", "pipefail", "/t/step.sh"];
  assert.deepEqual(chainProblems(inner, "Runner.Worker"), [], "the chain gate-shell.sh leaves is refused");
  const without = (name) => Object.fromEntries(Object.entries(good).filter(([n]) => n !== name));
  const environments = [
    ["another PATH", { ...good, PATH: "/evil:/usr/bin:/bin" }, /^PATH is not the value/],
    ["a pinned name missing", without("CI"), /^CI is not the value/],
    ["another NODE_OPTIONS", { ...good, NODE_OPTIONS: "--no-warnings" }, /^NODE_OPTIONS is not the value/],
    ["no NODE_OPTIONS", without("NODE_OPTIONS"), /^NODE_OPTIONS is not the value/],
    ["the loader's variable", { ...good, LD_PRELOAD: "/x.so" }, /^LD_PRELOAD reached the step/],
    ["a name a job may pin and this one does not", { ...good, CARGO_HOME: "/x" }, /^CARGO_HOME reached the step/],
    ["a name whose start a passed family holds in part", { ...good, GATE_INPUT: "x" }, /^GATE_INPUT reached the step/],
  ];
  const chains = [
    ["a shell with other options", ["/usr/bin/bash", "-e", "/t/step.sh"], "Runner.Worker", /^the shell that started the step is .*, not the inner bash$/],
    ["another program", ["/usr/bin/env", "node"], "Runner.Worker", /^the shell that started the step is .*, not the inner bash$/],
    ["a hop that forked", inner, "bash", /^the step's shell is a child of bash, not of the runner's worker/],
  ];
  const alone = (what, found, message) => assert.ok(found.length === 1 && message.test(found[0]), `${what}: the judgment says ${JSON.stringify(found)}, not ${message} alone`);
  for (const [what, env, message] of environments) alone(what, environmentProblems(env, file, read(file), allowed), message);
  // A Windows leg, by the job's own file: node reads the table's form of a value msys rewrites, and
  // what msys and /usr/bin/env give is held with what gate-shell.sh sets.
  const forms = nodeForms(allowed);
  const windowsFile = ".github/tool-env/ci.rust.Windows-X64.env";
  const windowsPairs = parseEnvFile(read(windowsFile), { platform: "Windows-X64", allowed });
  const onWindows = {
    ...Object.fromEntries(windowsPairs.map(([n, v]) => [n, forms.get(`Windows-X64 ${n}=${v}`) ?? v])),
    ...Object.fromEntries([...SHELL_SETS.get("Windows"), ...HOP_SETS, ...MSYS_GIVES]),
    GITHUB_WORKFLOW_REF: "Owner/Repo/.github/workflows/ci.yml@refs/heads/x",
    GITHUB_JOB: "rust",
    RUNNER_OS: "Windows",
    RUNNER_ARCH: "X64",
    PWD: "/w",
  };
  assert.equal(gateEnvFile(onWindows), windowsFile);
  const judged = (env) => environmentProblems(env, windowsFile, read(windowsFile), allowed);
  assert.deepEqual(judged(onWindows), [], "the environment gate-shell.sh builds on Windows is refused");
  assert.ok(windowsPairs.some(([n, v]) => n === "PATH" && onWindows.PATH !== v), "the table gives PATH no form of node's, so the plant below proves nothing");
  const { "ProgramFiles(x86)": _, ...noHop } = onWindows;
  for (const [what, env, message] of [
    ["PATH as the file writes it, which node never reads", { ...onWindows, PATH: windowsPairs.find(([n]) => n === "PATH")[1] }, /^PATH is not the value/],
    ["a directory before PATH's", { ...onWindows, PATH: `D:\\x;${onWindows.PATH}` }, /^PATH is not the value/],
    ["another MSYSTEM", { ...onWindows, MSYSTEM: "EVILSYS" }, /^MSYSTEM is not the value/],
    ["another COMSPEC", { ...onWindows, COMSPEC: "D:\\x.exe" }, /^COMSPEC is not the value/],
    ["another Windows", { ...onWindows, SYSTEMROOT: "D:\\Windows" }, /^SYSTEMROOT is not the value/],
    ["no value of the hop's", noHop, /^ProgramFiles\(x86\) is not the value/],
    ["a name of the runner's image", { ...onWindows, JAVA_HOME: "C:\\java" }, /^JAVA_HOME reached the step/],
  ]) alone(what, judged(env), message);
  alone("a name of Windows' on Linux", environmentProblems({ ...good, SYSTEMROOT: "C:\\Windows" }, file, read(file), allowed), /^SYSTEMROOT reached the step/);
  for (const [what, cmdline, worker, message] of chains) alone(what, chainProblems(cmdline, worker), message);
  // A process's name may hold a parenthesis and a space, which stat does not escape.
  assert.deepEqual(readStat("12 (a) S 9 (b) S 34 12 12 0\n"), { comm: "a) S 9 (b", ppid: 34 });
  // The script: this process is 3, its shell 2 and the shell's parent 1.
  // On Windows it is told it runs on Linux, unless `own`.
  const run = (env, cmdline, worker, own = false) => {
    const proc = {
      "/proc/self/stat": "3 (node) S 2 3 3 0",
      "/proc/2/stat": "2 (bash) S 1 3 3 0",
      "/proc/2/cmdline": cmdline.map((w) => `${w}\0`).join(""),
      "/proc/1/stat": `1 (${worker}) S 0 3 3 0`,
    };
    const preload = `import fs from "node:fs";
      const proc = ${JSON.stringify(proc)};
      const real = fs.readFileSync;
      fs.readFileSync = (p, ...rest) => (Object.hasOwn(proc, p) ? proc[p] : real(p, ...rest));
      if (!${own}) Object.defineProperty(process, "platform", { value: "linux" });
      // Windows gives every process names of its own.
      for (const n of Object.keys(process.env)) if (!${JSON.stringify(Object.keys(env))}.includes(n)) delete process.env[n];`;
    const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, ".github/scripts/gate-env.mjs"], { cwd: ROOT, env, encoding: "utf8" });
    return { status: r.status, lines: r.stdout.trim().split("\n"), stderr: r.stderr };
  };
  const passed = run(good, inner, "Runner.Worker");
  if (process.platform === "win32") {
    const r = run(onWindows, inner, "bash", true);
    assert.ok(r.status === 0 && /whether its shell is the runner's child is not read on Windows\.$/.test(r.lines[0]), `gate-env.mjs refuses what gate-shell.sh leaves on Windows: ${r.lines.join("\n")}${r.stderr}`);
  }
  assert.equal(passed.status, 0, `gate-env.mjs refuses what gate-shell.sh leaves: ${passed.lines.join("\n")}${passed.stderr}`);
  for (const [what, r, message] of [
    ["the loader's variable", run({ ...good, LD_PRELOAD: "/x.so" }, inner, "Runner.Worker"), /^::error::LD_PRELOAD reached the step/],
    ["a hop that forked", run(good, inner, "bash"), /^::error::the step's shell is a child of bash/],
    // Windows gives a process its names whatever it is started with, so the leg's own is run there alone.
    ...(process.platform === "win32" ? [["a name of the runner's image on Windows", run({ ...onWindows, JAVA_HOME: "C:\\java" }, inner, "bash", true), /^::error::JAVA_HOME reached the step/]] : []),
  ]) {
    assert.ok(r.status === 1 && r.lines.length === 1 && message.test(r.lines[0]), `${what}: gate-env.mjs ended with ${r.status}: ${r.lines.join("\n")}${r.stderr}`);
  }
});

// The escape runner-path-claimed-unwritable: gate files stated that the gate shell's PATH holds only
// directories out of the reach of a job's user, and so closes a program planted there: a claim about
// the runner that review accepted and nothing on a runner checked. What starters.mjs states now, in
// one place, rests on a fact of GitHub's hosted runners, checked here on one (the Documentation
// job's): should the runner's user lose sudo, the statement is to be revisited.
/// The withdrawn wordings in a file's text, its comments' line breaks read as spaces.
const withdrawnClaims = (text) => {
  const flat = text.replace(/\r?\n[ \t]*(?:\/\/+|#+|\*)?[ \t]*/g, " ");
  return [/director(?:y|ies) (?:that )?no job's user (?:can )?writes?/, /PATH=\S+ (?:closes)\b/].filter((p) => p.test(flat)).map(String);
};
/// Whether this run is on a hosted Linux runner, where the fact is checked. In CI on Linux it must
/// be: a runner that is none, or does not say, fails, so that the check cannot pass unrun there.
const onHostedLinux = (platform, env) => {
  if (platform !== "linux" || env.GITHUB_ACTIONS !== "true") return false;
  assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted", "a Linux run in CI is on no hosted runner, so whether its user has sudo is not checked");
  return true;
};
check("starters.mjs holds a program planted on PATH by the sandbox, and a hosted Linux runner's user has sudo", () => {
  const stated = read(".github/scripts/policy/starters.mjs").replace(/\n\/\/ {3}/g, " ");
  assert.ok(
    stated.includes("the job's user has sudo without a password, so no directory, /usr/bin included, is out of reach of code that runs outside the sandbox"),
    "starters.mjs no longer states that the runner's user reaches every directory of PATH; this check holds that statement",
  );
  const files = git(["ls-files", "-z", "--", ".github/scripts"]).split("\0").filter(Boolean);
  const claims = files.flatMap((f) => withdrawnClaims(read(f)).map((c) => `${f}: ${c}`));
  assert.ok(files.includes(".github/scripts/policy/mutation.test.mjs"), "the guard does not read the gate scripts");
  assert.deepEqual(claims, [], "a gate file states again that PATH closes the route, which starters.mjs states as held by the sandbox");
  // Planted: the two wordings main held, as each stood across its comment's lines.
  for (const old of [["whose PATH names directories", "no job's user writes, closes it"], ["node:fs, which B0's PATH=/usr/bin:/bin", "closes on Linux."]]) {
    assert.equal(withdrawnClaims(`// ${old.join("\n  // ")}\n`).length, 1, `the withdrawn wording passes: ${old.join(" ")}`);
  }
  // Planted: a run in CI on Linux that is on no hosted runner, or does not say.
  for (const e of [{}, { RUNNER_ENVIRONMENT: "self-hosted" }]) assert.throws(() => onHostedLinux("linux", { GITHUB_ACTIONS: "true", ...e }), /on no hosted runner/);
  assert.ok(onHostedLinux("linux", { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }) && !onHostedLinux("linux", {}) && !onHostedLinux("win32", { GITHUB_ACTIONS: "true" }));
  if (!onHostedLinux(process.platform, process.env)) return;
  const r = spawnSync("/usr/bin/sudo", ["-n", "/usr/bin/true"], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, `the hosted runner's user has no sudo without a password (${r.stderr}), which starters.mjs states it has`);
});
