// The workflow policy: how the tests run (README.md in this directory). Through the pinned nextest,
// under the shared limits, from a list read as nextest writes it.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { doctestProblems, problems as testListProblems, overrideTests } from "../lib/test-list.mjs";
import * as coverage from "../lib/coverage-drops.mjs";
import * as times from "../lib/test-times.mjs";
import { GATE_SHELL_JOBS, gateCommand, legOrderProblems, legScripts, runsGateShell } from "./gate-shell.mjs";
import { PINNED_JOBS } from "./pins.mjs";
import { filesUnder, read, tomlSubset, workspace } from "./repo.mjs";
import { MUTATION_JOBS, RAN, SANDBOX_SOURCES, TESTING_JOBS, VERIFY, runnersOf } from "./sandbox.mjs";
import { logicalLines, repoPaths, scriptTexts, stepKey, steps, workflows } from "./workflows.mjs";

/// Every check of this module counts itself when it runs, and the module fails when fewer ran than
/// FLOOR, the number of checks below: a skip or a filter of the test runner cannot leave the
/// policy passing with less of it checked. test_the_documentation_job_runs_the_workflow_policy keeps
/// each module's FLOOR equal to the checks it declares.
const FLOOR = 6;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of test-runs.test.mjs ran: a skip or a filter left the rest out`);
});
/// What .config/nextest.toml may hold, table by table, with the keys each must set: one set, or
/// for the overrides one set for each kind of override. To give nextest another table (a JUnit
/// report for ci, another test group), add it here with its keys in the same pull request, where
/// review sees what the table changes.
const NEXTEST_TABLES = new Map([
  ["profile.default", { array: false, keys: ["leak-timeout", "slow-timeout"] }],
  [
    "profile.default.overrides",
    {
      array: true,
      kinds: new Map([
        ["slow", ["filter", "slow-timeout"]],
        ["all-cores", ["filter", "test-group", "threads-required"]],
      ]),
    },
  ],
  ["profile.ci", { array: false, keys: ["fail-fast"] }],
  ["profile.ci.junit", { array: false, keys: ["path"] }],
  ["profile.mutants", { array: false, keys: ["fail-fast"] }],
  // The mutation runs' order: the tests that use every core after the others.
  ["profile.mutants.overrides", { array: true, kinds: new Map([["last", ["filter", "priority"]]]) }],
  ["test-groups", { array: false, keys: ["all-cores"] }],
]);
/// The limits, as .config/nextest.toml must state them, spaces aside: nextest reads them there, and
/// the policy holds this copy, so that a changed limit is a change to the policy too. A slow-timeout
/// in its table form stops the test; the string form only marks it slow.
const NEXTEST_VALUES = new Map([
  ["profile.default/slow-timeout", '{ period = "20s", terminate-after = 2 }'],
  ["profile.default/leak-timeout", '{ period = "100ms", result = "fail" }'],
  ["profile.default.overrides/slow-timeout", '{ period = "60s", terminate-after = 3 }'],
  ["profile.ci/fail-fast", "false"],
  ["profile.ci.junit/path", '"junit.xml"'],
  ["profile.mutants/fail-fast", "true"],
  ["profile.mutants.overrides/priority", "-100"],
  ["profile.default.overrides/test-group", '"all-cores"'],
  ["profile.default.overrides/threads-required", '"num-test-threads"'],
  ["test-groups/all-cores", "{ max-threads = 1 }"],
]);
/// The tests the overrides give their longer limit, each by its package and its whole path: more
/// time for another test is a change to the policy too.
const SLOW_TESTS = [
  ["mente-sema", "incremental::tests::test_a_session_reports_what_the_whole_module_check_does"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_1_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_2_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_3_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_4_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_5_of_5"],
  ["mente-cli", "mir_run::tests::test_mir_runs_every_agent_program_as_the_reference_interpreter_does"],
  ["mente-cli", "mir_run::coverage::test_generated_programs_reach_every_construct_of_the_grammar"],
  ["mente-interp", "tests::test_a_program_tier1_proves_never_trips_its_checks"],
  ["mente-cli", "mir_run::tests::test_native_code_runs_each_construct_as_the_reference_interpreter_does"],
  ["mente-cli", "smt_independent::tests::test_each_query_of_the_corpus_holds_exactly_of_the_inputs_whose_run_traps_there"],
];
/// The tests that run work on more than one thread at once (compiler/mente-threads),
/// which the override of the group `all-cores` runs alone, each taking every test thread, so that
/// none starves the tests beside it of time; under nextest, mente-threads fails any other test
/// that does. Each by its package and its whole path.
const ALL_CORES_TESTS = [
  ["mente-cli", "mir_mutants::tests::test_the_command_passes_or_fails_on_the_corpus_it_finds"],
  ["mente-cli", "mir_mutants::tests::test_the_corpus_passes_the_gate"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_generated_programs"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_1_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_2_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_3_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_4_of_5"],
  ["mente-cli", "mir_run::differential::tests::test_three_paths_agree_on_the_conformance_suite_part_5_of_5"],
  ["mente-cli", "test_mn_test_mutate_runs_the_demo_gate"],
  ["mente-cli", "test_fuzz_shares_runs_among_jobs_and_keeps_to_its_seconds"],
  ["mente-cli", "mir_run::coverage::test_generated_programs_reach_every_construct_of_the_grammar"],
  ["mente-cli", "mir_run::differential::tests::test_generated_programs_of_seeds_0_to_29_are_well_typed_and_replayable"],
  ["mente-cli", "mir_run::differential::tests::test_generated_programs_of_seeds_30_to_59_are_well_typed_and_replayable"],
  ["mente-cli", "mir_run::differential::tests::test_generated_programs_of_seeds_60_to_89_are_well_typed_and_replayable"],
];
/// Where the tests read the group's name: mente-threads fails a test outside the group named
/// there, so a group renamed in .config/nextest.toml and here alone would fail every test of the
/// group.
const CORES_GROUP = ["compiler/mente-threads/src/lib.rs", 'pub const GROUP: &str = "all-cores";'];

/// The tests an override's filter names, each as [package, path]: `(package(name) & test(=path))`
/// joined by `|`. The package keeps a test of the same path in another crate out, and the exact
/// path a test whose name contains it; anything else in the filter is an error.
export function filterTests(value) {
  const m = /^"""([\s\S]*)"""$/.exec(value) ?? /^"([^"\\]*)"$/.exec(value);
  assert.ok(m, `an override's filter is not a plain string: ${value}`);
  const filter = m[1];
  const term = /\(package\(([a-z][a-z0-9_-]*)\) & test\(=([^)]*)\)\)/g;
  const tests = [...filter.matchAll(term)].map((t) => [t[1], t[2]]);
  assert.ok(tests.length > 0, `an override's filter names no test by its package and path: ${filter}`);
  const rest = filter.replace(term, "").replace(/\s/g, "");
  assert.equal(rest, "|".repeat(tests.length - 1), `an override's filter is more than (package(name) & test(=path)) joined by |: ${filter}`);
  for (const [, p] of tests) assert.match(p, /^[A-Za-z_]\w*(::[A-Za-z_]\w*)*$/, `test(=${p}) is not a test's path`);
  return tests;
}

