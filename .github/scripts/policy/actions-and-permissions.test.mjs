// The workflow policy: actions and permissions (README.md in this directory). What every workflow
// may run and with what token: pinned actions, read-only permissions, no expression in a script.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseYaml } from "../lib/yaml.mjs";
import { pins as actionPins, problems as actionPinProblems, taggedCommit } from "../lib/action-pins.mjs";
import { fileTextProblems, strangeCharacters, textPoints, treeTextProblems } from "../lib/repository-text.mjs";
import { codePointsOf } from "../lib/vendored.mjs";
import { GATE_FILES, PICTURES, VENDORED, isScriptFile, owns, textProblem } from "./pins.mjs";
import { HOOKS, ROOT, SHEBANG_FILES, read, tracked } from "./repo.mjs";
import { directiveProblems, shebangProblems } from "./starters.mjs";
import { PLATFORMS, RUNNERS, runnersOf } from "./sandbox.mjs";
import { BROKER_STEP, HELD_OUT_STEP, SECRET_SHELL, isStep } from "./secrets.mjs";
import { GATE_SHELL, GATE_SHELL_JOBS, GATE_SHELL_WINDOWS, MATRIX_RUNNER, MATRIX_SHELL, runsGateShell } from "./gate-shell.mjs";
import { REQUIRED_EVENTS, SHELLS, WORKFLOWS, allJobs, checkNames, isPlain, matrixLegs, needsOf, permissionProblems, requiredChecks, requiredJobs, stepKey, steps, triggers, workflows } from "./workflows.mjs";

/// Every check of this module counts itself when it runs, and the module fails when fewer ran than
/// FLOOR, the number of checks below: a skip or a filter of the test runner cannot leave the
/// policy passing with less of it checked. test_the_documentation_job_runs_the_workflow_policy keeps
/// each module's FLOOR equal to the checks it declares.
const FLOOR = 18;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of actions-and-permissions.test.mjs ran: a skip or a filter left the rest out`);
});
// ------------------------------------------------------------------- safety of every workflow

check("every file git tracks is UTF-8 text of printable ASCII, tab, LF and the characters of a closed list", () => {
  const allowed = textPoints(read(".github/text-points.txt"));
  const files = [...tracked()];
  const bytesOf = (f) => fs.readFileSync(path.join(ROOT, f));
  assert.deepEqual(treeTextProblems(files, bytesOf, allowed, PICTURES), [], "files that hold what .github/text-points.txt does not list, or that are not text and that PICTURES in .github/scripts/policy/pins.mjs does not name");
  for (const [f, { why }] of PICTURES) assert.ok(why.length > 5, `${f} has no reason`);
  // Each planted file is judged alone: the tree was read once, above, and the small tree at the end
  // shows that the rule of the tree asks the one of a file.
  // Planted: the six ways through of the check this one stands for, which walked the disk and refused
  // ranges of characters (the denylist sweep of 2026-12-23): a file that is not UTF-8, UTF-16 with a
  // mark and without one, a tracked directory of a name the walk passed over, another script, and marks
  // that show no sign. Then a line ending and a mark no reader shows, and a picture that is text.
  const han = String.fromCodePoint(0x4e2d, 0x6587);
  const planted = (file, bytes, pictures = PICTURES) => fileTextProblems(file, Buffer.from(bytes), allowed, pictures);
  for (const [file, bytes, problem] of [
    ["docs/a.txt", Buffer.concat([Buffer.from(`${han}\n`), Buffer.from([0xff])]), "not UTF-8"],
    ["docs/b.txt", Buffer.from(`\ufeff${han}\n`, "utf16le"), "not UTF-8"],
    ["docs/c.txt", Buffer.from("ab", "utf16le"), "line 1: U+0000"],
    ["docs/target/d.txt", `x\n${han}\n`, "line 2: U+4E2D U+6587"],
    ["docs/node_modules/e.txt", `${han}\n`, "line 1: U+4E2D U+6587"],
    ["docs/f.txt", "\u0434\u0430\n", "line 1: U+0434 U+0430"],
    ["docs/g.txt", "a\u202eb\u200bc\n", "line 1: U+202E U+200B"],
    ["docs/h.txt", "a\r\n", "line 1: U+000D"],
    ["docs/i.txt", "\ufeffa\n", "line 1: U+FEFF"],
  ])
    assert.deepEqual(planted(file, bytes), [`${file}: ${problem}`], file);
  assert.deepEqual(planted("docs/j.txt", `caf\u00e9 \u2014 \u2264\t\n`), [], "the list's own characters are refused");
  assert.deepEqual(planted("docs/k.txt", `${han}\n`.repeat(7)).at(-1), "docs/k.txt: 2 more lines");
  assert.deepEqual(planted("docs/l.png", `${han}\n`, new Map([...PICTURES, ["docs/l.png", { sha256: "", why: "planted" }]])), ["docs/l.png: listed as a picture, and no PNG"]);
  // A picture whose bytes behind the first eight are text, under a listed picture's name and digest.
  const [picture, { sha256 }] = [...PICTURES][0];
  const behind = Buffer.concat([bytesOf(picture).subarray(0, 8), Buffer.from(`${han}\n`)]);
  const found = planted("docs/m.png", behind, new Map([...PICTURES, ["docs/m.png", { sha256, why: "planted" }]]));
  assert.equal(found.length, 1);
  assert.match(found[0], /^docs\/m\.png: listed as a picture, and its SHA-256 is [0-9a-f]{64}, not the one listed/);
  // The lists hold nothing the tree does not: a character no file holds, and a picture that is gone.
  const small = (texts, points, pictures = new Map()) => treeTextProblems(Object.keys(texts), (f) => Buffer.from(texts[f]), points, pictures);
  const both = { "docs/a.txt": "\u00a7\n", "docs/b.txt": "\u2014\n" };
  assert.deepEqual(small(both, ["\u00a7", "\u2014"]), []);
  assert.deepEqual(small(both, ["\u00a7", "\u2014", "\u2191"]), ["U+2191: listed, and no file holds it"]);
  assert.deepEqual(small(both, ["\u00a7"]), ["docs/b.txt: line 1: U+2014"]);
  assert.deepEqual(small(both, ["\u00a7", "\u2014"], new Map([["docs/gone.png", { sha256: "", why: "planted" }]])), ["docs/gone.png: listed as a picture, and not tracked"]);
  // A character only a picture's bytes hold is held by no file.
  assert.deepEqual(small({ "docs/a.png": "\u2191" }, ["\u2191"], new Map([["docs/a.png", { sha256: "", why: "planted" }]])).at(-1), "U+2191: listed, and no file holds it");
  // The list's own form: a line it does not read is refused, and never passed over.
  assert.deepEqual(textPoints("# c\n\nU+00A7 SECTION SIGN\nU+2014 EM DASH\n"), ["\u00a7", "\u2014"]);
  for (const bad of ["U+2014", "u+2014 EM DASH", " U+2014 EM DASH", "U+2014 EM DASH\r", "U+0041 LATIN CAPITAL LETTER A", "U+110000 NONE", "U+2014..U+2020 SOME", "U+2014 EM DASH\nU+00A7 SECTION SIGN", "U+2014 EM DASH\nU+2014 EM DASH"]) {
    assert.throws(() => textPoints(bad), /of the list of characters/, JSON.stringify(bad));
  }
  assert.deepEqual(strangeCharacters("a\tb\n"), []);
});

check("every file under .github/, and every gate script, holds only printable ASCII, tab and LF", () => {
  // The first check, before any rule reads a workflow: GitHub's YAML reader breaks a line at NEL
  // (U+0085) and the line separators, where JavaScript's `.` and the readers here did not, so a
  // comment here was a step there, with no pin moved (the fourth review of PR 137). Every gate file
  // is ASCII today but the vendored files, each held to the code points VENDORED lists while its
  // bytes are VENDORED's (textProblem); anything else is refused, not read. Every gate script
  // too, wherever it lies (the harness, perf/, tools/): a bidirectional mark or a look-alike letter
  // shows a reviewer other code than the one that runs, which no runtime check can see (the design
  // review of step 3, its finding 3).
  const gateScript = (f) => GATE_FILES.some((p) => owns(p, f)) && isScriptFile(f, fs.readFileSync(path.join(ROOT, f)));
  const odd = [];
  for (const f of [...tracked()].filter((x) => x.startsWith(".github/") || gateScript(x))) {
    const problem = textProblem(f, fs.readFileSync(path.join(ROOT, f)));
    if (problem) odd.push(`${f}: ${problem}`);
  }
  assert.deepEqual(odd, [], "files under .github/, or gate scripts, hold bytes outside printable ASCII, tab and LF");
  // Planted: a Cyrillic look-alike in a harness module, beside the control that it is a gate
  // script the rule reads.
  assert.ok(gateScript("benchmark/harness/bench.ts") && gateScript("tools/git-hooks/pre-push") && gateScript("perf/lib.mjs"), "a gate script the rule leaves unread");
  assert.match(textProblem("benchmark/harness/bench.ts", Buffer.from("const \u0430 = 1;\n")), /^byte 0xd0/);
  // The exclusion is exactly that: the vendored file edited by one byte, a code point VENDORED does
  // not list, one it lists missing, a control or separator, and a byte order mark are each refused.
  const acorn = ".github/scripts/vendor/acorn.mjs";
  const bytes = fs.readFileSync(path.join(ROOT, acorn));
  assert.equal(VENDORED.length, 1);
  assert.equal(textProblem(acorn, bytes), null);
  assert.equal(textProblem(acorn, Buffer.concat([bytes, Buffer.from("\n")])), "byte 0xe2 at offset " + bytes.indexOf(0xe2));
  assert.match(textProblem(".github/x.mjs", Buffer.from("// \u2014\n")), /^byte 0xe2/);
  assert.equal(codePointsOf(Buffer.from('// a\u2014b\nconst s = "\u2026";\nconst t = `\u2014`;\n'), "x.mjs").codePoints.join(), "8212,8230");
  for (const [text, why] of [["\u2028", /U\+2028, neither/], ["\u202e", /U\+202E, neither/], ["\u0085", /U\+0085, neither/], ["\u00e9", /U\+00E9, neither/], ["\ufeffx", /byte order mark/]]) {
    assert.match(codePointsOf(Buffer.from(text), "x.mjs").problem, why, JSON.stringify(text));
  }
  assert.match(codePointsOf(Buffer.from([0x61, 0xc3]), "x.mjs").problem, /not exactly UTF-8/);
  // The first review of PR 254, its finding 4: punctuation and symbols a name may hold, each in a
  // module's code, are refused; and a file that is no module holds none at all.
  for (const text of ["const a\u00b7b = 1;", "const a\u203fb = 1;", "const a\uff3fb = 1;", "const \u2118 = 1;", "const \u212e = 1;", "const \u309b = 1;", "x(); // ok\nconst y\u00b7 = 2;"]) {
    assert.match(codePointsOf(Buffer.from(text), "x.mjs").problem ?? "", /outside a comment or a literal/, JSON.stringify(text));
  }
  assert.match(codePointsOf(Buffer.from("\u2014\n"), "acorn.LICENSE").problem, /is no module/);
  assert.match(codePointsOf(Buffer.from("// \u2014\nconst = ;\n"), "x.mjs").problem, /does not parse/);
  // The readers refuse such a character too, so that no later reading can depend on this check.
  const nel = String.fromCharCode(0x85);
  assert.throws(() => parseYaml(`jobs:\n  a:\n    steps:\n      - run: x\n      # x${nel}        continue-on-error: true\n`), /outside printable ASCII/);
  assert.match(actionPins("w.yml", `      # x${nel}      - uses: someone/action@main\n`)[0].unreadable, /outside printable ASCII/);
});

