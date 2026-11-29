// tools/quick.mjs says, at the end of a listing and of a run, whether its checks read what a push
// sends: HEAD's tree, before the checks and after them; or a working tree that differs from it,
// with each entry of git's short status and each file git does not compare; or a tree that changed
// while the checks ran. A run that passes on a tree that stood still writes that tree's id into the
// git directory, and any other run takes it away. Each case runs the real script in a repository
// this test makes, its `origin/main` one commit back, with git's own configuration and the caller's
// GIT_ variables left out, and slots of its own, never the machine's.
//
// The checks' commands, cargo and npm, are shims put first on PATH, which pass, fail, change a file
// or commit as a case asks: on Windows cargo.cmd and npm.cmd, which capped.ps1 finds as
// applications, and elsewhere executable scripts.
//
//   node --test tools/quick.test.mjs
//
// CI runs it beside the workflow policy (ci.yml, Documentation). Each repository stands in for an
// installed copy of main's gates (briefs/gate-tools-from-main.md) with a refresh entry that passes,
// a hook entry that core.hooksPath names, and a runner entry that CARGO_TARGET_<target>_RUNNER
// names, so that quick.mjs runs its checks on every platform.
//
// The table of every refusal the tools print (local-limits.mjs, MESSAGES) is held here too, by facts
// written out in this file, since CI runs this file and not the local limits' own tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MESSAGES, hooksLine } from "./local-limits.mjs";

/// That `output` holds the whole message `said`, built from its one definition, and that the
/// message itself states each of `facts`: a fact is checked on the message alone, where no other
/// line of the output can supply it, and a change to the definition that drops one fails here.
function saysWhole(output, said, facts = []) {
  assert.ok(output.includes(said), `the output does not hold the whole message:\n${said}\n--- output:\n${output}`);
  for (const fact of facts) assert.ok(said.includes(fact), `the message does not state "${fact}":\n${said}`);
}

