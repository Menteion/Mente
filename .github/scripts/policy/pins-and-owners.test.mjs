// The workflow policy: pins and owners (README.md in this directory). The scripts and jobs the
// policy pins, the gate files CODEOWNERS gives the owner, and the modules the policy itself loads.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CJK_RANGES, badSubject, baseChangedSincePush, cjkLines, problems, pullRequestOf } from "../lib/commits.mjs";
import { globToRegExp } from "../lib/watch.mjs";
import { JS_MODULE } from "./js.mjs";
import { GATE_EXEMPT, GATE_FILES, PINNED_FILES, PINNED_JOBS, POLICY_FILES, POLICY_LIST, POLICY_LIST_FILE, QUICK_MAP, ROOT_LISTED, exemptTakes, isPolicy, isScriptFile, jobDigest, owns, vendoredFiles, vendoredHeld } from "./pins.mjs";
import { FACTS, ROOT, digest, filesUnder, gitHead, indexProblems, read, readFacts, tracked, workspace } from "./repo.mjs";
import { indexEntries } from "../lib/git-index.mjs";
import { admittedFiles } from "../lib/policy-runtime.mjs";
import { BROKER_STEP, SECRET_JOBS, isStep, secretStepsEnd } from "./secrets.mjs";
import { PERMISSION } from "./toolchain.mjs";
import { repoPaths, scriptTexts, steps, workflows } from "./workflows.mjs";