/// Where a test of a given path is in a package: each function of its name, in a file of the
/// package whose module path, with the inline modules declared in it, is the test's, at the
/// indentation rustfmt gives that depth, with whether it is a #[test] and whether it is ignored
/// ("yes", "no", or "unknown" for an ignore under a cfg_attr the policy does not read). A unit
/// test's path is its module path in its target; an integration test's, its path within its target
/// under tests/, a file or a directory with main.rs.
export function testsAt(dir, testPath, files) {
  const segments = testPath.split("::");
  const name = segments.pop();
  const found = [];
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const [file, text] of files) {
    const m = new RegExp(`^${escaped}/(src|tests)/(.+)\\.rs$`).exec(file);
    if (!m) continue;
    const parts = m[2].split("/");
    let modules;
    if (m[1] === "tests") {
      if (parts.length === 1 || (parts.length === 2 && parts[1] === "main")) modules = [];
      else modules = parts.slice(1).filter((p, k, all) => !(k === all.length - 1 && p === "mod"));
    } else if (parts.length === 1 && (parts[0] === "lib" || parts[0] === "main")) {
      modules = [];
    } else if (parts[0] === "bin" && (parts.length === 2 || (parts.length === 3 && parts[2] === "main"))) {
      modules = [];
    } else {
      modules = parts.filter((p, k, all) => !(k === all.length - 1 && p === "mod"));
    }
    if (modules.length > segments.length || modules.some((s, k) => s !== segments[k])) continue;
    const inline = segments.slice(modules.length);
    const lines = text.split(/\r?\n/);
    const declared = inline.every((mod, depth) => lines.some((l) => l === `${" ".repeat(4 * depth)}mod ${mod} {`));
    if (!declared) continue;
    const head = new RegExp(`^${" ".repeat(4 * inline.length)}(pub(\\([^)]*\\))? )?fn ${name}\\(\\)`);
    for (let k = 0; k < lines.length; k++) {
      if (!head.test(lines[k])) continue;
      const attributes = [];
      for (let j = k - 1; j >= 0 && /^\s*(#\[|\/\/)/.test(lines[j]); j--) if (/^\s*#\[/.test(lines[j])) attributes.push(lines[j].trim());
      let ignored = "no";
      for (const a of attributes) {
        if (/^#\[ignore\b/.test(a)) ignored = "yes";
        else if (/\bignore\b/.test(a) && a !== "#[cfg_attr(miri, ignore)]" && ignored === "no") ignored = "unknown";
      }
      found.push({ at: `${file}:${k + 1}`, test: attributes.includes("#[test]"), ignored });
    }
  }
  return found;
}

check("the tests run under the limits the policy holds, and every test given more time runs", () => {
  const tables = tomlSubset(read(".config/nextest.toml"), ".config/nextest.toml");
  const kindOf = new Map();
  for (const t of tables) {
    const allowed = NEXTEST_TABLES.get(t.name);
    const shown = t.array ? `[[${t.name}]]` : `[${t.name}]`;
    assert.ok(allowed && allowed.array === t.array, `.config/nextest.toml has ${shown}: to give nextest another table, add it to NEXTEST_TABLES in .github/scripts/policy/test-runs.test.mjs with the keys it may hold`);
    const sets = allowed.kinds ?? new Map([["", allowed.keys]]);
    const keys = [...t.keys.keys()].sort().join(", ");
    const kind = [...sets].find(([, k]) => [...k].sort().join(", ") === keys);
    assert.ok(kind, `${shown} sets ${keys || "nothing"}, not ${[...sets.values()].map((k) => k.join(", ")).join(" or ")}`);
    kindOf.set(t, kind[0]);
    for (const [key, value] of t.keys) {
      const held = NEXTEST_VALUES.get(`${t.name}/${key}`);
      if (held === undefined) continue;
      assert.equal(value.replace(/\s+/g, ""), held.replace(/\s+/g, ""), `${shown} ${key} = ${value}, where the policy holds ${held}: a limit changes in NEXTEST_VALUES too`);
    }
  }
  for (const name of ["profile.default", "profile.ci", "profile.mutants", "test-groups"]) assert.ok(tables.some((t) => t.name === name), `.config/nextest.toml has no [${name}]`);
  const namedBy = (kind) => tables.filter((t) => t.array && kindOf.get(t) === kind).flatMap((t) => filterTests(t.keys.get("filter")));
  const shown = (list) => list.map(([p, t]) => `${p} ${t}`).sort();
  assert.deepEqual(shown(namedBy("slow")), shown(SLOW_TESTS), "the overrides give their longer limit to other tests than SLOW_TESTS, or one twice: more time for a test is a change to the policy too");
  assert.deepEqual(shown(namedBy("all-cores")), shown(ALL_CORES_TESTS), "the overrides run alone other tests than ALL_CORES_TESTS, or one twice: a test that uses every core is a change to the policy too");
  // The mutation runs take exactly those tests last: a caught mutant stops at its first failing
  // test, and these hold the whole machine (the measure of PR 191's run 44959802577).
  assert.deepEqual(shown(namedBy("last")), shown(ALL_CORES_TESTS), "the mutation runs take other tests last than ALL_CORES_TESTS, or one twice");
  const named = [...namedBy("slow"), ...namedBy("all-cores")];
  const [coresFile, groupLine] = CORES_GROUP;
  const groupName = /"([^"]*)"/.exec(NEXTEST_VALUES.get("profile.default.overrides/test-group"))[1];
  const groupLines = read(coresFile).split(/\r?\n/).filter((l) => l === groupLine);
  assert.equal(groupLines.length, 1, `${coresFile} does not hold ${groupLine} once: the group its tests are held to is the group .config/nextest.toml names`);
  assert.equal(groupLine, `pub const GROUP: &str = "${groupName}";`, "CORES_GROUP names another group than the override's test-group");
  const crates = workspace();
  for (const [pkg, testPath] of named) {
    const crate = crates.get(pkg);
    assert.ok(crate, `package(${pkg}), named in .config/nextest.toml, is no member of the workspace`);
    const files = new Map(filesUnder(crate.dir).filter((f) => f.endsWith(".rs")).map((f) => [f, read(f)]));
    const found = testsAt(crate.dir, testPath, files);
    assert.equal(found.length, 1, `${pkg} ${testPath}, named in .config/nextest.toml, is ${found.length} functions of ${crate.dir}, not one: ${found.map((f) => f.at).join(", ")}`);
    assert.ok(found[0].test, `${pkg} ${testPath} at ${found[0].at} is no #[test]`);
    assert.equal(found[0].ignored, "no", `${pkg} ${testPath} at ${found[0].at} is ignored, or may be, so its limit holds for nothing the jobs run`);
  }
  // What the reader refuses rather than skips, and what it reads.
  const refused = [
    '[profile.ci]\n"slow-timeout" = 1\n',
    "[profile.ci]\nslow-timeout.period = 1\n",
    "[profile.ci]\nfail-fast = true\nfail-fast = false\n",
    "retries = 3\n[profile.ci]\n",
    "[profile.ci]\n[profile.ci]\n",
    "[profile.ci]\n[profile.ci]] \n",
    '[[profile.default.overrides]]\nfilter = """\ntest(=a)\n',
    '[[profile.default.overrides]]\nfilter = """\ntest(=a)\n""" x\n',
  ];
  for (const text of refused) assert.throws(() => tomlSubset(text, "f.toml"), /f\.toml:\d+/, text);
  const sample = tomlSubset('# a\n[profile.default] # b\n  slow-timeout = 1  # c\n[[profile.default.overrides]]\nfilter = """\n(package(x) & test(=a::b))\n| (package(y) & test(=c))\n""" # d\n[profile.ci]\nfail-fast = "a # b"\n', "f.toml");
  assert.deepEqual(sample.map((t) => t.name), ["profile.default", "profile.default.overrides", "profile.ci"]);
  assert.equal(sample[0].keys.get("slow-timeout"), "1");
  assert.equal(sample[2].keys.get("fail-fast"), '"a # b"');
  assert.deepEqual(filterTests(sample[1].keys.get("filter")), [["x", "a::b"], ["y", "c"]]);
  for (const v of ['"""\ntest(=a)\n"""', '"""\n(package(x) & test(a))\n"""', '"""\n(package(x) & test(=a)) | package(y)\n"""', '"""\n(package(x) & test(=a)) (package(x) & test(=b))\n"""', '"""\n(package(x) & test(=/a/))\n"""']) {
    assert.throws(() => filterTests(v), assert.AssertionError, v);
  }
  const unit = new Map([
    ["c/src/m.rs", "mod tests {\n    #[test]\n    fn t() {}\n\n    fn helper() {}\n\n    #[test]\n    #[ignore]\n    fn slow() {}\n\n    #[test]\n    #[cfg_attr(miri, ignore)]\n    fn native() {}\n\n    #[test]\n    #[cfg_attr(windows, ignore)]\n    fn unix() {}\n}\n"],
    ["c/src/lib.rs", "/// Doc.\n#[test]\nfn top() {}\n"],
    ["c/tests/cli.rs", "#[test]\nfn whole() {}\n"],
    ["c/tests/big/main.rs", "mod part;\n#[test]\nfn corpus() {}\n"],
    ["c/tests/big/part.rs", "#[test]\nfn piece() {}\n"],
  ]);
  const at = (p) => testsAt("c", p, unit);
  assert.deepEqual(at("m::tests::t"), [{ at: "c/src/m.rs:3", test: true, ignored: "no" }]);
  assert.deepEqual(at("m::tests::helper").map((f) => f.test), [false]);
  assert.deepEqual(at("m::tests::slow").map((f) => f.ignored), ["yes"]);
  assert.deepEqual(at("m::tests::native").map((f) => f.ignored), ["no"]);
  assert.deepEqual(at("m::tests::unix").map((f) => f.ignored), ["unknown"]);
  assert.deepEqual(at("m::t"), []);
  assert.deepEqual(at("top").map((f) => f.at), ["c/src/lib.rs:3"]);
  assert.deepEqual(at("whole").map((f) => f.at), ["c/tests/cli.rs:2"]);
  assert.deepEqual(at("corpus").map((f) => f.at), ["c/tests/big/main.rs:3"]);
  assert.deepEqual(at("part::piece").map((f) => f.at), ["c/tests/big/part.rs:2"]);
});
/// The step of the required Rust jobs that runs the tests: the shared limits first, then nextest's
/// own binary under the ci profile, with nothing after either that could filter, retry or forgive a
/// failure, then the check that the tests ran in the sandbox, and nothing on the step but its name
/// and this script.
const [LIMITS] = SANDBOX_SOURCES;
const NEXTEST_LINE = ". .github/scripts/limits.sh; cargo-nextest nextest run --locked --workspace --profile ci";
/// What stands from the tests on, a step each with nothing between: the tests, their two checks, the
/// report of their times, and the check of the tools after it.
const NEXTEST_LINES = [NEXTEST_LINE, RAN, VERIFY, "node .github/scripts/test-times.mjs", VERIFY];
/// Whether a line, its prefix aside, runs the tests, nextest's or the mutants', and so under the limits.
const RUNS_TESTS = /^(cargo nextest run\b|cargo-nextest nextest run\b|cargo mutants (?!.*--list))/;
/// Why the steps of the Rust jobs do not run and report the tests as NEXTEST_LINES says, on every
/// runner: one step names nextest's run, and it and the four after it are those lines, each with its
/// name and its script alone but the report, which has its runner in its environment besides.
function testStepsProblems(all) {
  const at = all.flatMap((s, k) => (/nextest\s+run/.test(String(s.run ?? "")) ? [k] : []));
  if (at.length !== 1) return [`${at.length} steps run the tests through nextest, not one`];
  return NEXTEST_LINES.flatMap((line, k) => {
    const s = all[at[0] + k] ?? {};
    const report = line.endsWith("/test-times.mjs");
    const held = String(s.run ?? "").trim() === line && Object.keys(s).sort().join() === (report ? "env,name,run" : "name,run");
    const env = !report || JSON.stringify(s.env) === JSON.stringify({ GATE_IN_RUNNER: "${{ matrix.os }}" });
    return held && env ? [] : [`step ${k + 1} from the tests on is ${JSON.stringify(s)}, not ${line} alone`];
  });
}