/// The code of a function's source with the text of its strings and template literals left out, so
/// that a test reads its operators, never its words.
///
/// BRANCH is what it reads as a branch in that code: `?`, `||`, `&&`, `if`, `switch`, and `[`, which
/// a lookup by index or by key takes (`[a, b][Number(c)]`, `({ a, b })[k]`), as does any array a
/// definition writes, which none needs. Its limit: a call that chooses passes it, to a helper that
/// branches or to a method such as `.at` or `.find`; the row's facts hold a form then, for the row's
/// own arguments only.
function codeOf(source) {
  let i = 0;
  let code = "";
  // Code, to its end or to the "}" that closes a template's expression.
  const readCode = () => {
    let depth = 0;
    while (i < source.length) {
      const c = source[i++];
      if (c === '"' || c === "'") {
        while (i < source.length && source[i] !== c) i += source[i] === "\\" ? 2 : 1;
        i++;
        code += " ";
      } else if (c === "`") readTemplate();
      else if (c === "{") (depth++, (code += c));
      else if (c === "}") {
        if (depth-- === 0) return;
        code += c;
      } else code += c;
    }
  };
  // A template literal's text, skipped, and the code of each of its expressions.
  const readTemplate = () => {
    while (i < source.length) {
      const c = source[i++];
      if (c === "\\") i++;
      else if (c === "`") return void (code += " ");
      else if (c === "$" && source[i] === "{") (i++, (code += " "), readCode());
    }
  };
  readCode();
  return code;
}
const BRANCH = /\?|\|\||&&|\[|\bif\b|\bswitch\b/;

// The table of MESSAGES (local-limits.mjs): one row for each entry, the arguments of a case and the
// facts its message states, each written out here, never built by the tools' own words, so that a
// definition that drops a fact, or takes another entry's words, fails. `tells` is the fact that
// tells the entry from every other.
const FORMS_ROOT = path.join(os.tmpdir(), "forms");
const FORMS_MAIN = path.join(FORMS_ROOT, "work");
const FORMS_GATES = path.join(FORMS_MAIN, ".git", "mente-gates");
const slashed = (p) => p.replace(/\\/g, "/");
const REFRESH = path.join(FORMS_GATES, "entry", "refresh.mjs");
const HOOKS = slashed(path.join(FORMS_GATES, "entry", "hooks"));
const TODAY_HOOKS = slashed(path.join(FORMS_MAIN, "tools", "git-hooks"));
const FORMER = "C:/former/.git/mente-gates/entry";
const CONFIG = path.join(FORMS_ROOT, "cargo-home", "config.toml");
const PLACE = `runs the bootstrap from the main checkout, ${FORMS_MAIN}:`;
const SETS_HOOKS = `Norman runs, once, in his own terminal:\n\ngit config core.hooksPath "${HOOKS}"\n`;
const RUNNER_OF_ANOTHER_PLACE = `cargo's runner names ${FORMER}/capped.mjs, a runner of another place, not this repository's`;
const FORMS = {
  refreshEndedWith: { args: [REFRESH, 1, FORMS_GATES], tells: `the refresh entry ${REFRESH} ended with 1, not a refusal of its own: an entry that cannot load`, facts: [PLACE] },
  refreshDidNotStart: { args: [REFRESH, "spawnSync C:\\nowhere\\node.exe ENOENT", FORMS_GATES], tells: `the refresh entry ${REFRESH} did not start: spawnSync C:\\nowhere\\node.exe ENOENT: an entry that cannot load`, facts: [PLACE] },
  copyNotInstalled: { args: [FORMS_GATES], tells: `local-limits: no copy of main's gates is installed in ${FORMS_GATES}, so until the bootstrap git finds no hook at the gates' entry and holds no raw push`, facts: [PLACE] },
  refreshEntryMissing: { args: [FORMS_GATES, REFRESH], tells: `a copy of main's gates is installed in ${FORMS_GATES}, but the refresh entry ${REFRESH} is missing, so nothing here runs until Norman`, facts: [PLACE] },
  hooksUnset: { args: [HOOKS], tells: "core.hooksPath is not set, not the gates' stable hook entry,", facts: [SETS_HOOKS] },
  hooksOther: { args: ["tools/git-hooks", HOOKS], tells: 'core.hooksPath is "tools/git-hooks", not the gates\' stable hook entry,', facts: [SETS_HOOKS] },
  hooksElsewhere: { args: [`${FORMER}/hooks`, HOOKS], tells: `core.hooksPath is "${FORMER}/hooks", the gates' hook entry of another place, not this repository's,`, facts: [SETS_HOOKS] },
  noPrePush: { args: [TODAY_HOOKS, FORMS_GATES], tells: `core.hooksPath names ${TODAY_HOOKS}, which holds no pre-push hook;`, facts: [PLACE] },
  runnerElsewhereVariable: { args: [`${FORMER}/capped.mjs`, FORMS_GATES], tells: `Norman sets the variable cargo reads over every file:\n\nCARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER=node ${slashed(FORMS_GATES)}/entry/capped.mjs --mente-only --\n`, facts: [RUNNER_OF_ANOTHER_PLACE] },
  runnerUnwritten: { args: [`${slashed(FORMS_GATES)}/entry/capped.mjs`], tells: "which is not written, so a test binary cargo starts would die on node's own error, and nothing here runs until it stands. Run node tools/quick.mjs (or node tools/cargo.mjs, or node tools/mn.mjs) again, whose start restores the entries", facts: [`cargo's runner names the gates' runner entry, ${slashed(FORMS_GATES)}/entry/capped.mjs,`] },
  runnerVariableSet: { args: ["wine", FORMS_GATES], tells: 'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER is set to "wine", which cargo uses as its runner over every configuration file', facts: [`Unset it, or set it to:\n\nCARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER=node ${slashed(FORMS_GATES)}/entry/capped.mjs --mente-only --\n`, "would run outside main's gates"] },
  runnerNotSet: { args: [CONFIG, FORMS_GATES], tells: "cargo's runner on this laptop is not set,", facts: [`Add these two lines to ${CONFIG}:\n\n[target.x86_64-pc-windows-msvc]\nrunner = ["node", "${slashed(FORMS_GATES)}/entry/capped.mjs", "--mente-only", "--"]\n`] },
  runnerOther: { args: ["wine", CONFIG, FORMS_GATES], tells: 'cargo\'s runner on this laptop is "wine",', facts: [`Add these two lines to ${CONFIG}:\n\n[target.x86_64-pc-windows-msvc]\nrunner = ["node", "${slashed(FORMS_GATES)}/entry/capped.mjs", "--mente-only", "--"]\n`] },
  runnerElsewhereFile: { args: [`${FORMER}/capped.mjs`, CONFIG, FORMS_GATES], tells: `Norman changes the runner line, under [target.x86_64-pc-windows-msvc] in ${CONFIG}, to:\n\nrunner = ["node", "${slashed(FORMS_GATES)}/entry/capped.mjs", "--mente-only", "--"]\n`, facts: [RUNNER_OF_ANOTHER_PLACE] },
};

test("every message is one form with no branch of its own, held by facts written out in the test, one of which no other message states", () => {
  // The review of round 6: a branch inside a definition was held by nothing, since a test built its
  // expectation from the same definition. Each case is its own entry, so a test names the case.
  assert.deepEqual(Object.keys(FORMS).sort(), Object.keys(MESSAGES).sort(), "an entry of MESSAGES has no row here, or a row names no entry");
  const said = Object.fromEntries(Object.entries(FORMS).map(([key, row]) => [key, MESSAGES[key](...row.args)]));
  for (const [key, row] of Object.entries(FORMS)) {
    const code = codeOf(MESSAGES[key].toString());
    assert.doesNotMatch(code, BRANCH, `${key} branches inside its definition; each case is its own entry: ${code}`);
    for (const fact of [row.tells, ...row.facts]) assert.ok(said[key].includes(fact), `${key} does not state "${fact}":\n${said[key]}`);
    for (const other of Object.keys(FORMS)) {
      if (other !== key) assert.ok(!said[other].includes(row.tells), `${other} states what tells ${key}: "${row.tells}"`);
    }
  }
});

test("the test of every message reads a branch, wherever its definition writes one", () => {
  // The guard above, against a definition planted with each way of branching.
  for (const branch of ["(a) => `${a ? 1 : 2}`", "(a) => `${a || 1}`", "(a) => `${a && 1}`", "(a) => `${a ?? 1}`", "(a) => `${a?.b}`", "(a) => { if (a) return 1; return 2; }", "(a) => { switch (a) { default: return 1; } }", "(a) => `${[1, 2][Number(a)]}`", "(a) => `${({ x: 1, y: 2 })[a]}`"]) {
    assert.match(codeOf(branch), BRANCH, branch);
  }
  // and never in the words of a message, which a branch's characters may stand in.
  assert.doesNotMatch(codeOf("(a) => `is it? [${a}] || ${'b && c [d]'} if`"), BRANCH);
});

const QUICK = fileURLToPath(new URL("./quick.mjs", import.meta.url));
const WINDOWS = process.platform === "win32";

/**
 * The shims of cargo and npm in `dir`, which do what QUICK_SHIM says, and fail with 3 outside the
 * repository's root, where quick.mjs runs its checks.
 */
function shims(dir) {
  fs.mkdirSync(dir);
  for (const name of ["cargo", "npm"]) {
    if (WINDOWS) {
      fs.writeFileSync(
        path.join(dir, `${name}.cmd`),
        [
          "@echo off",
          "if not exist a.md exit /b 3",
          'if "%QUICK_SHIM%"=="fail" exit /b 1',
          'if "%QUICK_SHIM%"=="touch" echo changed>>a.md',
          'if "%QUICK_SHIM%"=="commit" (echo changed>>a.md& git commit -q -am during)',
          'if "%QUICK_SHIM%"=="empty" git commit -q --allow-empty -m during',
          "exit /b 0",
          "",
        ].join("\r\n"),
      );
    } else {
      const file = path.join(dir, name);
      fs.writeFileSync(
        file,
        '#!/bin/sh\n[ -f a.md ] || exit 3\ncase "$QUICK_SHIM" in\n  fail) exit 1 ;;\n  touch) echo changed >> a.md ;;\n  commit) echo changed >> a.md; git commit -q -am during ;;\n  empty) git commit -q --allow-empty -m during ;;\nesac\nexit 0\n',
      );
      fs.chmodSync(file, 0o755);
    }
  }
}

/** Runs `body` with a repository made for it, `origin/main` one commit back, and removes it after. */
function withRepository(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quick-"));
  try {
    const empty = path.join(dir, "no-config");
    fs.writeFileSync(empty, "");
    fs.mkdirSync(path.join(dir, "slots"));
    shims(path.join(dir, "shims"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    Object.assign(env, {
      [pathKey]: `${path.join(dir, "shims")}${path.delimiter}${env[pathKey] ?? ""}`,
      MENTE_SLOTS_DIR: path.join(dir, "slots"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: empty,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: "2026-11-22T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-22T00:00:00Z",
    });
    const work = path.join(dir, "work");
    fs.mkdirSync(work);
    const git = (...args) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    // The gates as an installed copy leaves them: `current`, naming a commit, the refresh entry, the
    // hook entry core.hooksPath names by its absolute path, and the runner entry cargo's runner names.
    const gates = path.join(work, ".git", "mente-gates");
    const hooks = path.join(gates, "entry", "hooks").replace(/\\/g, "/");
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n");
    fs.writeFileSync(path.join(gates, "entry", "refresh.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(gates, "entry", "capped.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(gates, "current"), `${"0".repeat(40)}\n`);
    env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER = `node ${path.join(gates, "entry", "capped.mjs").replace(/\\/g, "/")} --mente-only --`;
    git("config", "core.hooksPath", hooks);
    fs.writeFileSync(path.join(work, "a.md"), "a\n");
    fs.writeFileSync(path.join(work, ".gitignore"), "out/\n");
    fs.mkdirSync(path.join(work, "sub"));
    fs.writeFileSync(path.join(work, "sub", "s.md"), "s\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    fs.writeFileSync(path.join(work, "b.md"), "b\n");
    fs.writeFileSync(path.join(work, "hidden.md"), "h\n");
    git("add", "b.md", "hidden.md");
    git("commit", "-q", "-m", "committed");
    const quick = (args = [], shim = "pass", cwd = work, extra = {}) =>
      spawnSync(process.execPath, [QUICK, ...args], { cwd, env: { ...env, QUICK_SHIM: shim, ...extra }, encoding: "utf8" });
    const passed = () => {
      const file = path.join(work, git("rev-parse", "--git-path", "quick-passed"));
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null;
    };
    body({ dir, work, git, quick, passed, hooks, gates, env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** What quick said of the working tree: its report's lines, from its first to the end. */
function report(out) {
  const at = out.lastIndexOf("\nquick: the working tree ");
  assert.ok(at >= 0, `no report of the working tree in:\n${out}`);
  return out.slice(at + 1).trimEnd().split(/\r?\n/);
}

/**
 * Changes the working tree: one file changed, one staged, one new in a new directory, one ignored,
 * and one changed that the index marks assume-unchanged.
 */
function change({ work, git }) {
  fs.writeFileSync(path.join(work, "a.md"), "a, changed\n");
  fs.writeFileSync(path.join(work, "c.md"), "c\n");
  git("add", "c.md");
  fs.mkdirSync(path.join(work, "notes"));
  fs.writeFileSync(path.join(work, "notes", "d.md"), "d\n");
  fs.mkdirSync(path.join(work, "out"));
  fs.writeFileSync(path.join(work, "out", "e.md"), "e\n");
  git("update-index", "--assume-unchanged", "hidden.md");
  fs.writeFileSync(path.join(work, "hidden.md"), "h, changed\n");
}

const CLEAN = [
  "quick: the working tree is HEAD's tree, before the checks and after them: no tracked or unignored file differs from HEAD, so these checks read what a push sends.",
];
const CLEAN_LISTING = [
  "quick: the working tree is HEAD's tree: no tracked or unignored file differs from HEAD, so checks run now would read what a push sends.",
];
const DIFFERS = [
  "quick: the working tree differs from HEAD, in 3 entries of git's short status, which these checks read and a push does not send; this is no pass of HEAD until they are committed:",
  "   M a.md",
  "  A  c.md",
  "  ?? notes/d.md",
  "and these files, which git does not compare, marked assume-unchanged (a small letter) or skip-worktree (S):",
  "  h hidden.md",
];

/** Whether a run ran no check, since cargo's runner is not the capped one here. */
const noRunner = (run) => run.status === 2 && /cargo's runner|CARGO_TARGET_.*_RUNNER/.test(run.stderr);

/** The report of a run comes after its verdict. */
function afterVerdict(out) {
  const verdict = out.indexOf("\nquick:\n");
  assert.ok(verdict >= 0, `no verdict in:\n${out}`);
  assert.ok(verdict < out.lastIndexOf("\nquick: the working tree "), "the report comes after the verdict");
}

test("a listing says the checks read HEAD's tree when nothing differs from it, and what differs when something does, a file git does not compare among it", () => {
  withRepository((r) => {
    const clean = r.quick(["--list"]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(report(clean.stdout), CLEAN_LISTING);
    change(r);
    const dirty = r.quick(["--list"]);
    assert.equal(dirty.status, 0, dirty.stderr);
    assert.deepEqual(report(dirty.stdout), DIFFERS);
    assert.equal(r.passed(), null, "a listing passes no tree");
  });
});

test("a passing run on HEAD's tree says so and writes that tree's id; a failing run says the same and takes the id away", (t) => {
  withRepository((r) => {
    const pass = r.quick();
    if (noRunner(pass)) return t.skip("cargo's runner is not the capped one here, so quick.mjs runs no check");
    assert.equal(pass.status, 0, `${pass.stdout}\n${pass.stderr}`);
    afterVerdict(pass.stdout);
    assert.deepEqual(report(pass.stdout), CLEAN);
    assert.equal(r.passed(), r.git("rev-parse", "HEAD^{tree}"));
    const fail = r.quick([], "fail");
    assert.equal(fail.status, 1, `${fail.stdout}\n${fail.stderr}`);
    afterVerdict(fail.stdout);
    assert.deepEqual(report(fail.stdout), CLEAN);
    assert.equal(r.passed(), null, "a failing run takes the passing tree away");
  });
});

test("a passing run on a working tree that differs from HEAD exits 0, says what differs, and writes the id of the tree it read, which is not HEAD's", (t) => {
  withRepository((r) => {
    change(r);
    const pass = r.quick();
    if (noRunner(pass)) return t.skip("cargo's runner is not the capped one here, so quick.mjs runs no check");
    assert.equal(pass.status, 0, `${pass.stdout}\n${pass.stderr}`);
    afterVerdict(pass.stdout);
    assert.deepEqual(report(pass.stdout), DIFFERS);
    const tree = r.passed();
    assert.match(tree ?? "", /^[0-9a-f]{40}$/);
    assert.notEqual(tree, r.git("rev-parse", "HEAD^{tree}"));
    // The record is the whole working tree: committed whole, new files and the file git was told
    // not to compare among it, HEAD's tree is the tree the run read.
    r.git("update-index", "--no-assume-unchanged", "hidden.md");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "everything the run read");
    assert.equal(tree, r.git("rev-parse", "HEAD^{tree}"));
  });
});

test("a new file staged executable is recorded as a commit takes it, so the record is HEAD's tree after the commit", (t) => {
  withRepository((r) => {
    const file = path.join(r.work, "run.sh");
    fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(file, 0o755);
    r.git("add", "--chmod=+x", "run.sh");
    const run = r.quick();
    if (noRunner(run)) return t.skip("cargo's runner is not the capped one here, so quick.mjs runs no check");
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    r.git("commit", "-q", "-m", "an executable file");
    assert.equal(r.git("ls-files", "-s", "run.sh").split(" ")[0], "100755");
    assert.equal(r.passed(), r.git("rev-parse", "HEAD^{tree}"));
  });
});

test("a run requires core.hooksPath to name the gates' stable hook entry, which holds the hook, and says what to do where it does not", (t) => {
  withRepository((r) => {
    const first = r.quick();
    if (noRunner(first)) return t.skip("cargo's runner is not the capped one here, so quick.mjs runs no check");
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    // A worktree runs the same entry, in the common git directory, not one of its own.
    const other = path.join(r.dir, "other");
    r.git("worktree", "add", "-q", other, "-b", "other");
    const inOther = r.quick([], "pass", other);
    assert.equal(inOther.status, 0, `a worktree runs the gates' hook entry: ${inOther.stdout}
${inOther.stderr}`);
    // A core.hooksPath that names anything but the stable entry is refused, the main checkout's
    // working-tree hooks too, with the line that sets it: no copy, no run.
    const mainHooks = path.join(r.work, "tools", "git-hooks").replace(/\\/g, "/");
    for (const [value, said] of [
      [null, MESSAGES.hooksUnset(r.hooks)],
      ["tools/git-hooks", MESSAGES.hooksOther("tools/git-hooks", r.hooks)],
      [mainHooks, MESSAGES.hooksOther(mainHooks, r.hooks)],
    ]) {
      if (value === null) r.git("config", "--unset", "core.hooksPath");
      else r.git("config", "core.hooksPath", value);
      const run = r.quick();
      assert.equal(run.status, 2, `${value}: ${run.stdout}\n${run.stderr}`);
      saysWhole(run.stderr, said, [value === null ? "core.hooksPath is not set, not the gates' stable hook entry," : `core.hooksPath is ${JSON.stringify(value)}, not the gates' stable hook entry,`, `Norman runs, once, in his own terminal:\n\ngit config core.hooksPath "${r.hooks}"\n`]);
      assert.doesNotMatch(run.stderr, /WARNING/);
      assert.doesNotMatch(run.stdout, /\n== /, "no check ran");
    }
    // The stable entry holding no hook names the bootstrap, and the main checkout's place.
    r.git("config", "core.hooksPath", r.hooks);
    fs.rmSync(path.join(r.hooks, "pre-push"));
    const empty = r.quick();
    assert.equal(empty.status, 2);
    saysWhole(empty.stderr, MESSAGES.noPrePush(path.join(r.gates, "entry", "hooks"), r.gates), [`holds no pre-push hook; Norman runs the bootstrap from the main checkout, ${path.resolve(r.work)}:`]);
  });
});

/// Runs `call`, an expression over the tools' module `m` and `say`, in a node of the repository
/// `r` with its environment, and gives what it returned and every line it said.
function direct(r, call) {
  const limits = pathToFileURL(fileURLToPath(new URL("./local-limits.mjs", import.meta.url))).href;
  const code = `import * as m from ${JSON.stringify(limits)};\nconst said = [];\nconst say = (line) => said.push(line);\nconst result = ${call};\nprocess.stdout.write(JSON.stringify({ result, said }));\n`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: r.work, env: r.env, encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout);
  return { result: out.result, said: out.said.join("\n") };
}

test("a refresh entry node cannot start, which no run of quick reaches, names its own entry", () => {
  // Quick starts the entry by the node that runs it, so this case is held by calling the tools'
  // function as quick, cargo.mjs and mn.mjs do.
  withRepository((r) => {
    const nowhere = path.join(r.dir, "no-node.exe");
    const entry = path.join(r.gates, "entry", "refresh.mjs");
    // A node that cannot start: this one, its path made one that names nothing.
    const unstarted = direct(r, `(process.execPath = ${JSON.stringify(nowhere)}, m.refreshGates({ cwd: process.cwd(), say }))`);
    assert.equal(unstarted.result, false);
    saysWhole(unstarted.said, MESSAGES.refreshDidNotStart(entry, `spawnSync ${nowhere} ENOENT`, r.gates), [`the refresh entry ${entry} did not start: spawnSync ${nowhere} ENOENT: an entry that cannot load`, `runs the bootstrap from the main checkout, ${path.resolve(r.work)}:`]);
  });
});

test("a file git does not compare is held to the tree whatever its name, one beyond ASCII among them", () => {
  withRepository((r) => {
    fs.writeFileSync(path.join(r.work, "caf\u00e9.md"), "c\n");
    r.git("add", "caf\u00e9.md");
    r.git("commit", "-q", "-m", "a name beyond ASCII");
    r.git("update-index", "--assume-unchanged", "caf\u00e9.md");
    fs.writeFileSync(path.join(r.work, "caf\u00e9.md"), "c, changed\n");
    const listing = r.quick(["--list"]);
    assert.equal(listing.status, 0, listing.stderr);
    const lines = report(listing.stdout);
    assert.match(lines[0], /^quick: the working tree differs from HEAD only in files git does not compare/);
    assert.ok(lines.includes("  h caf\u00e9.md"), lines.join("\n"));
  });
});

test("a run on a commit of main with nothing changed checks nothing and records HEAD's tree; a listing records none", () => {
  withRepository((r) => {
    r.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const listing = r.quick(["--list"]);
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, /nothing changed against origin\/main/);
    assert.equal(r.passed(), null, "a listing records no tree");
    const run = r.quick();
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /nothing changed against origin\/main/);
    assert.equal(r.passed(), r.git("rev-parse", "HEAD^{tree}"));
  });
});

test("the tools refresh and require the gates of their own checkout, wherever they are run from", () => {
  const ROOT = path.resolve(path.dirname(QUICK), "..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "elsewhere-"));
  try {
    const other = path.join(dir, "other");
    fs.mkdirSync(other);
    execFileSync("git", ["init", "-q", other]);
    for (const cwd of [dir, other]) {
      const cargo = spawnSync(process.execPath, [path.join(ROOT, "tools", "cargo.mjs"), "--version"], { cwd, encoding: "utf8" });
      assert.doesNotMatch(cargo.stderr, /could not name the repository/, cwd);
      assert.ok(!cargo.stderr.includes(other.replace(/\\/g, "/")) && !cargo.stderr.includes(other), `cargo.mjs from ${cwd} named that repository: ${cargo.stderr}`);
    }
    for (const tool of ["cargo.mjs", "mn.mjs"]) {
      const text = fs.readFileSync(path.join(ROOT, "tools", tool), "utf8");
      assert.match(text, /refreshGates\(\{ cwd: ROOT \}\)/, `${tool} refreshes its own checkout's gates`);
      assert.match(text, /requireHooks\(\{ cwd: ROOT \}\)/, `${tool} asks for its own checkout's hooks`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a run refreshes the gates first, and a refusing refresh entry stops it", () => {
  withRepository((r) => {
    fs.writeFileSync(path.join(r.gates, "entry", "refresh.mjs"), 'console.error("the copy has drifted"); process.exit(2);\n');
    const refused = r.quick();
    assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`);
    assert.match(refused.stderr, /the copy has drifted/);
    assert.doesNotMatch(refused.stdout, /\n== /, "a check ran past a refusing refresh entry");
    assert.doesNotMatch(refused.stderr, /not a refusal of its own/, "a refusal of the entry's own was named as one that cannot load");
    // An entry that cannot load ends with node's own status, which names nothing: the tools name
    // the bootstrap.
    fs.writeFileSync(path.join(r.gates, "entry", "refresh.mjs"), 'import { gone } from "./nowhere.mjs";\n');
    const broken = r.quick();
    assert.equal(broken.status, 2, `${broken.stdout}\n${broken.stderr}`);
    saysWhole(broken.stderr, MESSAGES.refreshEndedWith(path.join(r.gates, "entry", "refresh.mjs"), 1, r.gates), ["ended with 1, not a refusal of its own: an entry that cannot load", `runs the bootstrap from the main checkout, ${path.resolve(r.work)}:`]);
    assert.doesNotMatch(broken.stdout, /\n== /, "a check ran past a refresh entry that cannot load");
  });
});

test("the line that sets core.hooksPath sets a path that holds a space, whole, through a shell", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks line "));
  try {
    const repo = path.join(dir, "sp ace");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    const hooks = path.join(dir, "sp ace", ".git", "mente-gates", "entry", "hooks");
    const line = hooksLine(hooks);
    const shell = WINDOWS ? [path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", line]] : ["sh", ["-c", line]];
    const r = spawnSync(shell[0], shell[1], { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const set = execFileSync("git", ["config", "--get", "core.hooksPath"], { cwd: repo, encoding: "utf8" }).trim();
    assert.equal(set, hooks.replace(/\\/g, "/"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a line of Norman's that names the gates' entry of another place is told this repository's, not the bootstrap or today's hooks", () => {
  withRepository((r) => {
    // A former or mistyped place, whose entries stand.
    const other = path.join(r.dir, "former", ".git", "mente-gates", "entry");
    fs.mkdirSync(path.join(other, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(other, "capped.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(other, "hooks", "pre-push"), "#!/bin/sh\nexit 0\n");
    const elsewhere = { CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER: `node ${path.join(other, "capped.mjs").replace(/\\/g, "/")} --mente-only --` };
    if (WINDOWS) {
      const runner = r.quick([], "pass", r.work, elsewhere);
      assert.equal(runner.status, 2, `${runner.stdout}\n${runner.stderr}`);
      saysWhole(runner.stderr, MESSAGES.runnerElsewhereVariable(path.join(other, "capped.mjs").replace(/\\/g, "/"), r.gates), ["a runner of another place, not this repository's", `Norman sets the variable cargo reads over every file:\n\nCARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER=node ${path.join(r.gates, "entry", "capped.mjs").replace(/\\/g, "/")} --mente-only --\n`]);
    }
    const formerHooks = path.join(other, "hooks").replace(/\\/g, "/");
    r.git("config", "core.hooksPath", formerHooks);
    const hooks = r.quick();
    assert.equal(hooks.status, 2, `${hooks.stdout}\n${hooks.stderr}`);
    saysWhole(hooks.stderr, MESSAGES.hooksElsewhere(formerHooks, r.hooks), ["the gates' hook entry of another place, not this repository's", `Norman runs, once, in his own terminal:\n\ngit config core.hooksPath "${r.hooks}"\n`]);
  });
});

test("with no copy installed a run refuses, whatever Norman's lines name, and names the bootstrap; a copy whose refresh entry is missing says so", () => {
  withRepository((r) => {
    // The hook and the runner entries stand, so that the refusal for want of a copy is what stops
    // the run, and no later refusal is said.
    fs.rmSync(path.join(r.gates, "entry", "refresh.mjs"));
    fs.rmSync(path.join(r.gates, "current"));
    const facts = [`no copy of main's gates is installed in ${r.gates}`, "until the bootstrap git finds no hook at the gates' entry and holds no raw push", `runs the bootstrap from the main checkout, ${path.resolve(r.work)}:`, "git ls-remote 'https://"];
    for (const hooks of [r.hooks, path.join(r.work, "tools", "git-hooks").replace(/\\/g, "/")]) {
      r.git("config", "core.hooksPath", hooks);
      const early = r.quick();
      assert.equal(early.status, 2, `${hooks}: ${early.stdout}\n${early.stderr}`);
      saysWhole(early.stderr, MESSAGES.copyNotInstalled(r.gates), facts);
      assert.doesNotMatch(early.stderr, /WARNING|core\.hooksPath is|holds no pre-push hook|cargo's runner|no install has written yet/, "the run went on past the refusal for want of a copy");
      assert.doesNotMatch(early.stdout, /\n== /, "no check ran");
    }
    // A copy current whose refresh entry is missing names the bootstrap too, and says so.
    r.git("config", "core.hooksPath", r.hooks);
    fs.writeFileSync(path.join(r.gates, "current"), `${"0".repeat(40)}\n`);
    const missing = r.quick();
    assert.equal(missing.status, 2);
    saysWhole(missing.stderr, MESSAGES.refreshEntryMissing(r.gates, path.join(r.gates, "entry", "refresh.mjs")), [`a copy of main's gates is installed in ${r.gates}, but the refresh entry ${path.join(r.gates, "entry", "refresh.mjs")} is missing, so nothing here runs until Norman`]);
  });
});

test("a runner entry gone from beside a copy in place is refused, naming the start that restores it", (t) => {
  // The review of 233: the refusal no test held. Off Windows cargo's runner is not read.
  if (!WINDOWS) return t.skip("cargo's runner is read on Windows alone");
  withRepository((r) => {
    const entry = path.join(r.gates, "entry", "capped.mjs").replace(/\\/g, "/");
    fs.rmSync(entry);
    const run = r.quick();
    assert.equal(run.status, 2, `${run.stdout}\n${run.stderr}`);
    saysWhole(run.stderr, MESSAGES.runnerUnwritten(entry), [`cargo's runner names the gates' runner entry, ${entry}, which is not written`, "Run node tools/quick.mjs (or node tools/cargo.mjs, or node tools/mn.mjs) again, whose start restores the entries"]);
    assert.doesNotMatch(run.stderr, /runs the bootstrap/, "the bootstrap named where a start restores the entry");
    assert.doesNotMatch(run.stdout, /\n== /, "no check ran");
  });
});

test("a run from a subdirectory runs its checks from the repository's root", (t) => {
  withRepository((r) => {
    const run = r.quick([], "pass", path.join(r.work, "sub"));
    if (noRunner(run)) return t.skip("cargo's runner is not the capped one here, so quick.mjs runs no check");
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.deepEqual(report(run.stdout), CLEAN);
  });
});

test("a run during which a file changes, a commit lands, or HEAD moves alone, says the tree changed while the checks ran, and passes no tree", (t) => {
  for (const shim of ["touch", "commit", "empty"]) {
    withRepository((r) => {
      const run = r.quick([], shim);
      if (noRunner(run)) return t.skip("cargo's runner is not the capped one here, so quick.mjs runs no check");
      assert.equal(run.status, 0, `${shim}: ${run.stdout}\n${run.stderr}`);
      afterVerdict(run.stdout);
      assert.equal(
        report(run.stdout)[0],
        "quick: the working tree changed while the checks ran, or HEAD moved, so this run passed no one tree; run it again on the tree to push. What differs from HEAD now, as git's short status writes it:",
        shim,
      );
      assert.equal(r.passed(), null, `${shim}: no tree passed`);
    });
  }
});