/// Every check of this module counts itself when it runs, and the module fails when fewer ran than
/// FLOOR, the number of checks below: a skip or a filter of the test runner cannot leave the
/// policy passing with less of it checked. test_the_documentation_job_runs_the_workflow_policy keeps
/// each module's FLOOR equal to the checks it declares.
const FLOOR = 5;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of pins-and-owners.test.mjs ran: a skip or a filter left the rest out`);
});
/// The directory of the policy's files.
const POLICY_DIR = ".github/scripts/policy/";

check("the scripts and jobs that run the tests are the ones the policy pins", () => {
  const changed = [];
  for (const [file, held] of PINNED_FILES) {
    const now = digest(read(file));
    if (now !== held) changed.push(`${file}: ${now}`);
  }
  for (const [key, held] of PINNED_JOBS) {
    const [file, id] = key.split("#");
    const w = workflows().find((x) => x.file === file);
    assert.ok(w?.doc.jobs?.[id], `${file} has no job ${id}`);
    const now = jobDigest(w.doc, w.doc.jobs[id]);
    if (now !== held) changed.push(`${key}: ${now}`);
  }
  assert.deepEqual(changed, [], "gates the policy pins changed; their digests now are the ones listed, which PINNED_FILES and PINNED_JOBS in .github/scripts/policy/pins.mjs take in the same pull request");
  // Every tracked file GATE_FILES owns is exactly one of: pinned, a file of the policy (held by its
  // list and its owner), a vendored file (held by its bytes), or a file of one class GATE_EXEMPT
  // names with its reason; and a script is never exempt. So a gate script is pinned wherever it lies
  // and however a job reaches it, with no reading of what runs what (the design review of step 3,
  // its finding 4: the closure that followed imports, named scripts and joined paths missed what it
  // could not read).
  const bytesOf = (f) => fs.readFileSync(path.join(ROOT, f));
  const classProblems = (files, readBytes, pinned = PINNED_FILES) =>
    files.flatMap((f) => {
      const bytes = readBytes(f);
      const exempt = GATE_EXEMPT.filter((e) => exemptTakes(e, f));
      const classes = [pinned.has(f) && "pinned", isPolicy(f) && "a file of the policy", vendoredFiles().has(f) && "vendored", ...exempt.map((e) => `exempt, ${e.why}`)].filter(Boolean);
      const problems = [];
      if (classes.length === 0) problems.push(`${f} is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin`);
      if (classes.length > 1) problems.push(`${f} is in ${classes.length} classes: ${classes.join("; ")}`);
      if (exempt.length > 0 && isScriptFile(f, bytes)) problems.push(`${f} is a script, which no class of GATE_EXEMPT takes`);
      if (vendoredFiles().has(f) && !vendoredHeld(f, bytes)) problems.push(`${f} is not the bytes VENDORED names`);
      return problems;
    });
  const gateFiles = [...tracked()].filter((f) => GATE_FILES.some((p) => owns(p, f))).sort();
  assert.deepEqual(classProblems(gateFiles, bytesOf), []);
  // Each pin is a tracked gate file, and so is each file VENDORED names (the first review of PR 254,
  // its finding 5: with acorn.LICENSE removed, the classification, which reads only tracked files,
  // still passed); and each class of GATE_EXEMPT takes one, and names the extensions it takes where
  // a pattern names a directory or holds a `*`.
  assert.deepEqual([...PINNED_FILES.keys()].filter((f) => !gateFiles.includes(f)), [], "a pin that is no tracked gate file");
  const untracked = (names) => names.filter((f) => !gateFiles.includes(f));
  assert.deepEqual(untracked([...vendoredFiles().keys()]), [], "a file VENDORED names that is no tracked gate file");
  assert.deepEqual(untracked([...vendoredFiles().keys(), ".github/scripts/vendor/acorn.NOTICE"]), [".github/scripts/vendor/acorn.NOTICE"], "a vendored file missing passed");
  for (const e of GATE_EXEMPT) {
    assert.ok(gateFiles.some((f) => exemptTakes(e, f)), `GATE_EXEMPT's class "${e.why}" takes no gate file`);
    assert.ok(e.extensions !== undefined || e.patterns.every((p) => !p.endsWith("/") && !p.includes("*")), `GATE_EXEMPT's class "${e.why}" names a directory, or a pattern with a *, and no extensions`);
    assert.ok(typeof e.why === "string" && e.why.length > 0, "a class of GATE_EXEMPT with no reason");
  }
  // Planted, each beside the control that it is a gate file: a new script unpinned, under the
  // scripts, the policy's directory, the harness or tools; one with no extension that starts with
  // #!; a script of a name an exempt class takes; a new kind of file under an exempt directory; a
  // file both pinned and exempt; and the vendored acorn, one byte added.
  const planted = new Map([
    [".github/scripts/new.mjs", "x\n"],
    [".github/scripts/policy/helper.sh", "x\n"],
    ["benchmark/harness/new.ts", "x\n"],
    ["tools/git-hooks/post-merge", "#!/bin/sh\nx\n"],
    [".github/scripts/fixtures/run.log", "#!/bin/sh\nx\n"],
    ["benchmark/harness/fixtures/x.py", "x\n"],
    // What turns the session's hooks off, or adds one (the denylist sweep of 2026-12-23).
    [".claude/settings.local.json", "{}\n"],
    [".claude/hooks/x.mjs", "x\n"],
    [".claude/agents/x.md", "#!/bin/sh\nx\n"],
  ]);
  for (const f of planted.keys()) assert.ok(GATE_FILES.some((p) => owns(p, f)), `${f} is no gate file`);
  assert.deepEqual(
    classProblems([...planted.keys()], (f) => Buffer.from(planted.get(f))),
    [
      ".github/scripts/new.mjs is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin",
      ".github/scripts/policy/helper.sh is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin",
      "benchmark/harness/new.ts is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin",
      "tools/git-hooks/post-merge is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin",
      ".github/scripts/fixtures/run.log is a script, which no class of GATE_EXEMPT takes",
      "benchmark/harness/fixtures/x.py is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin",
      ".claude/settings.local.json is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin",
      ".claude/hooks/x.mjs is a gate file in no class: pin it in PINNED_FILES, or name its class in GATE_EXEMPT with why it needs no pin",
      ".claude/agents/x.md is a script, which no class of GATE_EXEMPT takes",
    ],
  );
  assert.equal(classProblems(["Cargo.toml"], bytesOf, new Map([...PINNED_FILES, ["Cargo.toml", "x"]])).length, 1, "a file both pinned and exempt passed");
  const acorn = ".github/scripts/vendor/acorn.mjs";
  assert.deepEqual(classProblems([acorn], (f) => Buffer.concat([bytesOf(f), Buffer.from("\n")])), [`${acorn} is not the bytes VENDORED names`]);
  assert.deepEqual(classProblems([acorn], bytesOf), []);
  // In a secret job, every file its steps run up to the end of its secret steps, whatever its
  // directory, and every module those import: no earlier step can change the environment the
  // secret steps start in, through $GITHUB_ENV, $GITHUB_PATH or a program it leaves on the runner,
  // without an edit to a pinned file (the re-check of c55cf8f: install-toolchains.sh and
  // sandbox-check.ts, with its modules, were unpinned).
  const unpinnedBeforeSecrets = (pinned) =>
    [...SECRET_JOBS.keys()].flatMap((key) => {
      const [file, id] = key.split("#");
      const w = workflows().find((x) => x.file === file);
      return secretPrefixFiles(w.doc, w.doc.jobs[id]).filter((f) => !pinned.has(f)).map((f) => `${key} runs ${f} up to its secret steps, which PINNED_FILES does not hold`);
    });
  assert.deepEqual(unpinnedBeforeSecrets(PINNED_FILES), [], "files a secret job runs before its secrets are in reach, unpinned");
  for (const f of ["benchmark/harness/install-toolchains.sh", "benchmark/harness/sandbox-check.ts", "benchmark/harness/build.ts", "benchmark/check.mjs", "benchmark/harness/broker.ts"]) {
    const fewer = new Map(PINNED_FILES);
    fewer.delete(f);
    assert.ok(unpinnedBeforeSecrets(fewer).some((p) => p.includes(` runs ${f} `)), `${f}, run before the secrets, left out of the pins passes`);
  }
  // The first review of PR 254, its finding 2: a tracked file with a shebang and no extension, and
  // a data file, each named before the secrets, are files the prefix pins.
  const named = secretPrefixFiles({}, { steps: [{ run: "./tools/git-hooks/pre-push --x\nwc -l LICENSE-MIT" }, BROKER_STEP] });
  for (const f of ["tools/git-hooks/pre-push", "LICENSE-MIT"]) assert.ok(named.includes(f), `${f}, named before the secrets, is no file the prefix pins`);
  // And an edit to one, as the review planted it, changes the digest the pin holds.
  const installer = "benchmark/harness/install-toolchains.sh";
  // That no shell script a secret job runs before its secrets are in reach starts node, but
  // start-broker.sh, whose one node line startBrokerProblems holds, is held by code-owner review
  // (L2 of the review of 253): each such script is pinned by digest here and code-owned, so every
  // change to one is reviewed, and it runs before any secret is in reach, the key entering only at
  // the broker's step and the held-out token only at the held-out checkout's. A reading of shell
  // text cannot list what a script starts (a function, a variable, eval, a shebang, npx); an
  // allowlist of the commands they run would hold it, at the cost of rewriting the scripts to a
  // form a checker can read whole, which these few reviewed files do not repay.
  assert.notEqual(digest(`${read(installer)}echo "BASH_ENV=$RUNNER_TEMP/x.sh" >> "$GITHUB_ENV"\n`), PINNED_FILES.get(installer), "an edit to install-toolchains.sh keeps its pin");
  // What the pin of a job reads and leaves out.
  const job = { steps: [{ uses: `actions/checkout@${"a".repeat(40)}` }, { run: "x" }] };
  assert.equal(jobDigest({}, job), jobDigest({}, { steps: [{ uses: `actions/checkout@${"b".repeat(40)}` }, { run: "x" }] }), "a moved action pin changes the digest");
  assert.notEqual(jobDigest({}, job), jobDigest({}, { steps: [{ uses: `evil/checkout@${"a".repeat(40)}` }, { run: "x" }] }));
  assert.notEqual(jobDigest({}, job), jobDigest({ env: { A: "1" } }, job));
  assert.equal(digest("a\r\nb\n"), digest("a\nb\n"));
});
/// The files a secret job names up to the end of its secret steps, the held-out step and the
/// broker's, with every module those import: every tracked file, whatever its kind, the scripts,
/// the modules and the data they read alike. No predicate of what runs as a script decides it, so a
/// file with a shebang and no extension is pinned as a .sh is (the first review of PR 254, its
/// finding 2: a second definition of a script, without the shebang, left one unpinned).
export function secretPrefixFiles(doc, job) {
  const prefix = { ...job, steps: steps(job).slice(0, secretStepsEnd(steps(job))) };
  const files = [...repoPaths(scriptTexts(doc, prefix))].filter((f) => !isPolicy(f));
  // The broker, whose path start-broker.sh builds from the workspace's, which no reading of a path
  // follows.
  return prefix.steps.some((s) => isStep(s, BROKER_STEP)) ? [...files, PERMISSION.broker.script] : files;
}