// Each reads a step's own lines: the sandbox's check holds that no line of a testing job stands
// anywhere else (outOfSight in sandbox.mjs).
check("the tests run through the pinned nextest under the shared limits, which no setting can lift", () => {
  for (const key of TESTING_JOBS) {
    assert.ok(PINNED_JOBS.has(key), `${key}, a testing job, is not pinned`);
    const [file, id] = key.split("#");
    const w = workflows().find((x) => x.file === file);
    const job = w.doc.jobs[id];
    const all = steps(job);
    const installs = all.filter((s) => /nextest/.test(String(s.run ?? "")) && /install/.test(String(s.run ?? "")));
    assert.deepEqual(installs.map((s) => String(s.run).trim()), ["bash .github/scripts/install-nextest.sh"], `${key}: nextest is installed other than by install-nextest.sh`);
    for (const s of all) assert.doesNotMatch(String(s.run ?? ""), /GITHUB_ENV|GITHUB_PATH/, `${stepKey(file, id, s)} sets the environment of the steps after it`);
    // Every line that runs tests, nextest's or the mutants', comes after the step sources the
    // shared limits.
    // Under GATE_SHELL the limits are the line's own prefix.
    const gated = GATE_SHELL_JOBS.has(key);
    const outside = (run) => {
      const lines = logicalLines(run).map((l) => l.trim());
      const source = lines.indexOf(LIMITS);
      return lines.filter((l, k) => (gated ? RUNS_TESTS.test(gateCommand(l, key).command) && gateCommand(l, key).prefix !== LIMITS : RUNS_TESTS.test(l) && !(source >= 0 && source < k)));
    };
    for (const s of all.filter((x) => typeof x.run === "string")) assert.deepEqual(outside(s.run), [], `${stepKey(file, id, s)} runs tests outside the shared limits`);
    for (const l of ["cargo-nextest nextest run", "cargo nextest run", "cargo mutants --in-place"]) {
      assert.deepEqual(outside(`${l}\n`), [l]);
      assert.equal(outside(`. .github/scripts/test-sandbox-env.sh${gated ? ";" : "\n"} ${l}\n`).length, 1, l);
      assert.deepEqual(outside(`${LIMITS}${gated ? ";" : "\n"} ${l}\n`), [], l);
    }
    // The tools are recorded right after nextest is installed, before any code of the change
    // runs, and every later step that runs a script checks them at its end, before a final exit.
    const install = all.findIndex((s) => String(s.run ?? "").trim() === "bash .github/scripts/install-nextest.sh");
    const record = all.findIndex((s) => String(s.run ?? "").trim() === "/usr/bin/bash .github/scripts/tools.sh record");
    assert.ok(install >= 0 && record === install + 1, `${key}: the tools are not recorded right after nextest is installed`);
    // Under GATE_SHELL each check is a step of its own, in the shell of the job, and legOrderProblems
    // holds that one follows each line, or the group it ends.
    if (gated) {
      for (const runner of runnersOf(job)) assert.deepEqual(legOrderProblems(legScripts(key, job, runner), true, key), [], `${key} on ${runner}`);
      continue;
    }
    for (const s of all.slice(record + 1).filter((x) => typeof x.run === "string")) {
      const lines = s.run.trimEnd().split("\n");
      const last = lines.at(-1) === 'exit "$failed"' ? lines.at(-2) : lines.at(-1);
      assert.equal(last, "/usr/bin/bash .github/scripts/tools.sh verify", `${stepKey(file, id, s)} runs code of the change and does not check the tools at its end`);
    }
    // limits.sh is a bash script, sourced: the steps that source it run in bash, named, or by
    // default on a Linux runner.
    for (const s of all.filter((x) => /^\. \.github\/scripts\/limits\.sh$/m.test(String(x.run ?? "")))) {
      const shell = s.shell ?? job.defaults?.run?.shell ?? w.doc.defaults?.run?.shell;
      const linux = /^ubuntu-/.test(String(job["runs-on"]));
      assert.ok(shell === "bash" || (shell === undefined && linux), `${stepKey(file, id, s)} sources limits.sh in ${shell ?? "the runner's default shell"}, not bash`);
    }
  }
  // The required Rust jobs: the tests and their report, exactly, in the gate shell on every runner.
  const rustJob = workflows().find((w) => w.file === "ci.yml").doc.jobs.rust;
  assert.ok(GATE_SHELL_JOBS.has("ci.yml#rust") && runsGateShell(rustJob), "the Rust jobs do not run their steps in the gate shell on every runner");
  assert.deepEqual(testStepsProblems(steps(rustJob)), [], "the Rust jobs' tests do not run as NEXTEST_LINES in .github/scripts/policy/test-runs.test.mjs reads them");
  const testsAt = steps(rustJob).findIndex((s) => String(s.run ?? "").trim() === NEXTEST_LINE);
  for (const [what, change] of [
    ["a filter", (all) => (all[testsAt].run = `${NEXTEST_LINE} -E x`)],
    ["another profile", (all) => (all[testsAt].run = NEXTEST_LINE.replace("--profile ci", "--profile mutants"))],
    ["a condition", (all) => (all[testsAt].if = "matrix.os == 'ubuntu-24.04'")],
    ["a failure forgiven", (all) => (all[testsAt]["continue-on-error"] = true)],
    ["a second run", (all) => all.push(all[testsAt])],
    ["no run", (all) => all.splice(testsAt, 1)],
    ["no check of the sandbox", (all) => all.splice(testsAt + 1, 1)],
    ["a report before the check of the tools", (all) => all.splice(testsAt + 2, 1)],
    ["no report", (all) => all.splice(testsAt + 3, 2)],
    ["no check of the tools after the report", (all) => all.splice(testsAt + 4, 1)],
    ["a line between them", (all) => all.splice(testsAt + 1, 0, { name: "x", run: "true" })],
    ["a report that names another runner", (all) => (all[testsAt + 3].env = { GATE_IN_RUNNER: "ubuntu-24.04" })],
    ["a report with a variable more", (all) => (all[testsAt + 3].env.GATE_IN_X = "1")],
    ["a report on one runner", (all) => (all[testsAt + 3].if = "runner.os == 'Linux'")],
  ]) {
    const all = structuredClone(steps(rustJob));
    change(all);
    assert.ok(testStepsProblems(all).length > 0, `the Rust jobs' tests may have ${what}`);
  }
  // The mutation runs and their plan: their tests under the mutants profile, inside the same
  // limits.
  for (const key of TESTING_JOBS.filter((k) => !k.startsWith("ci.yml#"))) {
    const w = workflows().find((x) => x.file === key.split("#")[0]);
    assert.equal(w.doc.env?.NEXTEST_PROFILE, "mutants", `${key} runs its tests under another profile`);
  }
  for (const key of MUTATION_JOBS) {
    const [file, id] = key.split("#");
    const w = workflows().find((x) => x.file === file);
    const mutate = steps(w.doc.jobs[id]).filter((s) => /^cargo mutants (?!.*--list)/m.test(String(s.run ?? "")));
    assert.ok(mutate.length > 0, `${file}: no step runs cargo mutants`);
    for (const s of mutate) {
      const body = String(s.run).split("\n");
      const source = body.indexOf(". .github/scripts/limits.sh");
      const first = body.findIndex((l) => /^cargo mutants (?!.*--list)/.test(l));
      assert.ok(source >= 0 && source < first, `${stepKey(file, id, s)}: cargo mutants runs outside the shared limits`);
    }
  }
});