check("no workflow runs on pull_request_target or workflow_run", () => {
  for (const { file, doc } of workflows()) {
    for (const event of ["pull_request_target", "workflow_run"]) {
      assert.ok(!(event in triggers(doc)), `${file} runs on ${event}, which runs with the base's secrets and a write token`);
    }
  }
});

const readOnly = (permissions) =>
  permissions === "read-all" ||
  (permissions !== null && typeof permissions === "object" && Object.values(permissions).every((v) => v === "read" || v === "none"));

check("every workflow sets its permissions at the top, read-only wherever a required job runs", () => {
  for (const { file, doc } of workflows()) {
    assert.ok(doc.permissions !== undefined && doc.permissions !== null, `${file} has no top-level permissions:`);
    assert.notEqual(doc.permissions, "write-all", `${file} gives every permission`);
  }
  for (const { file, doc, id, job } of requiredJobs()) {
    assert.ok(readOnly(doc.permissions), `${file}: a required job runs under permissions broader than read: ${JSON.stringify(doc.permissions)}`);
    if ("permissions" in job) {
      assert.ok(readOnly(job.permissions), `${file}, job ${id}: a required job widens its permissions: ${JSON.stringify(job.permissions)}`);
    }
  }
});

check("every workflow's permissions are GitHub's scopes and values exactly, and no token can post a check run or a commit status", () => {
  for (const { file, doc } of workflows()) assert.deepEqual(permissionProblems(file, doc), []);
  // What passes: read alone, read-all, none at all, and the Pages job's pages and id-token write.
  const base = { permissions: { contents: "read" }, jobs: { j: { "runs-on": "ubuntu-24.04" } } };
  const job = (permissions) => ({ ...base, jobs: { j: { "runs-on": "ubuntu-24.04", permissions } } });
  for (const [what, doc] of [
    ["contents read", base],
    ["read-all", { ...base, permissions: "read-all" }],
    ["no permission at all", { ...base, permissions: {} }],
    ["vulnerability-alerts read", job({ "vulnerability-alerts": "read" })],
    ["a job with none of its own", { ...base, jobs: { j: { "runs-on": "ubuntu-24.04" } } }],
  ]) {
    assert.deepEqual(permissionProblems("x.yml", doc), [], what);
  }
  const deploy = (permissions, id = "deploy", top = { contents: "read" }) => ({ permissions: top, jobs: { [id]: { "runs-on": "ubuntu-24.04", permissions } } });
  assert.deepEqual(permissionProblems("pages-publish.yml", deploy({ contents: "read", pages: "write", "id-token": "write" })), [], "the Pages deployment's");
  // Planted: Pages or an OIDC token written anywhere else: another job, another workflow, the
  // publishing workflow's top, and its build job.
  for (const [what, file, doc] of [
    ["pages write in another job", "pages-publish.yml", deploy({ pages: "write" }, "build")],
    ["id-token write in another job", "pages-publish.yml", deploy({ "id-token": "write" }, "build")],
    ["pages write at the publishing workflow's top", "pages-publish.yml", deploy({ contents: "read" }, "deploy", { contents: "read", pages: "write" })],
    ["pages write in another workflow's job of that name", "ci.yml", deploy({ pages: "write" })],
    ["id-token write at another workflow's top", "x.yml", deploy({ contents: "read" }, "j", { "id-token": "write" })],
  ]) {
    assert.ok(permissionProblems(file, doc).some((p) => p.includes("which only pages-publish.yml#deploy may hold")), what);
  }
  // Planted, at the top and in a job: each way to post one, a key or a value GitHub does not name
  // as written, an expression, and the probe's own forging job.
  const forger = parseYaml(`name: Spoof
on:
  pull_request:
    branches: [main]
permissions:
  contents: read
jobs:
  forger:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      statuses: write
      checks: write
    steps:
      - run: gh api "repos/$GITHUB_REPOSITORY/check-runs" -f name="Workflow policy" -f head_sha="$SHA" -f status=completed -f conclusion=success
`);
  for (const [what, doc] of [
    ["checks write at the top", { ...base, permissions: { contents: "read", checks: "write" } }],
    ["statuses write at the top", { ...base, permissions: { contents: "read", statuses: "write" } }],
    ["write-all at the top", { ...base, permissions: "write-all" }],
    ["checks write in a job", job({ checks: "write" })],
    ["statuses write in a job", job({ statuses: "write" })],
    ["write-all in a job", job("write-all")],
    ["Checks: write", job({ Checks: "write" })],
    ["checks: Write", job({ checks: "Write" })],
    ["Write-All", job("Write-All")],
    ["Read-All", { ...base, permissions: "Read-All" }],
    ["an expression for the whole block", job("${{ inputs.permissions }}")],
    ["an expression for a value", job({ contents: "${{ inputs.access }}" })],
    ["a scope GitHub does not name", job({ models: "read" })],
    ["id-token read, which it does not admit", job({ "id-token": "read" })],
    ["vulnerability-alerts write, which it does not admit", job({ "vulnerability-alerts": "write" })],
    ["a value that is no string", job({ contents: true })],
    ["permissions with no value", job(null)],
    ["a list", job(["contents"])],
    ["the probe's forging job", forger],
    // The review of 5c01344f: a job named `__proto__`, which the reader once dropped.
    ["write-all in a job named __proto__", parseYaml("permissions:\n  contents: read\njobs:\n  __proto__:\n    runs-on: ubuntu-24.04\n    permissions: write-all\n")],
  ]) {
    assert.ok(permissionProblems("x.yml", doc).length > 0, `a workflow with ${what} passes`);
  }
});