/// The owner of the gate files, and the gate files, as the patterns of .github/CODEOWNERS: what
/// decides whether a change may merge, and the rules and philosophy it enforces, which a pull
/// request could otherwise weaken unseen.
const OWNER = "@Dancraft3746";

check("CODEOWNERS gives the gate files, and only them, to their owner", () => {
  const entries = read(".github/CODEOWNERS")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => l.split(/\s+/));
  for (const [pattern, ...owners] of entries) assert.deepEqual(owners, [OWNER], `${pattern} is owned by ${owners.join(" ") || "nobody"}`);
  assert.deepEqual(entries.map(([p]) => p).sort(), [...GATE_FILES].sort(), ".github/CODEOWNERS and GATE_FILES differ");
  // Every file the policy reads as a gate input has an owner: the workflows and their scripts,
  // the lists, the manifests, the lock and its approvals, the CLIs the required jobs run.
  const inputs = [
    ...filesUnder(".github"),
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    ".config/approved-crates.txt",
    ".config/nextest.toml",
    ".cargo/mutants.toml",
    "package.json",
    "package-lock.json",
    "perf/run.mjs",
    "perf/lib.mjs",
    "benchmark/check.mjs",
    // The reference solutions the corpus checker loads beside the held-out set.
    "benchmark/reference.mjs",
    // The harness whole: every script and module the jobs that hold a secret run.
    ...filesUnder("benchmark/harness"),
    "compiler/mente-cli/tests/gates.rs",
    "compiler/mente-cli/tests/lints.rs",
    "compiler/mente-cli/tests/register.rs",
    ...[...tracked()].filter((f) => /^compiler\/[^/]+\/src\/overflow_traps\.rs$/.test(f)),
    // Every workspace member's manifest, wherever the member is.
    ...[...workspace().values()].map(({ dir }) => `${dir}/Cargo.toml`),
    // The quick checks before a push, and their map, which this policy reads.
    "tools/quick.mjs",
    QUICK_MAP,
  ];
  for (const f of inputs) {
    assert.ok(tracked().has(f), `${f}, a gate input, is not in the repository`);
    assert.ok(GATE_FILES.some((p) => owns(p, f)), `${f} is a gate input without an owner in .github/CODEOWNERS`);
  }
  assert.ok(owns("/.github/", ".github/workflows/ci.yml") && !owns("/perf/run.mjs", "perf/run.test.mjs") && owns("/Cargo.toml", "Cargo.toml"));
});