check("the list of tests is read as nextest writes it", () => {
  const list = (cases) => ({ "rust-suites": Object.fromEntries(cases.map(([pkg, bin, names], k) => [`${bin}${k}`, { "package-name": pkg, "binary-id": bin, testcases: Object.fromEntries(names.map(([n, ignored]) => [n, { ignored, "filter-match": { status: "matches" } }])) }])) });
  const toml = '(package(a) & test(=m::slow))\n| (package(b) & test(=slow))\n';
  const ok = list([["a", "a", [["m::slow", false], ["m::quick", false], ["m::later", true]]], ["b", "b::it", [["slow", false]]]]);
  assert.deepEqual(testListProblems(ok, "# ignored\na m::later\n", toml), []);
  assert.equal(testListProblems(ok, "", toml).length, 1, "an ignored test the list does not name");
  assert.equal(testListProblems(ok, "a m::later\na m::quick\n", toml).length, 1, "a listed test that is not ignored");
  assert.equal(testListProblems(list([["a", "a", [["m::slow", true], ["m::later", true]]], ["b", "b::it", [["slow", false]]]]), "a m::later\na m::slow\n", toml).length, 1, "a slow test that is ignored");
  assert.equal(testListProblems(list([["a", "a", [["m::later", true]]], ["b", "b::it", [["slow", false]]]]), "a m::later\n", toml).length, 1, "a slow test compiled out");
  assert.equal(testListProblems(list([]), "", "").length, 1, "an empty list");
  // Every override's tests, the mutation runs' order naming the all-cores group's again.
  assert.deepEqual(overrideTests(read(".config/nextest.toml")).sort(), [...SLOW_TESTS, ...ALL_CORES_TESTS, ...ALL_CORES_TESTS].map(([p, t]) => `${p} ${t}`).sort(), "lib/test-list.mjs reads the overrides' tests as the policy does");
  // The doctests' list, as `cargo test --doc -- --list` prints it.
  const none = "   Doc-tests mente_ast\n0 tests, 0 benchmarks\n   Doc-tests mente_mir\n0 tests, 0 benchmarks\n";
  assert.deepEqual(doctestProblems(none), []);
  // As the jobs print it, under CARGO_TERM_COLOR=always: the header coloured.
  assert.deepEqual(doctestProblems("\x1b[1m\x1b[32m   Doc-tests\x1b[0m mente_ast\n0 tests, 0 benchmarks\n"), []);
  assert.equal(doctestProblems(`${none}   Doc-tests mente_sema\ncompiler/mente-sema/src/lib.rs - f (line 3): test\n1 test, 0 benchmarks\n`).length, 1, "a library with a doctest");
  assert.equal(doctestProblems("   Doc-tests mente_ast\n   Doc-tests mente_mir\n0 tests, 0 benchmarks\n").length, 1, "a library without its count");
  assert.equal(doctestProblems("   Compiling mente-ast\n").length, 1, "no library at all");
});