/// What is wrong with the files of .github/workflows: anything but a workflow the policy reads,
/// a file directly in it named .yml or .yaml, exactly so. A file GitHub might run that workflows()
/// does not read (x.YML) would escape every rule.
export const workflowFileProblems = (paths) =>
  [...paths].filter((f) => f.startsWith(`${WORKFLOWS}/`) && !/^[^/]+\.(yml|yaml)$/.test(f.slice(WORKFLOWS.length + 1))).map((f) => `${f}: a file of ${WORKFLOWS} the policy does not read as a workflow`);

check("every file of .github/workflows is a workflow the policy reads", () => {
  assert.deepEqual(workflowFileProblems(tracked()), []);
  assert.deepEqual(workflowFileProblems(new Set([`${WORKFLOWS}/ci.yml`, `${WORKFLOWS}/x.yaml`, "docs/x.YML"])), []);
  for (const f of ["x.YML", "x.Yaml", "x.yml.bak", "x", "sub/x.yml", ".x.json"]) {
    assert.ok(workflowFileProblems(new Set([`${WORKFLOWS}/${f}`])).length > 0, `${f} in ${WORKFLOWS} passes`);
  }
  // And workflows() reads exactly the files this admits.
  const read = workflows().map(({ file }) => `${WORKFLOWS}/${file}`).sort();
  const admitted = [...tracked()].filter((f) => f.startsWith(`${WORKFLOWS}/`)).sort();
  assert.deepEqual(read, admitted);
});

/// What a `uses:` may say: a local action, or an action or reusable workflow pinned to a full
/// commit SHA, spelled in lower case alone. GitHub's owners and repositories are case-insensitive,
/// while every rule of the policy names an action in lower case (`actions/checkout@`), so an
/// `Actions/Checkout@` read as another action by every rule and as the checkout by GitHub (the
/// final review of 849d3db2: a checkout that kept its credentials passed). One spelling for each,
/// by this allowlist, and no rule reads a second.
const USES = /^(\.\/[a-z0-9._/-]+|[a-z0-9-]+\/[a-z0-9._-]+(\/[a-z0-9._/-]+)?@[0-9a-f]{40})$/;

check("every action is pinned to a full commit SHA", () => {
  for (const { file, id, job } of allJobs()) {
    const uses = [job.uses, ...steps(job).map((s) => s.uses)].filter((u) => u !== undefined);
    for (const u of uses) {
      assert.match(String(u), USES, `${file}, job ${id}: ${u} is not pinned to a full commit SHA, or not spelled in lower case`);
    }
  }
  const sha = "0".repeat(40);
  for (const u of [`Actions/Checkout@${sha}`, `actions/Checkout@${sha}`, `ACTIONS/checkout@${sha}`, `actions/checkout@${sha.toUpperCase().replace(/0/g, "A")}`, `owner/Repo/.github/workflows/x.yml@${sha}`, "./.github/actions/X", "actions/checkout@v4"]) {
    assert.doesNotMatch(u, USES, u);
  }
  for (const u of [`actions/checkout@${sha}`, `owner/repo/.github/workflows/x.yml@${sha}`, "./.github/actions/x"]) assert.match(u, USES, u);
});