/// The problems of the root's entries: each that neither GATE_FILES owns whole nor ROOT_LISTED names,
/// each ROOT_LISTED names that is not there or that is owned whole, and each .gitignore below the
/// root, which git and spec-graph read there and no pattern gives the owner. A directory is an entry
/// with its `/`, so that a file of a listed directory's name, a link among them, is another entry.
function rootProblems(files, listed = ROOT_LISTED) {
  const found = new Set(files.map((f) => (f.includes("/") ? f.slice(0, f.indexOf("/") + 1) : f)));
  const owned = (e) => (e.endsWith("/") ? GATE_FILES.includes(`/${e}`) : GATE_FILES.some((p) => owns(p, e)));
  return [
    ...[...found].filter((e) => !owned(e) && !listed.has(e)).map((e) => `${e} stands in the root, and neither GATE_FILES owns it nor ROOT_LISTED names it`),
    ...[...listed.keys()].filter((e) => !found.has(e)).map((e) => `${e} of ROOT_LISTED is not in the root`),
    ...[...listed.keys()].filter(owned).map((e) => `${e} of ROOT_LISTED is the owner's already`),
    ...files.filter((f) => f.endsWith("/.gitignore")).map((f) => `${f} is a .gitignore below the root`),
  ].sort();
}

check("each entry of the repository's root is the owner's, or stands in a closed list with its reason", () => {
  const files = [...tracked()];
  assert.deepEqual(rootProblems(files), []);
  for (const [e, why] of ROOT_LISTED) assert.ok(why.length > 5, `${e} has no reason`);
  // Planted: what npm prefers to the lock, and what it reads its options from (the final pass on 285,
  // F1); a name no tool knows; a name in other letters; a directory, alone and where packages are
  // looked up; a file where a listed directory stands; and a .gitignore below the root (F3).
  const strange = (e) => `${e} stands in the root, and neither GATE_FILES owns it nor ROOT_LISTED names it`;
  for (const [file, problem] of [
    ["npm-shrinkwrap.json", strange("npm-shrinkwrap.json")],
    [".npmrc", strange(".npmrc")],
    ["a-name-no-tool-knows", strange("a-name-no-tool-knows")],
    ["readme.md", strange("readme.md")],
    ["new/file.txt", strange("new/")],
    ["node_modules/.bin/spec-guard", strange("node_modules/")],
    ["docs", strange("docs")],
    ["docs/.gitignore", "docs/.gitignore is a .gitignore below the root"],
    [".github/scripts/.gitignore", ".github/scripts/.gitignore is a .gitignore below the root"],
  ])
    assert.deepEqual(rootProblems([...files, file]), [problem], file);
  assert.deepEqual(rootProblems(files.filter((f) => f !== "SECURITY.md")), ["SECURITY.md of ROOT_LISTED is not in the root"]);
  assert.deepEqual(rootProblems(files.filter((f) => !f.startsWith("spikes/"))), ["spikes/ of ROOT_LISTED is not in the root"]);
  for (const e of ["package.json", ".github/"]) assert.deepEqual(rootProblems(files, new Map([...ROOT_LISTED, [e, "planted"]])), [`${e} of ROOT_LISTED is the owner's already`]);
});

/// Whether node's glob, as --test reads it, passes over `file` for `pattern`: it matches no name
/// that starts with a dot where the pattern has a wildcard (the review of f217d1e: a module renamed
/// to a dotfile was counted as run, and node ran none of it).
const dotUnderWildcard = (pattern, file) => {
  const parts = file.split("/");
  return pattern.split("/").some((part, k) => part.includes("*") && parts[k]?.startsWith("."));
};