/// A JUnit report as nextest writes one, of the times given by `<binary id> <test name>`, with the
/// count it states.
function junitOf(timesById, stated = Object.keys(timesById).length) {
  const suites = new Map();
  for (const [id, secs] of Object.entries(timesById)) {
    const [binary, name] = id.split(" ");
    suites.set(binary, [...(suites.get(binary) ?? []), `    <testcase name="${name}" classname="${binary}" timestamp="2026-11-22T06:20:00.000+00:00" time="${secs}">\n    </testcase>`]);
  }
  const body = [...suites].map(([binary, cases]) => `  <testsuite name="${binary}" tests="${cases.length}" disabled="0" errors="0" failures="0">\n${cases.join("\n")}\n  </testsuite>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="nextest-run" tests="${stated}" skipped="0" failures="0" errors="0" uuid="u" timestamp="t" time="1">\n${body.join("\n")}\n</testsuites>\n`;
}

/// A slow-timeout of .config/nextest.toml in seconds: its period times the periods it ends after.
const stopOfTimeout = (value) => {
  const m = /period = "(\d+)s", terminate-after = (\d+)/.exec(value);
  return Number(m[1]) * Number(m[2]);
};

check("every test's share of its stop is reported on every runner, and only a broken report fails", () => {
  // The report nextest writes is the one the step reads, and the stops are nextest's own.
  const junitPath = /"([^"]*)"/.exec(NEXTEST_VALUES.get("profile.ci.junit/path"))[1];
  assert.equal(times.REPORT, `target/nextest/ci/${junitPath}`, "lib/test-times.mjs reads another report than the ci profile's");
  assert.equal(times.DEFAULT_STOP, stopOfTimeout(NEXTEST_VALUES.get("profile.default/slow-timeout")), "the default stop is not nextest's");
  assert.equal(times.LONGER_STOP, stopOfTimeout(NEXTEST_VALUES.get("profile.default.overrides/slow-timeout")), "the longer stop is not nextest's");
  assert.deepEqual([...times.longerTests(read(".config/nextest.toml"))].sort(), SLOW_TESTS.map(([p, n]) => `${p} ${n}`).sort(), "lib/test-times.mjs gives the longer stop to other tests than SLOW_TESTS");
  // The Rust jobs report right after their tests and those tests' checks, with their runner alone, on
  // every runner of the matrix, and nothing on the step forgives its failure.
  const rust = workflows().find((w) => w.file === "ci.yml").doc.jobs.rust;
  assert.deepEqual(testStepsProblems(steps(rust)), []);
  assert.equal(rust["continue-on-error"], undefined, "the Rust jobs forgive a failed step");

  // The report as nextest writes it: a failed, errored or skipped test has no time of its own, and
  // the count read is the count stated.
  const xml = '<testsuites tests="5" skipped="1" failures="1" errors="0"><testsuite name="mente-cli::reproducible" tests="3">\n<testcase name="a&lt;b" classname="mente-cli::reproducible" time="30.101">\n</testcase>\n<testcase name="failed" classname="mente-cli::reproducible" time="2"><failure message="x"/></testcase>\n<testcase name="skipped" classname="mente-cli::reproducible" time="0"><skipped/></testcase>\n</testsuite><testsuite name="mente-sema"><testcase name="t" time="1.5"/><testcase name="u" time="0.2"/></testsuite></testsuites>';
  assert.deepEqual([...times.junitTimes(xml)], [["mente-cli::reproducible a<b", 30.101], ["mente-sema t", 1.5], ["mente-sema u", 0.2]]);
  assert.throws(() => times.junitTimes(xml.replace('tests="5"', 'tests="6"')), /states 4 tests that passed, and 3 were read/);
  assert.throws(() => times.junitTimes('<testsuites tests="0"></testsuites>'), /states 0/);
  assert.throws(() => times.junitTimes('<testsuite><testcase name="t" time="1"/></testsuite>'), /binary, name and time/);
  // The stops: a test the longer group names is held to 180 s, any other to 40.
  const longer = new Set(["mente-cli mir_run::coverage::slow"]);
  assert.equal(times.stopOf("mente-cli::bin/mn mir_run::coverage::slow", longer), times.LONGER_STOP);
  assert.equal(times.stopOf("mente-cli::reproducible slow", longer), times.DEFAULT_STOP);

  // Planted: a notice past NOTICE of a test's stop, none at it, the longer group by its own stop,
  // highest first, and the message escaped as GitHub reads a workflow command.
  const noticed = (current) => times.report("windows-2025", times.shares(new Map(Object.entries(current)), longer)).lines.filter((l) => l.startsWith("::notice "));
  assert.deepEqual(noticed({ "mente-cli::reproducible t": 18 }), [], "a test at 45% of its stop draws a notice");
  assert.deepEqual(noticed({ "mente-cli::reproducible t": 18.1 }), ["::notice title=A test near its stop::mente-cli::reproducible t took 18.1 s on windows-2025, 45.3%25 of its stop of 40 s"], "a test past 45% of its stop draws no notice, or one GitHub misreads");
  // A share past NOTICE never reads as NOTICE: rounded up to a tenth of a percent, and exactly
  // NOTICE as itself.
  assert.match(noticed({ "mente-cli::reproducible t": 18.001 })[0], /, 45\.1%25 of its stop of 40 s$/, "a share just past 45% reads as 45%");
  assert.equal(times.pct(times.NOTICE), "45.0%");
  // A share that is a whole tenth reads as it, though its floating-point product lies a hair above.
  assert.equal(times.pct(1.04 / 40), "2.6%", "a whole tenth reads a tenth more");
  // Past the notices GitHub keeps for a step, one notice says how many there are, first.
  const crowd = (n) => noticed(Object.fromEntries(Array.from({ length: n }, (_, k) => [`mente-sema t${k}`, 30])));
  assert.equal(crowd(times.ANNOTATIONS).length, times.ANNOTATIONS, "as many notices as GitHub keeps draw one more");
  const past = crowd(times.ANNOTATIONS + 1);
  assert.equal(past.length, times.ANNOTATIONS + 2, "past the notices GitHub keeps, none says how many tests there are");
  assert.match(past[0], /^::notice title=Tests near their stop::11 tests took past 45\.0%25 of their stop on windows-2025, more than the 10 notices GitHub shows: the job's summary lists them all$/);
  assert.deepEqual(noticed({ "mente-cli::bin/mn mir_run::coverage::slow": 80 }), [], "a test of the longer group is held to the default stop");
  assert.equal(noticed({ "mente-cli::bin/mn mir_run::coverage::slow": 82 }).length, 1, "a test of the longer group past 45% of 180 s draws no notice");
  assert.deepEqual(times.shares(new Map([["b t", 2], ["a t", 30], ["c t", 2]]), longer).map((r) => r.id), ["a t", "b t", "c t"]);
  assert.equal(times.commandData("50%\r\n"), "50%25%0D%0A");
  // The summary lists LISTED tests at least, and every test past NOTICE.
  const many = (n, secs) => new Map(Array.from({ length: n }, (_, k) => [`mente-sema t${k}`, secs]));
  const rowsOf = (current) => times.report("ubuntu-24.04", times.shares(current, longer)).summary.split("\n").filter((l) => l.startsWith("| `")).length;
  assert.equal(rowsOf(many(40, 1)), times.LISTED);
  assert.equal(rowsOf(many(40, 30)), 40);

  // Pull request 183 against main before it, from the Rust jobs' logs: its merge-queue run
  // (44993192856) took 36.3 s for the diagnostics test on Windows and 37.0 s on AArch64, 91 and 92%
  // of the stop, where main at fe887e5 took 11.5 and 5.3 s. The report shows it on both runners and
  // nothing before it, and fails neither.
  const diagnostics = "mente-cli::reproducible test_diagnostics_are_reproducible";
  const fake = (xml) => {
    const out = [];
    const err = [];
    const summary = [];
    const io = {
      read: (f) => {
        if (f !== times.REPORT) return read(f);
        if (xml === undefined) throw new Error(`ENOENT: no such file, open '${f}'`);
        return xml;
      },
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      summary: (s) => summary.push(s),
    };
    return { io, out, err, summary };
  };
  const run = (runner, xml, args = []) => {
    const f = fake(xml);
    return { code: times.main(args, { GATE_IN_RUNNER: runner }, f.io), out: f.out.join("\n"), err: f.err.join("\n"), summary: f.summary.join("") };
  };
  for (const [runner, before, after] of [["windows-2025", 11.501, 36.254], ["ubuntu-24.04-arm", 5.343, 36.966]]) {
    const was = run(runner, junitOf({ [diagnostics]: before, "mente-sema t": 1 }));
    assert.equal(was.code, 0);
    assert.doesNotMatch(was.out, /::notice /, `main before 183 draws a notice on ${runner}`);
    const is = run(runner, junitOf({ [diagnostics]: after, "mente-sema t": 1 }));
    assert.equal(is.code, 0, `183's time fails the job on ${runner}: the times are a report`);
    assert.match(is.out, new RegExp(`::notice title=A test near its stop::${diagnostics} took 3\\d\\.\\d s on ${runner}, 9\\d\\.\\d%25 of its stop of 40 s`), `183 draws no notice on ${runner}`);
    assert.match(is.summary, new RegExp(`\\| \`${diagnostics}\` \\| 3\\d\\.\\d \\| 40 \\| \\*\\*9\\d\\.\\d%\\*\\* \\|`), `183's share is not in the summary on ${runner}`);
  }
  // main gives a test of the longer group its own stop, read from .config/nextest.toml: at 80 s it
  // draws no notice, and at 82 s one of 180 s.
  const longest = `mente-cli::bin/mn ${SLOW_TESTS.find(([p]) => p === "mente-cli")[1]}`;
  assert.doesNotMatch(run("ubuntu-24.04", junitOf({ [longest]: 80 })).out, /::notice /, "main holds a test of the longer group to the default stop");
  assert.match(run("ubuntu-24.04", junitOf({ [longest]: 82 })).out, /, 45\.6%25 of its stop of 180 s$/m, "main gives no notice to a test of the longer group past 45% of its stop");
  // Only a broken report fails: one missing, one whose count is not the count read, or an argument.
  const missing = run("ubuntu-24.04", undefined);
  assert.equal(missing.code, 1, "a missing report passes");
  assert.match(missing.err, /^::error title=No report of the tests' times::target\/nextest\/ci\/junit\.xml could not be read in full: ENOENT/);
  assert.equal(run("ubuntu-24.04", junitOf({ "mente-sema t": 1 }, 2)).code, 1, "a report whose count is not the count read passes");
  assert.equal(run("ubuntu-24.04", junitOf({ "mente-sema t": 1 }), ["extra"]).code, 2, "an argument passes");
});

/// An action that downloads an artifact, by its name: `actions/download-artifact`, a fork of it, or
/// another owner's action of the kind (`dawidd6/action-download-artifact`), in any case.
const DOWNLOADS = /^[\w.-]+\/[\w.-]*download-artifact[\w.-]*(\/[^@]*)?@/i;

/// Whether `where`, a download's `path`, has the form of a place under the runner's temporary
/// directory: `${{ runner.temp }}/` and one segment or more, none `.` or `..`, with no backslash,
/// space or other expression. Not the temporary directory itself. Its default, with no `path`, is the
/// workspace, and so is every relative path, `${{ github.workspace }}` and a shell variable, which an
/// action's input never expands. That the directory is its own is downloadProblems' to hold.
function downloadPathHolds(where) {
  const prefix = "${{ runner.temp }}/";
  if (typeof where !== "string" || !where.startsWith(prefix)) return false;
  const rest = where.slice(prefix.length).replace(/\/$/, "");
  if (/[\\\s]|\$\{\{/.test(rest)) return false;
  return rest.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/// A directory or file under the runner's temporary directory that a text names, by each spelling a
/// step or a script writes it in (`$RUNNER_TEMP/x`, `${RUNNER_TEMP}/x`, `"$RUNNER_TEMP"/x`,
/// `$(posix "$RUNNER_TEMP")/x`, `${{ runner.temp }}/x`): its first segment, and whether a path inside
/// it follows.
const TEMP_USE = /(?:RUNNER_TEMP[}"')]*|\$\{\{ runner\.temp \}\})\/([\w.-]+)(\/)?/g;
/// A file a job runs that can name a place under the temporary directory: a script or a module.
const RUNS_TEXT = /\.(sh|ps1|mjs|cjs|js|ts|mts|cts)$/;

/// Every step of `docs`, each { file, doc } as workflows() reads them, that downloads an artifact
/// anywhere but a directory of its own under the runner's temporary directory: into the checkout,
/// where the tree the tests judge is then not the commit's tree (the escape
/// plan-downloaded-into-the-checkout: the plan's summary.md, downloaded into every Mutants shard's
/// checkout, failed test_every_markdown_file_is_declared_once in each before any mutant ran), or
/// onto what the job keeps there itself (the review of 62f8265). The directory is the job's own when
/// no other step of the job names it but an upload, which reads, and a later step that reads a path
/// inside it, or the directory with a slash after it; a step before the download, a later one that names the directory itself, as a writer
/// does (`--output "$RUNNER_TEMP/mutants"`), another download or a cache, and a script the job runs
/// each make it another's. `scriptsOf(doc, job)` gives the texts of the files the job runs. Other
/// writers into the checkout, a step of the shell's among them, are the brief
/// clean-tree-around-every-test-run's.
export function downloadProblems(docs, { scriptsOf = (doc, job) => [...repoPaths(scriptTexts(doc, job))].filter((f) => RUNS_TEXT.test(f)).map((f) => read(f)) } = {}) {
  const out = [];
  for (const { file, doc } of docs) {
    for (const [id, job] of Object.entries(doc.jobs ?? {})) {
      const all = steps(job);
      all.forEach((s, at) => {
        if (!DOWNLOADS.test(String(s.uses ?? ""))) return;
        const where = s.with?.path;
        const name = `${file}#${id}: "${s.name ?? s.uses}"`;
        if (!downloadPathHolds(where)) {
          out.push(`${name} downloads an artifact to ${where === undefined ? "the workspace, its default" : JSON.stringify(where)}: put it in a directory of its own under \${{ runner.temp }}, outside the checkout`);
          return;
        }
        const own = where.slice("${{ runner.temp }}/".length).split("/")[0];
        const others = [];
        all.forEach((t, k) => {
          if (k === at || /upload-artifact@/i.test(String(t.uses ?? ""))) return;
          const texts = [t.run, ...Object.values(t.with ?? {}), ...Object.values(t.env ?? {})].filter((x) => x !== undefined).map(String);
          for (const text of texts) {
            for (const m of text.matchAll(TEMP_USE)) {
              if (m[1] !== own) continue;
              if (k < at) others.push(`step ${k + 1}, before the download, names it`);
              else if (m[2] !== "/") others.push(`step ${k + 1} names the directory itself, as a writer does (a step that reads it names a path inside it, or the directory with a slash after it)`);
            }
          }
        });
        if (scriptsOf(doc, job).some((text) => [...text.matchAll(TEMP_USE)].some((m) => m[1] === own))) others.push("a file the job runs names it");
        if (others.length > 0) out.push(`${name} downloads into ${own} under \${{ runner.temp }}, which is not its own: ${[...new Set(others)].join("; ")}. Give it a directory of its own`);
      });
    }
  }
  return out;
}

check("every artifact a workflow downloads lands outside the checkout, so the tree the tests judge is the commit's", () => {
  assert.deepEqual(downloadProblems(workflows()), []);
  const by = (uses, path) => [{ file: "x.yml", doc: { jobs: { j: { steps: [{ name: "get", uses, with: path === undefined ? { name: "n" } : { name: "n", path } }] } } } }];
  const at = (path) => by(`actions/download-artifact@${"a".repeat(40)}`, path);
  for (const ok of ["${{ runner.temp }}/mutants-plan", "${{ runner.temp }}/mutants-plan/", "${{ runner.temp }}/a/b.c"]) assert.deepEqual(downloadProblems(at(ok)), [], `${ok} is refused`);
  // Planted: the escape's own path, the default, and every other way into the workspace, out of the
  // temporary directory, or onto the files the jobs keep in it (the review of 996aea6).
  for (const bad of [
    undefined,
    "mutants-plan",
    "./mutants-plan",
    ".",
    "${{ github.workspace }}/x",
    "$RUNNER_TEMP/x",
    "${{ runner.temp }}",
    "${{ runner.temp }}/",
    "${{ runner.temp }}/.",
    "${{ runner.temp }}/../x",
    "${{ runner.temp }}/a/../../x",
    "${{ runner.temp }}/a//b",
    "${{ runner.temp }}/..\\x",
    "${{ runner.temp }}/a\\..\\..\\x",
    "${{ runner.temp }}/${{ github.workspace }}",
    "${{ runner.temp }}/${{ inputs.dir }}/x",
    "${{ runner.temp }}/${{inputs.dir}}",
    "${{ runner.temp }}x",
    "${{runner.temp}}/x",
    "~/x",
    "/tmp/x",
    "${{ runner.temp }}/a\n${{ github.workspace }}",
    "${{ runner.temp }}/a b",
  ]) {
    assert.equal(downloadProblems(at(bad)).length, 1, `${JSON.stringify(bad)} passes`);
  }
  assert.match(downloadProblems(at(undefined))[0], /to the workspace, its default: put it in a directory of its own/);
  // Every action that downloads an artifact, by its name in any case, at any version; and only those:
  // an upload's path is read, not written.
  for (const uses of ["actions/download-artifact@v8", "Actions/Download-Artifact@v8", "someone/download-artifact@v1", "dawidd6/action-download-artifact@v6", "a/download-artifact-fork/sub@v1"]) {
    assert.equal(downloadProblems(by(uses, "x")).length, 1, `${uses} into the checkout passes`);
    assert.deepEqual(downloadProblems(by(uses, "${{ runner.temp }}/x")), [], `${uses} under the temporary directory is refused`);
  }
  for (const uses of ["actions/upload-artifact@v7", "actions/checkout@v7", "./download-artifact", "actions/cache@v4"]) assert.deepEqual(downloadProblems(by(uses, "x")), [], `${uses} is taken for a download`);
  // A directory of its own (the review of 62f8265): the real shard, its plan downloaded onto what the
  // job keeps under the temporary directory itself, by a later step's writer or a script it runs.
  const shards = workflows().filter((w) => w.file === "mutants.yml");
  const movedTo = (segment) => shards.map(({ file, doc }) => ({ file, doc: { ...doc, jobs: { shard: { ...doc.jobs.shard, steps: steps(doc.jobs.shard).map((s) => (s.with?.name === "mutants-plan" ? { ...s, with: { ...s.with, path: `\${{ runner.temp }}/${segment}` } } : s)) } } } }));
  for (const segment of ["mutants", "test-sandbox-build", "tools.sha256", "cargo-mutants"]) {
    assert.match(downloadProblems(movedTo(segment)).join("\n"), new RegExp(`downloads into ${segment.replace(".", "\\.")} under .*, which is not its own`), `the plan downloaded onto ${segment} passes`);
  }
  assert.deepEqual(downloadProblems(movedTo("plan-elsewhere")), [], "the plan downloaded into a directory of its own is refused");
  // Each way another step names it, and each way that is a read, on a job of its own.
  const job = (...extra) => [{ file: "x.yml", doc: { jobs: { j: { steps: [...extra.filter((e) => e.before), { name: "get", uses: "actions/download-artifact@v8", with: { name: "n", path: "${{ runner.temp }}/got" } }, ...extra.filter((e) => !e.before)] } } } }];
  const none = { scriptsOf: () => [] };
  for (const [step, why] of [
    [{ before: true, run: 'echo x > "$RUNNER_TEMP/got"' }, "a step before it"],
    [{ before: true, run: 'cat "$RUNNER_TEMP/got/a"' }, "a step before it, inside"],
    [{ run: 'tool --output "$RUNNER_TEMP/got"' }, "a later writer of the directory"],
    [{ run: "tool --output ${RUNNER_TEMP}/got" }, "the braced spelling"],
    [{ run: 'tool --output "$RUNNER_TEMP"/got' }, "the quoted spelling"],
    [{ run: 'tool --output $(posix "$RUNNER_TEMP")/got' }, "a command's spelling"],
    [{ uses: "actions/download-artifact@v8", with: { name: "m", path: "${{ runner.temp }}/got" } }, "another download"],
    [{ uses: "actions/cache@v4", with: { path: "${{ runner.temp }}/got" } }, "a cache"],
    [{ run: "x", env: { OUT: "${{ runner.temp }}/got" } }, "an environment value"],
  ]) {
    // Two downloads into one directory are each another's: each is named.
    assert.ok(downloadProblems(job(step), none).length >= 1 && downloadProblems(job(step), none).every((p) => /which is not its own/.test(p)), `${why} passes`);
  }
  for (const [step, why] of [
    [{ run: 'cat "$RUNNER_TEMP/got/a"' }, "a later read inside it"],
    [{ run: 'check "$RUNNER_TEMP/got/"' }, "a later read of the directory with a slash after it"],
    [{ uses: "actions/upload-artifact@v7", with: { path: "${{ runner.temp }}/got" } }, "an upload of it"],
    [{ run: 'echo x > "$RUNNER_TEMP/got.sha256"' }, "a file whose name begins with the directory's"],
  ]) {
    assert.deepEqual(downloadProblems(job(step), none), [], `${why} is refused`);
  }
  assert.equal(downloadProblems(job(), { scriptsOf: () => ['out="$RUNNER_TEMP/got"'] }).length, 1, "a file the job runs that names it passes");
});

check("the Coverage job's merge drops each profile it cannot read by name, within a budget, and a planted one shows it real", () => {
  // A child killed in its own exit writes its profile half, and llvm-profdata merges no set that
  // holds one (main's push run at 77069f28). Under --failure-mode=all it skips each it cannot read
  // and names it in a warning; the reader takes those lines alone, each path once.
  const p = (n) => `/w/target/llvm-cov-target/${n}`;
  const err = [
    `warning: ${p("a.profraw")}: invalid instrumentation profile data (file header is corrupt)`,
    `warning: ${p("a.profraw")}: said again`,
    `warning: ${p(coverage.PLANT)}: truncated profile data`,
    `error: ${p("b.profraw")}: no profile can be merged`,
    `warning: ${p("c.profdata")}: a profile of another kind`,
    `  warning: ${p("d.profraw")}: indented`,
    "warning: 2 of 9 inputs were skipped",
    `warning: ${p("e.profraw")} named with no message`,
  ].join("\n");
  assert.deepEqual(coverage.droppedProfiles(err), [
    [p("a.profraw"), "invalid instrumentation profile data (file header is corrupt)"],
    [p(coverage.PLANT), "truncated profile data"],
  ]);
  assert.equal(coverage.droppedProfiles(`warning: ${p("f.profraw")}: x\r\nwarning: ${p("g.profraw")}: y`).length, 2, "a line ending in CR LF is not read");
  // The empty profiles, which llvm-profdata skips without a word, from the directory's sizes: each
  // .profraw of size 0 but the plant.
  const entries = [[p("z.profraw"), 0], [p("s.profraw"), 9], [p("y.profraw"), 0], [p("list"), 0], [p("x.profdata"), 0], [p(coverage.PLANT), 0], [p("one.profraw"), 1]];
  assert.deepEqual(coverage.emptyProfiles(entries), [p("y.profraw"), p("z.profraw")]);
  assert.deepEqual(coverage.emptyProfiles([]), []);
  // The plant's source: a profile the first merge kept, of at least two bytes, the first by path;
  // never one it dropped, so a corrupt source cannot show the merge dropping what it reads.
  assert.equal(coverage.plantSource(entries, []), p("s.profraw"));
  assert.equal(coverage.plantSource([[p("a.profraw"), 9], ...entries], [[p("a.profraw"), "corrupt"]]), p("s.profraw"), "a dropped profile was taken as the source");
  assert.equal(coverage.plantSource([[p("b.profraw"), 9], [p("a.profraw"), 9]], []), p("a.profraw"));
  assert.equal(coverage.plantSource([[p("a.profraw"), 1], [p(coverage.PLANT), 9], [p("x.profdata"), 9]], []), null);
  assert.equal(coverage.plantSource([[p("a.profraw"), 9]], [[`C:\\t\\a.profraw`, "corrupt"]]), null, "a profile dropped by another separator was taken");
  // The verdict: the plant dropped by the second merge and its source kept, a report that is not
  // empty, and no more than DROP_BUDGET profiles lost by the first, an empty one counted beside the
  // dropped and one both dropped and empty counted once.
  const source = p("s.profraw");
  const planted = [[p(coverage.PLANT), "truncated"]];
  const drops = (...names) => names.map((n) => [p(n), "corrupt"]);
  const ok = { dropped: [], empty: [], planted, source, lcovBytes: 10 };
  assert.deepEqual(coverage.dropProblems(ok), []);
  const budget = Array.from({ length: coverage.DROP_BUDGET }, (_, i) => `k${i}.profraw`);
  assert.deepEqual(coverage.dropProblems({ ...ok, dropped: drops(...budget) }), [], "the budget's own count fails");
  assert.deepEqual(coverage.dropProblems({ ...ok, dropped: drops(...budget.slice(1)), empty: [p("z.profraw")] }), [], "the budget's own count, an empty profile among it, fails");
  assert.deepEqual(coverage.dropProblems({ ...ok, dropped: drops(...budget), empty: [p("k0.profraw")] }), [], "a profile both dropped and empty is counted twice");
  for (const [what, v] of [
    ["the plant kept", { ...ok, planted: [] }],
    ["the source dropped", { ...ok, planted: [...planted, [source, "corrupt"]] }],
    ["an empty report", { ...ok, lcovBytes: 0 }],
    ["one past the budget", { ...ok, dropped: drops(...budget, "over.profraw") }],
    ["one past the budget, by an empty profile", { ...ok, dropped: drops(...budget), empty: [p("z.profraw")] }],
    ["one past the budget, by empty profiles alone", { ...ok, empty: coverage.emptyProfiles([...budget, "over.profraw"].map((n) => [p(n), 0])) }],
  ]) {
    assert.equal(coverage.dropProblems(v).length, 1, what);
  }
  assert.deepEqual(coverage.dropSummary({ dropped: drops("k.profraw"), empty: [p("z.profraw")], planted }), [
    "## Coverage profiles dropped",
    "",
    `1 dropped by llvm-profdata, 1 empty (budget ${coverage.DROP_BUDGET})`,
    "",
    "- `k.profraw`: corrupt",
    "- `z.profraw`: empty",
    "",
    `The plant \`${coverage.PLANT}\` was dropped: truncated`,
  ]);
  assert.equal(coverage.dropSummary({ dropped: [], empty: [], planted: [] }).at(-1), `The plant \`${coverage.PLANT}\` was not dropped.`);
  // The job: its tests write the profiles; the first merge, under --failure-mode=all with its
  // standard error kept and passed to the log, writes the report; the plant is cut from a profile
  // it kept; the second merge, the same way, must drop the plant; the drops are judged and the
  // report is not empty. Every report it runs merges under --failure-mode=all.
  const job = workflows().find((w) => w.file === "ci.yml").doc.jobs.coverage;
  const lines = steps(job).flatMap((s) => (typeof s.run === "string" ? logicalLines(s.run).map((l) => l.trim()) : []));
  const order = [
    (l) => l === "cargo llvm-cov --workspace --locked --no-report",
    (l) => l === 'cargo llvm-cov report --lcov --output-path lcov.info --failure-mode=all 2> "$RUNNER_TEMP/merge.err" || status=$?',
    (l) => l === 'cat "$RUNNER_TEMP/merge.err" >&2',
    (l) => l === 'if [ "$status" != 0 ]; then exit "$status"; fi',
    (l) => l === 'source="$(node .github/scripts/coverage-drops.mjs plant "$RUNNER_TEMP/merge.err" "$profiles")"',
    (l) => l === 'cargo llvm-cov report --summary-only --failure-mode=all > "$RUNNER_TEMP/summary.txt" 2> "$RUNNER_TEMP/planted.err" || status=$?',
    (l) => l === 'cat "$RUNNER_TEMP/planted.err" >&2',
    (l) => l === 'if [ "$status" != 0 ]; then exit "$status"; fi',
    (l) => l === 'node .github/scripts/coverage-drops.mjs judge "$RUNNER_TEMP/merge.err" "$RUNNER_TEMP/planted.err" "$profiles" "$source" lcov.info',
    (l) => l === "test -s lcov.info",
  ];
  const at = [];
  for (const is of order) at.push(lines.findIndex((l, i) => i > (at.at(-1) ?? -1) && is(l)));
  assert.ok(at.every((i) => i >= 0), `the Coverage job does not test, merge keeping its errors, plant from what it kept, merge again, judge the drops and check the report, in that order:\n${lines.join("\n")}`);
  const unmerged = (ls) => ls.filter((l) => /\bllvm-cov\s+report\b/.test(l) && !l.split(/\s+/).includes("--failure-mode=all"));
  assert.deepEqual(unmerged(lines), [], "a report of the Coverage job merges without --failure-mode=all");
  assert.equal(lines.filter((l) => /\bllvm-cov\s+report\b/.test(l)).length, 2, "the Coverage job runs other reports than its lcov and its summary");
  for (const planted of ["cargo llvm-cov report --summary-only", "cargo llvm-cov  report --lcov --failure-mode=any", "cargo llvm-cov report --lcov --failure-mode=all2"]) {
    assert.deepEqual(unmerged([...lines, planted]), [planted], planted);
  }
  // A reading aid, not a boundary (F3 of the final pass on 253): two spellings of a second reader
  // or cutter of profiles, which another spelling passes. Coverage is no required check and ci.yml
  // is code-owned, so its review holds the job to the steps above.
  assert.ok(!lines.some((l) => !l.startsWith("#") && /\bllvm-profdata\b|\bhead -c\b/.test(l)), "the Coverage job reads or cuts profiles beside cargo-llvm-cov and the CLI");
});