check("every pinned action names its release, which the Documentation job checks the commit against", () => {
  // Offline, every pin carries its tag; the Documentation job asks GitHub that the tag names the
  // commit (.github/scripts/action-pins.mjs).
  for (const { file } of workflows()) {
    for (const p of actionPins(`${WORKFLOWS}/${file}`, read(`${WORKFLOWS}/${file}`))) {
      assert.equal(p.unreadable, undefined, `${p.at}: a uses: line the check of pins cannot read: ${p.unreadable}`);
      assert.notEqual(p.tag, null, `${p.at}: ${p.repo}@${p.sha} names no release in a comment`);
    }
  }
  const sha = (c) => c.repeat(40);
  const read2 = actionPins("w.yml", `      - uses: actions/checkout@${sha("a")} # v7.0.1\n        uses: org/repo/sub/path@${sha("b")}\n      - uses: ./local\n`);
  assert.deepEqual(read2.map((p) => [p.repo, p.tag]), [["actions/checkout", "v7.0.1"], ["org/repo", null]]);
  for (const line of [`      - "uses": actions/checkout@${sha("a")} # v7`, `      - { uses: actions/checkout@${sha("a")} }`, `      - uses: actions/checkout@${sha("a")} # v7 and more`, "      - uses: actions/checkout@v7", "      - uses: docker://alpine"]) {
    assert.equal(actionPins("w.yml", line).filter((p) => p.unreadable !== undefined).length, 1, `the check of pins passes over: ${line}`);
  }
  assert.equal(taggedCommit(`${sha("c")}\trefs/tags/v1\n${sha("d")}\trefs/tags/v1^{}\n`, "v1"), sha("d"), "an annotated tag is its peeled commit");
  assert.equal(taggedCommit(`${sha("c")}\trefs/tags/v1\n`, "v1"), sha("c"));
  assert.equal(taggedCommit("", "v1"), null);
  const remote = (repo, tag) => (tag === "v7.0.1" ? `${sha("a")}\trefs/tags/v7.0.1\n` : "");
  assert.deepEqual(actionPinProblems(read2.slice(0, 1), remote), []);
  const moved = actionPinProblems([{ ...read2[0], sha: sha("e") }], remote);
  assert.equal(moved.length, 1, "a commit other than its tag's");
  // A tag that names another commit never suggests following the tag: the pin stays.
  assert.match(moved[0], /keep the pin/, `the check of pins suggests following the tag: ${moved[0]}`);
  assert.equal(actionPinProblems([{ ...read2[0], tag: "v9" }], remote).length, 1, "a tag that is not there");
  assert.equal(actionPinProblems([read2[1]], remote).length, 1, "a pin without its tag");
});

check("every checkout drops its credentials", () => {
  for (const { file, id, job } of allJobs()) {
    for (const s of steps(job)) {
      if (String(s.uses ?? "").startsWith("actions/checkout@")) {
        assert.equal(s.with?.["persist-credentials"], false, `${file}, job ${id}: a checkout without persist-credentials: false`);
      }
    }
  }
});

check("no script holds an expression: values reach scripts through env", () => {
  for (const { file, id, job } of allJobs()) {
    for (const s of steps(job)) {
      const where = `${file}, job ${id}, step "${s.name ?? s.uses ?? String(s.run).split("\n")[0]}"`;
      if (typeof s.run === "string") {
        const found = s.run.match(/\$\{\{[\s\S]*?\}\}/);
        assert.equal(found, null, `${where}: ${found?.[0]} is written into the script; pass it through env:`);
      }
      assert.ok(!(s.with && "script" in s.with), `${where}: a script: input runs code the policy cannot read; use a run: step`);
    }
  }
});

/// The scripts that install the two linters and read every shell file, as the Documentation job runs
/// them.
const LINT_INSTALL = ".github/scripts/install-lint.sh";
const LINT_FILES = "bash .github/scripts/lint-sh.sh";
/// Why the job's `lines` do not lint every workflow and every shell file with the two linters, each
/// pinned to a version and checked against its digest in LINT_INSTALL.
function lintProblems(lines, readFile) {
  const found = [];
  const install = readFile(LINT_INSTALL);
  for (const tool of ["ACTIONLINT", "SHELLCHECK"]) {
    if (!new RegExp(`^${tool}_VERSION=\\d+\\.\\d+\\.\\d+$`, "m").test(install)) found.push(`${tool} is not pinned to a version`);
    if (!new RegExp(`^${tool}_SHA256=[0-9a-f]{64}$`, "m").test(install)) found.push(`${tool}'s download has no checksum`);
  }
  if ((install.match(/sha256sum -c -/g) ?? []).length !== 2) found.push("a download is not checked against its checksum");
  const at = lines.indexOf(`bash ${LINT_INSTALL}`);
  if (at < 0) found.push("nothing installs the linters");
  const workflowsRead = lines.findIndex((l) => l.startsWith('"$RUNNER_TEMP/lint/actionlint" -color -shellcheck "$RUNNER_TEMP/lint/shellcheck"'));
  if (workflowsRead <= at) found.push("actionlint does not run, after its install, with the pinned shellcheck");
  if (lines.indexOf(LINT_FILES) <= workflowsRead) found.push("shellcheck does not read the shell files after actionlint has read the workflows");
  const files = readFile(".github/scripts/lint-sh.sh");
  if (!/^git ls-files -z -- '\*\.sh' > /m.test(files) || !/^"\$RUNNER_TEMP\/lint\/shellcheck" --norc --shell=bash -x -- "\$\{files\[@\]\}"$/m.test(files)) found.push("lint-sh.sh does not give the pinned shellcheck every tracked shell file");
  return found;
}