/// The files `npm run test:ci` runs, as package.json, a gate file, names them: a glob, such as the
/// policy's modules, read as the tracked files it matches, as node --test reads it.
const policyEntries = () =>
  (String(JSON.parse(read("package.json")).scripts?.["test:ci"] ?? "").match(/[^\s"']+\.mjs/g) ?? []).flatMap((e) =>
    e.includes("*") ? [...tracked()].filter((f) => globToRegExp(e).test(f) && !dotUnderWildcard(e, f)).sort() : [e],
  );

/// What keeps the policy's directory from holding exactly its listed files (`list`, its
/// modules.json; `files`, the tracked files; `readText`, a file's text): each listed module and
/// library tracked; nothing else there but README.md and the list; no dotfile; every module a
/// .test.mjs and no library one; and each module's FLOOR its checks, and its count in the list the
/// same, the exact count the launcher holds its run to (the review of f217d1e: a module renamed to
/// plain .mjs, or to a dotfile, left every count passing).
function policyDirProblems(list, files, readText) {
  const problems = [];
  const listed = new Set([...list.modules, ...list.libraries, POLICY_LIST_FILE, `${POLICY_DIR}README.md`]);
  const inDir = files.filter((f) => f.startsWith(POLICY_DIR));
  for (const f of inDir) {
    if (f.slice(POLICY_DIR.length).split("/").some((s) => s.startsWith("."))) problems.push(`${f} is a dotfile, which node's glob does not run`);
    else if (!listed.has(f)) problems.push(`${f} lies in the policy's directory but is none of the files ${POLICY_LIST_FILE} lists`);
  }
  for (const f of listed) if (!inDir.includes(f)) problems.push(`${f}, listed, is not tracked`);
  for (const f of list.modules) if (!f.endsWith(".test.mjs")) problems.push(`${f}, listed as a module, is no .test.mjs node runs`);
  for (const f of list.libraries) if (/\.test\.[^/]*$/.test(f)) problems.push(`${f}, listed as a library, is a test file`);
  for (const f of list.modules.filter((m) => inDir.includes(m))) {
    const text = readText(f);
    const checks = text.split("\n").filter((l) => l.startsWith('check("')).length;
    const floor = Number(/^const FLOOR = (\d+);$/m.exec(text)?.[1]);
    if (floor !== checks) problems.push(`${f}'s FLOOR is ${floor}, not its ${checks} checks`);
    if (list.checks?.[f] !== checks) problems.push(`${f} holds ${checks} checks, not the ${list.checks?.[f]} its list pins`);
  }
  for (const f of Object.keys(list.checks ?? {})) if (f.startsWith(POLICY_DIR) && !list.modules.includes(f)) problems.push(`${f} has a count, but is no module the list names`);
  return problems;
}

check("every module the workflow policy's tests load, directly or through another, is a gate file its owner holds", () => {
  // The policy starts no process and loads no module the owner does not hold: its runtime refuses
  // both as the modules run, whatever their text (policy-judge.mjs, policy-preload.mjs; each route
  // planted in policy-run.test.mjs), where a reading of their text missed a route the tokenizer
  // misread (the T3 bug hunt of 19bfe68b) and one it never listed. What stays here is what the
  // runtime is given: the files it admits are exactly the tracked files a pattern of
  // .github/CODEOWNERS gives the owner, and the policy runs through it, in CI and before a push.
  const admitted = admittedFiles(tracked(), GATE_FILES, owns);
  assert.ok(admitted.includes(".github/scripts/lib/yaml.mjs") && admitted.includes(".github/scripts/policy-preload.mjs"), admitted.slice(0, 5).join(", "));
  assert.deepEqual(admitted.filter((f) => !GATE_FILES.some((p) => owns(p, f))), []);
  assert.ok(!admitted.includes("site/markdown.mjs") && !admitted.includes("README.md"), "a file no pattern gives the owner is admitted");
  assert.deepEqual(admittedFiles(["a/x.mjs", ".github/y.mjs", "b/z.mjs"], ["/.github/", "/b/z.mjs"], owns), [".github/y.mjs", "b/z.mjs"]);
  const testCi = String(JSON.parse(read("package.json")).scripts?.["test:ci"] ?? "");
  assert.ok(testCi.includes('node .github/scripts/policy-judge.mjs ".github/scripts/policy/*.test.mjs" .github/scripts/yaml.test.mjs'), `npm run test:ci runs the policy otherwise: ${testCi}`);
  // The quick check of d471f7e: the policy imported tools/quick.mjs, which no pattern of
  // .github/CODEOWNERS held, and one line there turned the strict assertions into no-ops: this
  // policy passed 70 of 70 with a computed key planted in the harness. No module it loads may be
  // one an edit without the owner's review can change.
  const entries = policyEntries();
  // The policy's directory holds exactly its listed files, and npm run test:ci runs every listed
  // module, as node reads its glob, and nothing else there.
  const files = [...tracked()];
  assert.deepEqual(policyDirProblems(POLICY_LIST, files, read), []);
  assert.deepEqual(entries.filter((f) => f.startsWith(POLICY_DIR)), [...POLICY_LIST.modules].sort(), `npm run test:ci runs ${entries.join(", ")}`);
  // The list holds this directory alone, as modules.json's about says: its files are exactly the
  // modules there, while the libraries under lib/ and the vendored acorn, which those modules load,
  // are gate files the runtime admits, held by their pins and VENDORED, and in no list of the
  // policy's (the design of step 3, its S3-3).
  assert.deepEqual([...POLICY_FILES].sort(), files.filter((f) => f.startsWith(POLICY_DIR) && JS_MODULE.test(f)).sort(), "the policy's list holds other than the modules of its directory");
  const loaded = new Set(POLICY_LIST.modules.flatMap((m) => [...repoPaths([`node ${m}`])]));
  const acorn = ".github/scripts/vendor/acorn.mjs";
  assert.ok(loaded.has(acorn) && loaded.has(".github/scripts/lib/yaml.mjs"), "the policy's modules load no vendored acorn, or no library");
  assert.ok(!isPolicy(acorn) && admitted.includes(acorn), "the vendored acorn is a file of the policy's list, or one the runtime does not admit");
  assert.ok(/listed here; the libraries under \.\.\/lib\/ and the vendored acorn/.test(POLICY_LIST.about), "modules.json's about does not say what the list leaves out");
  // Planted, as the review of f217d1e found them: each must be refused.
  const moduleA = POLICY_LIST.modules[0];
  const renamed = (to) => files.map((f) => (f === moduleA ? to : f));
  const readAs = (to) => (f) => read(f === to ? moduleA : f);
  for (const [planted, what] of [
    [{ list: POLICY_LIST, files: renamed(moduleA.replace(/\.test\.mjs$/, ".mjs")), text: readAs(moduleA.replace(/\.test\.mjs$/, ".mjs")) }, "a module renamed to plain .mjs"],
    [{ list: POLICY_LIST, files: renamed(`${POLICY_DIR}.${moduleA.slice(POLICY_DIR.length)}`), text: readAs(`${POLICY_DIR}.${moduleA.slice(POLICY_DIR.length)}`) }, "a module renamed to a dotfile"],
    [{ list: POLICY_LIST, files: [...files, `${POLICY_DIR}extra.test.mjs`], text: read }, "a test module no list names"],
    [{ list: { ...POLICY_LIST, modules: POLICY_LIST.modules.slice(1) }, files: files.filter((f) => f !== moduleA), text: read }, "a module dropped from the list and the tree"],
    [{ list: { ...POLICY_LIST, modules: [...POLICY_LIST.modules, `${POLICY_DIR}ghost.test.mjs`] }, files, text: read }, "a module listed that is not there"],
    [{ list: { ...POLICY_LIST, checks: { ...POLICY_LIST.checks, [moduleA]: POLICY_LIST.checks[moduleA] - 1 } }, files, text: read }, "a module's count lowered"],
  ]) {
    assert.ok(policyDirProblems(planted.list, planted.files, planted.text).length > 0, `${what} passed`);
  }
  assert.ok(dotUnderWildcard(".github/scripts/policy/*.test.mjs", ".github/scripts/policy/.x.test.mjs") && !dotUnderWildcard(".github/scripts/policy/*.test.mjs", ".github/scripts/policy/x.test.mjs"), "node's glob read as matching a dotfile");
  assert.ok(entries.includes(".github/scripts/yaml.test.mjs"), `npm run test:ci runs ${entries.join(", ")}`);
});

check("the policy reads the commit checked out from .git, in each form git keeps it", () => {
  assert.match(gitHead(ROOT), /^[0-9a-f]{40}$/);
  const dir = fs.mkdtempSync(path.join(process.env.MENTE_POLICY_TEMP ?? os.tmpdir(), "git-head-"));
  try {
    const at = (...p) => path.join(dir, ...p);
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    // Detached, a loose ref, a packed ref, and a worktree whose .git file names its gitdir and its
    // commondir the repository's.
    fs.mkdirSync(at("plain", ".git", "refs", "heads"), { recursive: true });
    fs.writeFileSync(at("plain", ".git", "HEAD"), `${A}\n`);
    assert.equal(gitHead(at("plain")), A, "a detached HEAD");
    fs.writeFileSync(at("plain", ".git", "HEAD"), "ref: refs/heads/x\n");
    fs.writeFileSync(at("plain", ".git", "refs", "heads", "x"), `${B}\n`);
    assert.equal(gitHead(at("plain")), B, "a loose ref");
    fs.rmSync(at("plain", ".git", "refs", "heads", "x"));
    fs.writeFileSync(at("plain", ".git", "packed-refs"), `# pack-refs with: peeled\n${A} refs/heads/xy\n${B} refs/heads/x\n`);
    assert.equal(gitHead(at("plain")), B, "a packed ref, not the one it is a prefix of");
    fs.mkdirSync(at("plain", ".git", "worktrees", "w"), { recursive: true });
    fs.writeFileSync(at("plain", ".git", "worktrees", "w", "HEAD"), "ref: refs/heads/x\n");
    fs.writeFileSync(at("plain", ".git", "worktrees", "w", "commondir"), "../..\n");
    fs.mkdirSync(at("tree"));
    fs.writeFileSync(at("tree", ".git"), `gitdir: ${at("plain", ".git", "worktrees", "w")}\n`);
    assert.equal(gitHead(at("tree")), B, "a worktree's ref, packed in the common directory");
    fs.writeFileSync(at("plain", ".git", "HEAD"), "ref: refs/heads/none\n");
    assert.throws(() => gitHead(at("plain")), /which no ref file holds/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // And the policy reads its facts only at the commit checked out, and whole: facts of another
  // commit, none at all, with a part missing or of another type, are refused.
  assert.equal(FACTS.head, gitHead(ROOT));
  const whole = { head: "a".repeat(40), tracked: ["README.md", "a.ts"], modes: { "README.md": "100644 0", "a.ts": "100755 0" }, base: "b".repeat(40), tags: ["m0a"], baseRoadmap: "# Roadmap\n", stripped: { "a.ts": "const a       = 1;\n" } };
  assert.deepEqual(readFacts(JSON.stringify(whole), "a".repeat(40)), whole);
  assert.throws(() => readFacts(JSON.stringify(whole), "c".repeat(40)), /not of c+, the commit checked out/);
  assert.throws(() => readFacts(null, "a".repeat(40)), /no facts from the collector/);
  for (const part of ["tracked", "modes", "base", "tags", "baseRoadmap", "stripped"]) {
    const { [part]: _, ...rest } = whole;
    assert.throws(() => readFacts(JSON.stringify(rest), "a".repeat(40)), /not whole/, part);
  }
  assert.throws(() => readFacts(JSON.stringify({ ...whole, tracked: [] }), "a".repeat(40)), /not whole/, "no tracked file");
  for (const text of ["null", "[]", '"facts"', "7"]) assert.throws(() => readFacts(text, "a".repeat(40)), /not an object/, text);
  const misshapen = {
    "a tracked file that is not a string": { tracked: ["README.md", 7] },
    "a tracked file that is an object": { tracked: [{ toString: "README.md" }] },
    "a tracked file with no name": { tracked: ["README.md", ""] },
    "a tag that is not a string": { tags: ["m0a", null] },
    "a tag with no name": { tags: [""] },
    "a base that is a branch's name": { base: "main" },
    "a base that is a short commit id": { base: "b".repeat(12) },
    "a base in capitals": { base: "B".repeat(40) },
    "a base with more after its id": { base: `${"b".repeat(40)}\n` },
    "a base that is not a string": { base: 7 },
    "a base that is a list holding an id": { base: ["b".repeat(40)] },
    "a ROADMAP.md that is not a string": { baseRoadmap: ["# Roadmap\n"] },
    "a TypeScript file left out of the stripped texts": { stripped: {} },
    "a stripped text of no tracked TypeScript file": { stripped: { "a.ts": "", "b.ts": "" } },
    "a stripped text that is not a string": { stripped: { "a.ts": 7 } },
    "stripped texts as a list": { stripped: [""] },
    "modes as a list": { modes: [] },
    "modes that are null": { modes: null },
  };
  for (const [what, part] of Object.entries(misshapen)) {
    assert.throws(() => readFacts(JSON.stringify({ ...whole, ...part }), "a".repeat(40)), /not whole/, what);
  }
  // And the index the facts hold is one regular file per path, named so that every checkout writes
  // it as that one file (the design of 274's S1, A1, D1 and V1). This repository's index is.
  assert.deepEqual(indexProblems(FACTS.tracked, FACTS.modes), []);
  const R = "100644 0";
  const regular = (...paths) => Object.fromEntries(paths.map((p) => [p, R]));
  // Planted kinds: a link, which fs and node follow; a submodule; a conflict; modes of other paths.
  const id = "e".repeat(40);
  const linked = indexEntries(`120000 ${id} 0\t.github/scripts/lib/x.mjs\x00100644 ${id} 0\tREADME.md\x00`);
  assert.deepEqual(linked, { tracked: [".github/scripts/lib/x.mjs", "README.md"], modes: { ".github/scripts/lib/x.mjs": "120000 0", "README.md": R } });
  assert.match(indexProblems(linked.tracked, linked.modes).join("\n"), /^\.github\/scripts\/lib\/x\.mjs: 120000 0, not a regular file at stage 0/m);
  const conflicted = indexEntries(`100644 ${id} 1\ta.mjs\x00100644 ${id} 2\ta.mjs\x00100644 ${id} 3\ta.mjs\x00`);
  assert.deepEqual(conflicted, { tracked: ["a.mjs"], modes: { "a.mjs": "100644 1,100644 2,100644 3" } });
  assert.match(indexProblems(conflicted.tracked, conflicted.modes).join("\n"), /^a\.mjs: 100644 1,100644 2,100644 3, not a regular file at stage 0/m);
  assert.throws(() => indexEntries(`100644 ${id}\ta.mjs\x00`), /an entry the collector does not read/);
  assert.equal(indexEntries(`100644 ${id} 0\t__proto__\x00`).modes.__proto__, R, "a path named __proto__ is a key like any other");
  for (const [what, list, modes, why] of [
    ["a link", ["a.mjs"], { "a.mjs": "120000 0" }, /^a\.mjs: 120000 0, not a regular file/m],
    ["a submodule", ["sub"], { sub: "160000 0" }, /^sub: 160000 0, not a regular file/m],
    ["an entry at stage 1", ["a.mjs"], { "a.mjs": "100644 1" }, /^a\.mjs: 100644 1, not a regular file/m],
    ["a mode of no tracked path", ["a.mjs"], { ...regular("a.mjs"), "b.mjs": R }, /^b\.mjs: a mode of no tracked path$/m],
    ["a tracked path with no mode", ["a.mjs", "b.mjs"], regular("a.mjs"), /^b\.mjs: no mode in the index$/m],
    ["a path tracked twice", ["a.mjs", "a.mjs"], regular("a.mjs"), /^a path tracked twice$/m],
    ["modes as a list", ["a.mjs"], [], /^the index's modes are not an object$/m],
    // Planted names: what a case-insensitive checkout with 8.3 short names, or Windows, writes as
    // another file than the index names.
    ["a case twin", ["README.md", "readme.md"], regular("README.md", "readme.md"), /^readme\.md and README\.md: equal but for case/m],
    ["a directory in two cases", ["docs/a.md", "Docs/b.md"], regular("docs/a.md", "Docs/b.md"), /^Docs and docs: equal but for case/m],
    ["a file beside a directory of its name in another case", ["d/A", "d/a/x.mjs"], regular("d/A", "d/a/x.mjs"), /^d\/a and d\/A: equal but for case/m],
    ["a directory beside a file of its name in another case", ["e/B/y.mjs", "e/b"], regular("e/B/y.mjs", "e/b"), /^e\/b and e\/B: equal but for case/m],
    ["an 8.3 short name", ["github~1/scripts/x.mjs"], regular("github~1/scripts/x.mjs"), /^github~1\/scripts\/x\.mjs: a path outside/m],
    ["a name not ASCII", ["docs/caf\u00e9.md"], regular("docs/caf\u00e9.md"), /: a path outside/m],
    ["a space", ["docs/a b.md"], regular("docs/a b.md"), /: a path outside/m],
    ["a segment ending in .", ["docs./a.md"], regular("docs./a.md"), /^docs\.\/a\.md: a path outside/m],
    ["a file ending in .", ["a.mjs."], regular("a.mjs."), /^a\.mjs\.: a path outside/m],
    ["an empty segment", ["docs//a.md"], regular("docs//a.md"), /^docs\/\/a\.md: a path outside/m],
    ["a device name", [".github/scripts/con.mjs"], regular(".github/scripts/con.mjs"), /^\.github\/scripts\/con\.mjs: a reserved device name/m],
    ["a device name in capitals", ["docs/Aux.md"], regular("docs/Aux.md"), /^docs\/Aux\.md: a reserved device name/m],
    ["a device name as a directory", ["lpt9/a.md"], regular("lpt9/a.md"), /^lpt9\/a\.md: a reserved device name/m],
    ["a device name with two extensions", ["nul.tar.gz"], regular("nul.tar.gz"), /^nul\.tar\.gz: a reserved device name/m],
  ]) {
    assert.match(indexProblems(list, modes).join("\n"), why, what);
    if (!Array.isArray(modes)) assert.throws(() => readFacts(JSON.stringify({ ...whole, tracked: list, modes, stripped: {} }), "a".repeat(40)), /the index holds what the policy cannot read as one file on every checkout/, what);
  }
  // The controls: near misses that every checkout writes as the index names them.
  for (const list of [
    ["docs/a/x.md", "docs/ab/y.md"],
    ["docs/a.md", "docs/a.md.bak", "docs/A-b.md"],
    ["console.md", "com10.md", "lpt.md", "conx/a.md", "auxiliary.md", "a/nul-x.md"],
    [".github/x.yml", "a/.b/c", "a/_b-c.d/e"],
  ]) assert.deepEqual(indexProblems(list, { ...regular(...list), [list[0]]: "100755 0" }), [], list.join(" "));
});