check("the Documentation job lints every workflow with actionlint and shellcheck, both pinned by checksum", () => {
  const job = workflows().find((w) => w.file === "ci.yml").doc.jobs.docs;
  const lines = steps(job).map((s) => String(s.run ?? "").trim());
  assert.deepEqual(lintProblems(lines, read), []);
  // Planted: each part taken out.
  const install = read(LINT_INSTALL);
  const planted = (from, to, f = LINT_INSTALL) => {
    const text = read(f);
    assert.ok(text.includes(from), `${f} no longer holds ${from}`);
    return (g) => (g === f ? text.replace(from, () => to) : read(g));
  };
  for (const [what, l, r] of [
    ["a version that is a branch", lines, planted(/^ACTIONLINT_VERSION=.*$/m.exec(install)[0], "ACTIONLINT_VERSION=main")],
    ["no digest", lines, planted(/^SHELLCHECK_SHA256=.*$/m.exec(install)[0], "SHELLCHECK_SHA256=")],
    ["a download left unchecked", lines, planted(' | sha256sum -c -', "")],
    ["no reading of the shell files", lines.filter((x) => x !== LINT_FILES), read],
    ["no install", lines.filter((x) => x !== `bash ${LINT_INSTALL}`), read],
    ["the shell files read before the install", [LINT_FILES, ...lines.filter((x) => x !== LINT_FILES)], read],
    ["the shell files read between the install and actionlint", lines.flatMap((x) => (x === LINT_FILES ? [] : x === `bash ${LINT_INSTALL}` ? [x, LINT_FILES] : [x])), read],
    ["a softened reading of the shell files", lines.map((x) => (x === LINT_FILES ? `${x} || true` : x)), read],
    ["a reading of the shell files only named", lines.map((x) => (x === LINT_FILES ? `echo ${x}` : x)), read],
    ["the install after both", [...lines.filter((x) => x !== `bash ${LINT_INSTALL}`), `bash ${LINT_INSTALL}`], read],
    ["actionlint without shellcheck", lines.map((x) => x.replace(/ -shellcheck "[^"]*"/, "")), read],
    ["shellcheck over one file", lines, planted('-- "${files[@]}"', '-- "${files[0]}"', ".github/scripts/lint-sh.sh")],
  ]) assert.equal(lintProblems(l, r).length, 1, what);
});

check("a tracked file that starts with #! is named *.sh, or listed with its interpreter, and lint-sh.sh reads each listed file of a shell", () => {
  // The review of 289, F1: the two hooks have no extension, so `*.sh` did not read them.
  const all = [...tracked()];
  assert.deepEqual(shebangProblems(all, read), []);
  assert.deepEqual([...new Set(HOOKS.map((f) => SHEBANG_FILES.get(f)))], ["#!/bin/sh"], "a listed shell file that lint-sh.sh, which reads each as sh, would read as another shell");
  assert.deepEqual([...read(".github/scripts/lint-sh.sh").matchAll(/--shell=sh -x -- (.*)$/gm)].map((m) => m[1].split(" ")), [HOOKS]);
  const [hook, tool] = ["tools/git-hooks/pre-push", "tools/quick.mjs"];
  const planted = (file, text) => shebangProblems(all.includes(file) ? all : [...all, file], (f) => (f === file ? text : read(f)));
  assert.deepEqual(planted("tools/new.sh", "#!/bin/bash\n"), []);
  assert.deepEqual(planted("tools/new", "# #!/bin/bash\n"), []);
  for (const f of ["tools/new", "tools/new.bash", "tools/new.SH", "benchmark/new.py", "docs/new.md", "new.mjs"]) assert.deepEqual(planted(f, "#!x"), [`${f} starts with #! and is neither named *.sh nor listed in SHEBANG_FILES`]);
  for (const text of ["#!/bin/bash\n", "#!/bin/sh -e\n", "# none\n", ""]) assert.deepEqual(planted(hook, text), [`${hook} does not start with its line of SHEBANG_FILES, #!/bin/sh`]);
  assert.deepEqual(planted(tool, "#!/bin/sh\n"), [`${tool} does not start with its line of SHEBANG_FILES, #!/usr/bin/env node`]);
  assert.deepEqual(shebangProblems(all.filter((f) => f !== hook), read), [`SHEBANG_FILES names ${hook}, no file of the tree`]);
});

check("every shellcheck directive of a shell file has one of the forms in use", () => {
  const all = [...tracked()];
  assert.deepEqual(directiveProblems(all, read), []);
  const [script, hook] = [".github/scripts/tools.sh", "tools/git-hooks/pre-push"];
  const planted = (file, line) => directiveProblems(all, (f) => (f === file ? `${read(f)}\n${line}\ntrue\n` : read(f))).length;
  for (const [file, line] of [
    ...["disable=SC2015", "disable=SC2015,SC2086", "source=benchmark/harness/mounts.sh", "shell=bash"].map((d) => [script, `  # shellcheck ${d}`]),
    [hook, "# shellcheck shell=sh"],
    [script, "# Read with shellcheck disable=all."],
  ]) assert.equal(planted(file, line), 0, `${file}: ${line}`);
  for (const [file, line] of [
    ...["disable=all", "disable=SC2000-SC2999", "disable=SC2015,all", "disable=2015", "disable=SC201", "disable=SC20155", "disable=SC2015 shell=sh", "disable=SC2015 # why", "disable=SC2015 ", "source=/dev/null", "source=benchmark/harness/none.sh", "source=README.md", "source-path=SCRIPTDIR", "enable=all", "external-sources=true", "shell=sh", "shell=ksh", "shell=bash\r", ""].map((d) => [script, `# shellcheck ${d}`]),
    [hook, "# shellcheck shell=bash"],
    [script, "#shellcheck disable=SC2015"],
    [script, "#  shellcheck disable=SC2015"],
    [script, "#\u00a0shellcheck disable=SC2015"],
    [script, "#\tshellcheck\tdisable=SC2015"],
    [script, "true # shellcheck disable=SC2015"],
    [script, "## shellcheck disable=SC2015"],
  ]) assert.equal(planted(file, line), 1, `${file}: ${JSON.stringify(line)}`);
});

/// The jobs whose matrix a dispatch's input gives, each with its reason; every other matrix is a
/// literal. Such a job's workflow runs on no pull request, push or queue, and its name's literal
/// start is the start of no required check.
const MATRIX_FROM_INPUTS = new Map([["mutants-full.yml#full", "the shards to run are the dispatch's choice"]]);
/// The jobs whose matrix the plan of their workflow makes, each with its reason, by one key the name
/// reads: `${{ fromJSON(needs.<plan>.outputs.<key>s) }}` for a plan it needs, every leg run
/// (fail-fast off). Its name's literal start is the start of no required check, and its name, its
/// matrix value read as any text, is no required check, so no leg can report one; the aggregate
/// its plan feeds reads every leg's result.
const MATRIX_FROM_PLAN = new Map([["mutants.yml#shard", "the shards the plan made, as many as the diff's mutants need, which only the plan can count"]]);
/// Why a job of MATRIX_FROM_PLAN takes its matrix otherwise than from its plan, or could report a
/// required check.
export function planMatrixProblems(key, job, required) {
  const found = [];
  const strategy = job?.strategy;
  const name = String(job?.name ?? "");
  const refs = [...name.matchAll(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g)].map((m) => m[1]);
  const matrixKey = refs[0];
  if (refs.length !== 1) found.push(`${key}: its name reads ${refs.length} matrix values, not one`);
  if (!isPlain(strategy) || Object.keys(strategy).some((k) => k !== "fail-fast" && k !== "matrix") || strategy["fail-fast"] !== false) found.push(`${key}: its strategy is more than its matrix with fail-fast: false`);
  const matrix = strategy?.matrix;
  const value = isPlain(matrix) && Object.keys(matrix).length === 1 ? matrix[matrixKey] : undefined;
  const from = /^\$\{\{ fromJSON\(needs\.([\w-]+)\.outputs\.([\w-]+)\) \}\}$/.exec(String(value));
  if (!from || !needsOf(job).includes(from[1]) || from[2] !== `${matrixKey}s`) found.push(`${key}: its matrix is not \${{ fromJSON(needs.<plan>.outputs.${matrixKey}s) }} for a plan it needs`);
  const prefix = name.split("${{")[0];
  const pattern = new RegExp(`^${name.split(/\$\{\{\s*matrix\.[\w-]+\s*\}\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*")}$`);
  if (prefix.trim() === "" || required.some((c) => c.startsWith(prefix) || pattern.test(c))) found.push(`${key}: its name, "${name}", could report a required check`);
  return found;
}
/// Why a workflow's jobs could be named, run or set otherwise than the policy reads them: a name
/// spelled by an expression other than a matrix value, a runner that is no literal of RUNNERS, a
/// matrix, strategy or defaults holding an expression, an env or a step's inputs that are an
/// expression as a whole. The policy reads each as written; GitHub would evaluate it (the third
/// review of 980965e: `env: ${{ fromJSON(...) }}` set NODE_OPTIONS past TOOL_ENV, and a job named
/// by format() reported a required check's name).
/// The values a matrix gives a key in every combination, or null when some combination lacks the key
/// or the matrix is no literal; and whether a value renders in a name as the policy reads it: an
/// integer, or a word that starts with a letter and is none YAML or GitHub reads otherwise (the
/// fourth review of PR 137: `matrix.Name` for a key `name`, a key absent, `~` and `0.0` each rendered
/// otherwise than the policy read them).
export function matrixValuesOf(matrix, key) {
  if (!isPlain(matrix)) return null;
  if (Array.isArray(matrix[key])) return matrix[key];
  if (key in matrix && key !== "include" && key !== "exclude") return null;
  const include = matrix.include;
  if (!Array.isArray(include) || include.length === 0 || Object.keys(matrix).some((k) => k !== "include")) return null;
  return include.every((c) => isPlain(c) && Object.hasOwn(c, key)) ? include.map((c) => c[key]) : null;
}
const YAML_WORDS = /^(null|true|false|yes|no|on|off|y|n)$/i;
export const plainNameValue = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0) || (typeof v === "string" && /^[A-Za-z][A-Za-z0-9 _.,()+/-]*$/.test(v) && !YAML_WORDS.test(v));
export function expressionProblems(file, doc) {
  const found = [];
  const expression = (v) => /\$\{\{/.test(JSON.stringify(v ?? null));
  const mapping = (where, v) => {
    if (v !== undefined && !isPlain(v)) found.push(`${where} is an expression or no mapping: ${JSON.stringify(v)}`);
  };
  mapping(`${file}: env`, doc.env);
  if (doc.defaults !== undefined && (!isPlain(doc.defaults) || expression(doc.defaults))) found.push(`${file}: defaults are or hold an expression`);
  const runsOnPush = Object.keys(triggers(doc)).some((e) => REQUIRED_EVENTS.has(e));
  for (const [id, job] of Object.entries(doc.jobs ?? {})) {
    const key = `${file}#${id}`;
    const name = String(job?.name ?? id);
    if (/\$\{\{/.test(name.replace(/\$\{\{\s*matrix\.[\w-]+\s*\}\}/g, ""))) found.push(`${key}: its name holds an expression other than a matrix value: ${name}`);
    const planned = MATRIX_FROM_PLAN.has(key) && runsOnPush;
    if (planned) found.push(...planMatrixProblems(key, job, requiredChecks()));
    if (!MATRIX_FROM_INPUTS.has(key) && !planned) {
      const matrix = job?.strategy?.matrix;
      for (const [, ref] of name.matchAll(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g)) {
        const values = matrixValuesOf(matrix, ref);
        if (!values) found.push(`${key}: its name names matrix.${ref}, which its matrix does not give, in that very spelling, to every combination`);
        else if (!values.every(plainNameValue)) found.push(`${key}: its name names matrix.${ref}, whose values ${JSON.stringify(values)} GitHub could render otherwise than the policy reads them`);
      }
      if (isPlain(matrix)) {
        const keys = [...Object.keys(matrix), ...(Array.isArray(matrix.include) ? matrix.include.flatMap((c) => (isPlain(c) ? Object.keys(c) : [])) : [])];
        const byCase = new Map();
        for (const k of keys) {
          const held = byCase.get(k.toLowerCase());
          if (held !== undefined && held !== k) found.push(`${key}: its matrix holds the keys ${held} and ${k}, which GitHub reads as one`);
          byCase.set(k.toLowerCase(), k);
        }
      }
    }
    if (job?.strategy !== undefined && (!isPlain(job.strategy) || expression(job.strategy))) {
      const prefix = name.split("${{")[0];
      const allowed = (MATRIX_FROM_INPUTS.has(key) && !runsOnPush && prefix.trim() !== "" && ![...requiredChecks()].some((c) => c.startsWith(prefix))) || (planned && planMatrixProblems(key, job, requiredChecks()).length === 0);
      if (!allowed) found.push(`${key}: its strategy or matrix is or holds an expression, so the checks it reports and its runners cannot be read`);
    }
    const runners = runnersOf(job);
    if (!MATRIX_FROM_INPUTS.has(key) && (!runners || !runners.every((r) => RUNNERS.has(r)))) found.push(`${key}: runs-on ${JSON.stringify(job?.["runs-on"])} is no literal of RUNNERS nor a matrix value that is one`);
    mapping(`${key}: env`, job?.env);
    // A gate job on more than one OS takes its shell from its matrix, whose every value is a literal
    // shell of GATE_SHELLS (runsGateShell): MATRIX_SHELL exactly, and no other key beside it.
    const legShell = GATE_SHELL_JOBS.has(key) && runsGateShell(job) && JSON.stringify(job.defaults) === JSON.stringify({ run: { shell: MATRIX_SHELL } });
    if (job?.defaults !== undefined && !legShell && (!isPlain(job.defaults) || expression(job.defaults))) found.push(`${key}: its defaults are or hold an expression`);
    for (const s of steps(job ?? {})) {
      mapping(`${stepKey(file, id, s)}: env`, s.env);
      mapping(`${stepKey(file, id, s)}: with`, s.with);
    }
  }
  return found;
}

check("no workflow names a job, its runners, its matrix, its defaults or a whole env by an expression", () => {
  for (const { file, doc } of workflows()) assert.deepEqual(expressionProblems(file, doc), [], file);
  // The plants of the third review of 980965e.
  const job = (extra) => ({ name: "Rust (x86-64 Linux)", "runs-on": "ubuntu-24.04", steps: [{ run: "x" }], ...extra });
  const doc = (jobs, extra = {}) => ({ on: { pull_request: null }, jobs, ...extra });
  for (const [what, plant] of [
    ["a name by format()", doc({ shadow: job({ name: "${{ format('Rust ({0})', 'x86-64 Linux') }}" }) })],
    ["a matrix by fromJSON", doc({ shadow: job({ name: "Rust (${{ matrix.name }})", strategy: { matrix: "${{ fromJSON('{\"name\":[\"x86-64 Linux\"]}') }}" } }) })],
    ["a matrix value by an expression", doc({ shadow: job({ name: "Rust (${{ matrix.name }})", strategy: { matrix: { name: ["${{ format('x86-64 Linux') }}"] } } }) })],
    ["a runner by format()", doc({ extra: job({ "runs-on": "${{ format('{0}-24.04', 'ubuntu') }}" }) })],
    ["a runner of another label", doc({ extra: job({ "runs-on": "self-hosted" }) })],
    ["a job env by fromJSON", doc({ z3: job({ env: "${{ fromJSON('{\"NODE_OPTIONS\":\"--require ./x.js\"}') }}" }) })],
    ["a workflow env by fromJSON", doc({ z3: job() }, { env: "${{ fromJSON('{}') }}" })],
    ["a step env by fromJSON", doc({ z3: job({ steps: [{ run: "x", env: "${{ fromJSON('{}') }}" }] }) })],
    ["a step's inputs by fromJSON", doc({ z3: job({ steps: [{ uses: "actions/checkout@x", with: "${{ fromJSON('{}') }}" }] }) })],
    ["defaults by an expression", doc({ z3: job({ defaults: { run: { shell: "${{ 'bash' }}" } } }) })],
    // The fourth review's plants: names GitHub renders otherwise than the policy reads them.
    ["a matrix key named in another case", doc({ shadow: job({ name: "Rust (${{ matrix.Name }})", strategy: { matrix: { name: ["x86-64 Linux"] } } }) })],
    ["a matrix key absent", doc({ shadow: job({ name: "Documentation${{ matrix.nope }}", strategy: { matrix: { os: ["ubuntu-24.04"] } } }) })],
    ["a null matrix value", doc({ shadow: job({ name: "Fuzz${{ matrix.x }}", strategy: { matrix: { x: [null] } } }) })],
    ["a matrix value written as a float", doc({ shadow: job({ name: "Mutants in the diff (shard ${{ matrix.s }} of 4)", strategy: { matrix: { s: ["0.0"] } } }) })],
    ["a matrix value YAML reads as a word", doc({ shadow: job({ name: "Fuzz ${{ matrix.x }}", strategy: { matrix: { x: ["Null"] } } }) })],
    ["a key in some include entries only", doc({ shadow: job({ name: "Rust (${{ matrix.name }})", strategy: { matrix: { include: [{ name: "x86-64 Linux" }, { os: "ubuntu-24.04" }] } } }) })],
    ["two keys GitHub reads as one", doc({ shadow: job({ name: "Rust (${{ matrix.name }})", strategy: { matrix: { name: ["a"], Name: ["b"] } } }) })],
  ]) {
    assert.ok(expressionProblems("plant.yml", plant).length > 0, `the expression rule lets through ${what}`);
  }
  // A gate job's shell by its matrix, and the ways past it.
  const legs = [{ name: "a", os: "ubuntu-24.04", "gate-shell": GATE_SHELL }, { name: "b", os: "windows-2025", "gate-shell": GATE_SHELL_WINDOWS }];
  const byLeg = (shell = MATRIX_SHELL, include = legs, more = {}) => doc({ rust: job({ name: "Rust (${{ matrix.name }})", "runs-on": "${{ matrix.os }}", strategy: { matrix: { include } }, defaults: { run: { shell, ...more } } }) });
  assert.deepEqual(expressionProblems("ci.yml", byLeg()), []);
  for (const [what, file, plant] of [
    ["the matrix's shell in a job under no gate shell", "fine.yml", byLeg()],
    ["another key of the matrix", "ci.yml", byLeg("${{ matrix.shell }}")],
    ["an expression on the matrix's shell", "ci.yml", byLeg("${{ matrix.gate-shell || 'bash' }}")],
    ["a leg with a bare shell", "ci.yml", byLeg(MATRIX_SHELL, [legs[0], { ...legs[1], "gate-shell": "bash" }])],
    ["a leg with no shell", "ci.yml", byLeg(MATRIX_SHELL, [legs[0], { name: "b", os: "windows-2025" }])],
    ["a directory beside the matrix's shell", "ci.yml", byLeg(MATRIX_SHELL, legs, { "working-directory": "x" })],
  ]) {
    assert.ok(expressionProblems(file, plant).some((p) => p.endsWith("its defaults are or hold an expression")), `the expression rule lets through ${what}`);
  }
  // The shards' matrix, which only the plan can count, and the ways past it: a name that could
  // report "Mutants in the diff", a matrix from elsewhere or from a job it does not need, a leg that
  // stops the others, a name with no literal start.
  const shard = workflows().find((w) => w.file === "mutants.yml").doc.jobs.shard;
  const required = requiredChecks();
  assert.deepEqual(planMatrixProblems("mutants.yml#shard", shard, required), []);
  for (const [what, plant] of [
    ["a name that could be a required check", { ...shard, name: "Mutants in the diff${{ matrix.shard }}" }],
    ["a name with no literal start", { ...shard, name: "${{ matrix.shard }}" }],
    ["a matrix from an input", { ...shard, strategy: { "fail-fast": false, matrix: { shard: "${{ fromJSON(inputs.shards) }}" } } }],
    ["a matrix from a job it does not need", { ...shard, needs: [], strategy: { "fail-fast": false, matrix: { shard: "${{ fromJSON(needs.plan.outputs.shards) }}" } } }],
    ["a matrix of another output", { ...shard, strategy: { "fail-fast": false, matrix: { shard: "${{ fromJSON(needs.plan.outputs.count) }}" } } }],
    ["fail-fast left on", { ...shard, strategy: { matrix: shard.strategy.matrix } }],
    ["a second matrix key", { ...shard, strategy: { "fail-fast": false, matrix: { ...shard.strategy.matrix, os: ["ubuntu-24.04"] } } }],
  ]) {
    assert.ok(planMatrixProblems("mutants.yml#shard", plant, required).length > 0, `the plan's matrix rule lets through ${what}`);
  }
  assert.deepEqual(expressionProblems("fine.yml", doc({ rust: job({ name: "Rust (${{ matrix.name }})", "runs-on": "${{ matrix.os }}", strategy: { matrix: { include: [{ name: "x86-64 Linux", os: "ubuntu-24.04" }] } }, env: { MENTE_X: "${{ matrix.name }}" } }) })), []);
});

/// A word that names a platform, however it is spelled: a check's name holds one only inside its
/// runner's name of PLATFORMS.
const PLATFORM_WORD = /(?<![a-z])(?:linux|ubuntu|debian|windows|win|macos|darwin|x86|x64|amd|aarch|arm)(?![a-z])/i;
/// Why a job's checks could name another platform than the one they ran on: a runner PLATFORMS does
/// not hold; a check whose name holds a platform's word beside its runner's name; and, in a matrix, a
/// leg with an `os` or a runner of its own whose `name` is not its runner's, a leg whose `os` is not
/// the runner it runs on, or two legs on one runner. A check is required by its text alone, so a leg
/// named for Windows on a Linux runner would pass as the Windows one (the final pass on PR 293).
export function platformProblems(key, id, job) {
  const found = [];
  const ref = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(String(job["runs-on"]))?.[1];
  const legs = matrixLegs(id, job) ?? [{}];
  const seen = new Set();
  for (const [k, name] of checkNames(id, job).entries()) {
    const runner = ref === undefined ? job["runs-on"] : legs[k][ref];
    const platform = PLATFORMS.get(runner);
    if (platform === undefined) {
      found.push(`${key}: the check "${name}" runs on ${JSON.stringify(runner)}, a runner PLATFORMS does not hold`);
      continue;
    }
    if (PLATFORM_WORD.test(name.replace(platform, ""))) found.push(`${key}: the check "${name}" names another platform than its runner's, ${runner}: ${platform}`);
    if (ref === undefined && !("os" in legs[k])) continue;
    if ("os" in legs[k] && legs[k].os !== runner) found.push(`${key}: the leg of "${name}" has the os ${JSON.stringify(legs[k].os)} and runs on ${runner}`);
    if (legs[k].name !== platform) found.push(`${key}: the leg on ${runner} has the name ${JSON.stringify(legs[k].name)}, not "${platform}"`);
    if (seen.has(runner)) found.push(`${key}: two legs run on ${runner}`);
    seen.add(runner);
  }
  return found;
}

check("a check that names a platform runs on that platform's runner, in every workflow", () => {
  const jobs = allJobs();
  for (const { file, id, job } of jobs) assert.deepEqual(platformProblems(`${file}#${id}`, id, job), []);
  // Each required check that names a platform is one of those, on that platform's runner.
  const byPlatform = [...requiredChecks()].filter((c) => PLATFORM_WORD.test(c));
  assert.ok(byPlatform.length > 0);
  for (const c of byPlatform) {
    const { id, job, names } = jobs.find((j) => j.names.includes(c));
    const runner = job["runs-on"] === MATRIX_RUNNER ? matrixLegs(id, job)[names.indexOf(c)].os : job["runs-on"];
    assert.ok(c.endsWith(`(${PLATFORMS.get(runner)})`), `${c} is reported from ${runner}`);
  }
  // Planted in the real jobs whose required checks name a platform, under the gate shell and not.
  const real = (file, id) => structuredClone(jobs.find((j) => j.file === file && j.id === id).job);
  const leg = (job, os) => job.strategy.matrix.include.find((l) => l.os === os);
  for (const [file, id] of [["ci.yml", "debuggers"], ["generated.yml", "paths"], ["perf.yml", "kernels"]]) {
    for (const [what, plant, said] of [
      ["another platform's name", (j) => (leg(j, "ubuntu-24.04").name = "x86-64 Windows"), /names another platform than its runner's, ubuntu-24\.04: x86-64 Linux$/],
      ["a runner twice", (j) => j.strategy.matrix.include.push({ ...leg(j, "ubuntu-24.04") }), /: two legs run on ubuntu-24\.04$/],
      ["a runner the map does not hold", (j) => (leg(j, "ubuntu-24.04").os = "ubuntu-26.04"), /runs on "ubuntu-26\.04", a runner PLATFORMS does not hold$/],
      ["a leg with no name", (j) => delete leg(j, "ubuntu-24.04").name, /the leg on ubuntu-24\.04 has the name undefined, not "x86-64 Linux"$/],
      ["every leg on one runner", (j) => (j["runs-on"] = "ubuntu-24.04"), /has the os "ubuntu-24\.04-arm" and runs on ubuntu-24\.04$/],
      ["a name past the matrix's", (j) => (j.name = "Rust (x86-64 Windows, ${{ matrix.name }})"), /"Rust \(x86-64 Windows, AArch64 Linux\)" names another platform/],
    ]) {
      const job = real(file, id);
      plant(job);
      const problems = platformProblems(`${file}#${id}`, id, job);
      assert.ok(problems.some((p) => said.test(p)), `the platform rule lets through ${what} in ${file}#${id}: ${problems.join("; ")}`);
    }
  }
  // Two real legs with their names exchanged, each name still reported once.
  const swapped = real("ci.yml", "debuggers");
  [leg(swapped, "ubuntu-24.04").name, leg(swapped, "windows-2025").name] = ["x86-64 Windows", "x86-64 Linux"];
  assert.equal(platformProblems("ci.yml#debuggers", "debuggers", swapped).length, 4);
  // A job with no matrix, by its name or its id: its own platform's name passes, any other does not.
  const single = (name, on = "ubuntu-24.04") => platformProblems("plant.yml#x", "x", { name, "runs-on": on });
  for (const name of ["Rust (x86-64 Linux)", "Nightly alarm", "Warm caches", "Window of time"]) assert.deepEqual(single(name), [], name);
  for (const name of ["Rust (x86-64 Windows)", "Rust (AArch64 Linux)", "Rust (ARM64)", "Rust on macOS", "Rust win32", "Rust x86_64", "Linux", "x86-64 Linux and x86-64 Windows"]) assert.equal(single(name).length, 1, name);
  assert.equal(platformProblems("plant.yml#windows", "windows", { "runs-on": "ubuntu-24.04" }).length, 1);
  for (const on of ["macos-15", "windows-latest", ["ubuntu-24.04"], null, "${{ matrix.os }}"]) assert.equal(single("Rust", on).length, 1, JSON.stringify(on));
});

check("no two jobs of any workflow report a check of the same name", () => {
  // Whatever triggers it: a scheduled or dispatched job of a required check's name could land a
  // green check of that name on the commit.
  const seen = new Map();
  for (const { file, id, names } of allJobs()) {
    for (const name of names) {
      assert.ok(!seen.has(name), `the check "${name}" is reported by ${seen.get(name)} and by ${file}#${id}: a required check of that name would be ambiguous`);
      seen.set(name, `${file}#${id}`);
    }
  }
});

/// Whether a step's shell is one SHELLS names, or SECRET_SHELL on a secret step exactly.
const stepShellOk = (s) => SHELLS.has(s.shell) || (s.shell === SECRET_SHELL && (isStep(s, HELD_OUT_STEP) || isStep(s, BROKER_STEP)));

/// Whether a job's default shell is one SHELLS names, or the gate shell of a job under it, exactly:
/// GATE_SHELL, or MATRIX_SHELL with each leg's own (gate-shell.mjs holds the rest).
const jobShellOk = (key, job) => SHELLS.has(job.defaults.run.shell) || (GATE_SHELL_JOBS.has(key) && runsGateShell(job));

check("every step runs in a shell named bare", () => {
  const ci = workflows().find((w) => w.file === "ci.yml").doc.jobs;
  for (const id of ["docs", "rust"]) {
    assert.ok(jobShellOk(`ci.yml#${id}`, ci[id]));
    assert.ok(!jobShellOk("ci.yml#made-up", ci[id]), `the shell of ${id} passes in a job under no gate shell`);
    for (const shell of ["true {0}", `${GATE_SHELL} x`, "${{ matrix.os }}"]) assert.ok(!jobShellOk(`ci.yml#${id}`, { ...ci[id], defaults: { run: { shell } } }), `${id} passes with the shell ${shell}`);
  }
  // Planted: a template that could run nothing, and SECRET_SHELL on a step that is no secret step.
  assert.ok(stepShellOk(HELD_OUT_STEP) && stepShellOk(BROKER_STEP) && stepShellOk({ run: "x", shell: "bash" }));
  for (const s of [{ run: "x", shell: "true {0}" }, { run: "x", shell: SECRET_SHELL }, { ...BROKER_STEP, run: "true" }]) assert.ok(!stepShellOk(s), `a step with shell ${s.shell} and run ${s.run} passes`);
  for (const { file, doc } of workflows()) {
    const shell = doc.defaults?.run?.shell;
    if (shell !== undefined) assert.ok(SHELLS.has(shell), `${file}: defaults.run.shell: ${shell}`);
    for (const [id, job] of Object.entries(doc.jobs ?? {})) {
      const jobShell = job.defaults?.run?.shell;
      if (jobShell !== undefined) assert.ok(jobShellOk(`${file}#${id}`, job), `${file}, job ${id}: defaults.run.shell: ${jobShell}`);
      for (const s of steps(job)) {
        if ("shell" in s) assert.ok(stepShellOk(s), `${stepKey(file, id, s)}: shell: ${s.shell}`);
      }
    }
  }
});

check("the matrix names a check as GitHub does", () => {
  assert.deepEqual(checkNames("a", { name: "R (${{ matrix.name }})", strategy: { matrix: { include: [{ name: "L", os: "u" }] } } }), ["R (L)"]);
  assert.deepEqual(checkNames("a", { name: "S ${{ matrix.shard }}", strategy: { matrix: { shard: [0, 1] } } }), ["S 0", "S 1"]);
  // Planted: a job whose name leaves its legs to GitHub, which spells a nested value and a null by
  // rules of its own.
  for (const [name, matrix] of [["Fuzz", { include: [{ name: "x86-64 Linux" }] }], ["Fuzz", { include: [{ os: { image: "u", arch: "x64" } }] }], ["Fuzz", { include: [{ name: null }] }], [undefined, { shard: [0, 1] }], [undefined, { shard: [[0, 1], null] }]]) {
    assert.throws(() => checkNames("job", { name, strategy: { matrix } }), /^Error: job: the job runs once for each leg of its matrix, and its name, "(Fuzz|job)", has no matrix expression$/, JSON.stringify(matrix));
  }
  assert.deepEqual(checkNames("job", {}), ["job"]);
});
