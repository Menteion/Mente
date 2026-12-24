// The workflow policy: the tests' sandbox (README.md in this directory). Every job that runs code of
// a change runs it in the sandbox, or says why it does not.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { SANDBOX_PROGRAM, deletedRegexes, evidence, exactRegex, expected, missing, parseDiff, readList, touched } from "../lib/mutants-floor.mjs";
import { PINNED_FILES, PINNED_JOBS } from "./pins.mjs";
import { readingLines, regionProblems, sourcingLines, trapForm, trapLines } from "./handler-region.mjs";
import { CHECKERS, GATE_SHELL_JOBS, INSTALL_NEXTEST, TEST_FORMS, gateCommand, legOrderProblems, legScripts, runsInSandbox } from "./gate-shell.mjs";
import { isShellFile, read, tracked } from "./repo.mjs";
import { BOUND, CHECK, GATE_ONLY, LEFT_OUTSIDE, RAN, RECORD, RUNNERS, SANDBOX_SHELLS, SANDBOX_SOURCES, SETUP, TESTING_JOBS, VERIFY, outOfSight, runnersOf, runsCode, runsCodeUnread } from "./sandbox.mjs";
import { KEEP_STATUS, SECRET_JOBS, SHARD_ARG, SHARD_LOOP } from "./secrets.mjs";
import { STEP_SHELLS, allJobs, logicalLines, namedShells, refusedWherever, requiredJobs, stepKey, stepLines, stepScripts, steps, workflows } from "./workflows.mjs";

/// Every line that holds the word trap, a comment's too, in each file the policy reads as shell
/// (isShell), by the file: those that are a trap command, each in one of the forms trapForm reads.
const TRAP_LINES = {
  ".github/scripts/test-sandbox.sh": [
    "trap '' PIPE",
    "trap 'signal=143; echo >&9 2> /dev/null' TERM",
    "trap 'signal=130; echo >&9 2> /dev/null' INT",
    "trap 'signal=129; echo >&9 2> /dev/null' HUP",
  ],
  "benchmark/harness/sandbox-root.sh": ["trap '' TERM INT HUP ALRM USR1 USR2 PIPE", "trap - EXIT", "trap stop TERM INT HUP ALRM USR1 USR2", "trap give_back EXIT"],
  "benchmark/harness/step-root.sh": ["trap stop TERM INT HUP ALRM USR1 USR2", "trap '' PIPE", "trap '' TERM INT HUP ALRM USR1 USR2", "trap '' PIPE"],
};
/// And those that set nothing the rule has to read: the canary's own EXIT trap, whose text names its
/// values when it is set; the texts lock-sudo.sh swaps in the copies of step-root.sh it plants; and
/// comments, each of them, since no line is a comment to the rule (handler-region.mjs).
const TRAP_TEXT = {
  ".github/workflows/smt.yml": ["# interpreter, and a trap there confirms a soundness bug of Tier 1, while any other outcome"],
  ".github/scripts/test-sandbox.sh": [
    "trap \"kill $decoy $listener 2> /dev/null || true; /usr/bin/ipcrm -m $shm 2> /dev/null || true\" EXIT",
  ],
  "benchmark/harness/lock-sudo.sh": [
    "TRAP_STOP='trap stop TERM INT HUP ALRM USR1 USR2'",
    "TRAP_DEAF='trap : TERM INT HUP ALRM USR1 USR2'",
    "# P1, A1 of PR 261's final pass: copies whose root half does not act on its signals (trap :, so",
    "p1=\"$(swap \"$text\" \"$TRAP_STOP\" \"$TRAP_DEAF\" \"its stop trap\")\"",
  ],
  "benchmark/harness/sandbox-root.sh": [
    "# an error among them, ends the namespace and gives the working directory back: an EXIT trap, so",
    "# A trap that interrupts wait leaves ended unset, not empty.",
  ],
  "benchmark/harness/step-root.sh": [
    "# its root half's EXIT trap, so its working directory, under a grant, stayed its run uid's, which",
  ],
};
/// The lines that hold a lone dot where a command may start, and source nothing: pivot_root's two
/// paths, and sentences that are printed.
const SOURCES_NOTHING = {
  ".github/scripts/test-sandbox.sh": [
    "/usr/sbin/pivot_root . .old",
    "echo \"Through the one program and through the shell, a command sees the same sandbox: $(printf '%s\\n' \"$through_one\" | /usr/bin/grep -c .) lines of mounts, ids, capabilities, signals, descriptors, standard input, directory, processes, limits and environment.\"",
    "said=\"The sandbox has added an estimated $(seconds \"$added\") s to the $(seconds \"$total\") s since setup: $((share / 10)).$((share % 10))% of the time without it, and $((tenths / 10)).$((tenths % 10)) minutes, against a bound for the whole job of more than 10% and more than 2 minutes together.\"",
    "echo \"A process started and ended in the sandbox costs $((serial / 1000)).$(printf '%03d' $((serial % 1000))) ms more than as the runner's user when it is started alone, the median of 20, and $((parallel / 1000)).$(printf '%03d' $((parallel % 1000))) ms when $cores are started at once, the median of seven rounds.\"",
  ],
};
/// The lines that hold a word that can change how bash reads a text (READING in handler-region.mjs),
/// in each script that sets a handler and in what it sources: here those that are code, and in
/// READING_COMMENTS those that start with "#". A comment that holds such a word is listed, "set" and
/// "source" as plain words among them ("set" where no word follows it on the line), and so is one
/// with a sentence that ends in a bracket, ")." before a blank. The refusal names the line to add.
/// No list takes a comment that names, with "()" after it, a function the region calls or a word of
/// its grammar: it is refused with its line, and is written without the brackets.
const READING_LINES = {
  ".github/scripts/test-sandbox.sh": [
    "set -euo pipefail",
    ...SOURCES_NOTHING[".github/scripts/test-sandbox.sh"],
    "declare -A at",
    "declare -A outside in_sandbox",
    "node -e 'require(\"net\").createServer((s) => s.end()).listen(0, \"127.0.0.1\", function () { console.log(this.address().port); })' > \"$work/port\" &",
    "if [ \"${in_sandbox[$route]:-}\" != closed ]; then problem \"the sandbox let the probe reach $route: ${in_sandbox[$route]:-not reported}\"; fi",
    "if [ \"${in_sandbox[$route]:-}\" != closed ]; then problem \"the sandbox let the probe reach $route: ${in_sandbox[$route]:-not reported}\"; fi",
    "set -- /proc/[0-9]*",
  ],
  "benchmark/harness/sandbox-root.sh": [
    "set -euo pipefail",
    "source \"$MOUNTS\"",
    "shopt -s nullglob",
    "shopt -u nullglob",
    "set -euo pipefail",
    "source \"$MENTE_MOUNTS\"",
    "set +e",
  ],
  "benchmark/harness/step-root.sh": [
    "set -euo pipefail",
    "source \"$MOUNTS\"",
    "local -a f=()",
    "set -euo pipefail",
    "source \"$MENTE_MOUNTS\"",
    "shopt -s nullglob",
    "shopt -u nullglob",
    "set +e",
    "shopt -s nullglob",
    "shopt -u nullglob",
    "declare -A mine=()",
    "local -a uids=() ranges=() batch=() walked=()",
    "mapfile -t uids <<< \"$(printf '%s\\n' \"${!mine[@]}\" | sort -n)\"",
  ],
};
const READING_COMMENTS = {
  ".github/scripts/test-sandbox.sh": [
    "# (docs/design-review.md, untrusted-test-isolation). The tools that judge that code, cargo, nextest,",
    "# cargo-mutants all hand each executable to, as `test-sandbox run <executable> <arguments>`. It is the",
    "#     a test from telling a mutant, by the marker cargo-mutants writes into the source it mutates,",
    "#   - an environment of the variables cargo, nextest and the tests set (CARGO_*, NEXTEST*,",
    "# The processes alive in this namespace beside its first and the watcher, in `left`. A process",
    "# checked: the source is pinned by the policy, the toolchain by rust-toolchain.toml, which may",
    "# shell's own reading of /proc (the final review of PR 179). And both refuse a command they could",
  ],
  "benchmark/harness/mounts.sh": [
    "# /usr/local/sbin/mente-step). benchmark/harness/lock-sudo.sh installs a root-owned copy at",
    "# refuses to source a copy whose digest differs, so sudo's digest of a root half covers this file",
    "# too (Step 3b, K1). It is sourced, as root, by each root half before it reads a path it is handed,",
    "# digits and / . _ + - (the first review of PR 258, its finding M1). The lists of paths a root half",
    "# characters are listed one by one, never as a range, so that no locale widens the set.",
    "# (Step 3b, row 14; the Fable final pass of PR 258, its finding F1). Two steps, as root, before the",
  ],
  "benchmark/harness/sandbox-root.sh": [
    "# The benchmark sandbox's root half (benchmark/README.md, \"The harness\"). benchmark/harness/",
    "# untrusted-test-isolation). So it takes nothing from its caller that lets the caller act as",
    "# ends and gives back this run and no step beside it does (V3). A call under no step, whose",
    "# shellcheck source=benchmark/harness/mounts.sh",
    "# No process of the command outlives its run (the first review of PR 257). The caller's time",
    "# time limit (BUILD_TIMEOUT_MS in build.ts, 180 seconds). sudo relays no SIGALRM: on its own it",
    "# parser inside it, and this function then ended before the chown, with the run's own status",
    "# (docs/escapes/give-back-cut-by-a-trapped-signal.md). So they are ignored, by the programs it",
    "# shellcheck source=benchmark/harness/mounts.sh",
    "# While stop is set, this shell expands no command or process substitution, here or in a function it",
  ],
  "benchmark/harness/step-root.sh": [
    "# A secret step's root half (Step 3b, K1). benchmark/harness/lock-sudo.sh installs a root-owned copy",
    "# It takes nothing from its caller that would let the caller act as root, nor more than the caller",
    "# swap a directory for a link between this check and a bind, can be made there (W2). Every reachable",
    "# bit honoured (the first review of PR 258, its finding L5). The grants' spelling names neither rw",
    "# ledger of one root half alone (V2 of the verification of PR 261). The sandbox's root",
    "#     fails (A2). No job table of bash is read for it;",
    "# Until the stop below is set, a SIGTERM ends this root half by the kernel's own default. It has",
    "# shellcheck source=benchmark/harness/mounts.sh",
    "# Each grant: a path of the one set, a real directory of the caller's, strictly under the runs root,",
    "# its parent still once it is set, since one that ended before leaves the signal tied to another.",
    "# shellcheck source=benchmark/harness/mounts.sh",
    "# (condition 4 of V3). The entry names this ledger alone, made or not, so no end of this half",
    "# between the two leaves it naming another (V2 of the verification of PR 261). Every root half",
    "# namespace that has just ended, whose root half has yet to rename it: the lock is let go and",
    "# its script by relative paths (PR 258'\"'\"'s first run: from / none was found). The change is made",
    "# While stop is set, this shell expands no command or process substitution, here or in a function it",
    "# ledger (V2 of the verification of PR 261). Every process of the namespace has ended by now, so",
    "# kernel (the Fable final pass of PR 260, F2). A sandboxed run the namespace's end killed never ran",
    "# function to that form, as it holds the held-out removal step).",
  ],
};
const MOUNTS = "benchmark/harness/mounts.sh";
/// The lines that source a file, whole, by script, and the file each reads. What ties the two names
/// to mounts.sh is the harness test "each root half carries mounts.sh's SHA-256 and checks it before
/// it sources the file", which reads these two scripts alone; in any other the same line names a file
/// nothing holds, and is refused.
const SOURCE_FORMS = Object.fromEntries(
  ["benchmark/harness/sandbox-root.sh", "benchmark/harness/step-root.sh"].map((f) => [f, { 'source "$MOUNTS"': MOUNTS, 'source "$MENTE_MOUNTS"': MOUNTS }]),
);
/// The files `text`, held as the script `f` is, sources, and its lines that may source one the rule
/// does not read: each line with the word or a lone dot that is no form of the script's, no line that
/// sources nothing and no listed comment.
function sourcesOf(f, text) {
  const [forms, nothing] = [SOURCE_FORMS[f] ?? {}, [...(SOURCES_NOTHING[f] ?? []), ...(READING_COMMENTS[f] ?? [])]];
  const lines = sourcingLines(text);
  return { files: [...new Set(lines.filter((l) => Object.hasOwn(forms, l)).map((l) => forms[l]))], unread: lines.filter((l) => !Object.hasOwn(forms, l) && !nothing.includes(l)) };
}
/// Every line that may source a file the rule does not read, in the script `f` and in each file it
/// sources, with `text` giving a file's text.
const unreadSources = (f, text = unix) => [f, ...sourcesOf(f, text(f)).files].flatMap((s) => sourcesOf(s, text(s)).unread.map((l) => `${s}: ${l}`));
const readingOf = (f) => [...(READING_LINES[f] ?? []), ...(READING_COMMENTS[f] ?? [])];
const unix = (f) => read(f).replace(/\r\n/g, "\n");
/// What the rule finds in `text`, held as the script `f` is.
const problemsOf = (f, text = unix(f), library = Object.fromEntries(sourcesOf(f, unix(f)).files.map((s) => [s, unix(s)]))) =>
  regionProblems(text, { traps: TRAP_LINES[f], library, reading: { script: readingOf(f), ...Object.fromEntries(Object.keys(library).map((s) => [s, readingOf(s)])) } });
/// Whether a file holds shell: a shell file (isShellFile), or a YAML file, whose scripts are.
const isShell = (f) => isShellFile(f) || /\.ya?ml$/.test(f);
/// All the rule says of the script `f`, with `text` giving a file's text: the lines that may source a
/// file it does not read, and what it finds under a handler.
const judged = (f, text = unix) => ({ unread: unreadSources(f, text), refused: problemsOf(f, text(f)) });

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
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of sandbox.test.mjs ran: a skip or a filter left the rest out`);
});
/// Every job whose code of the change runs in the sandbox on Linux is pinned whole: the testing
/// jobs, and the jobs that run the release tests through cargo alone. A rule that read their
/// steps line by line and no further let through a runner unset after its source, a check inside
/// `if false`, and cargo's shorter spellings (`cargo t`).
const SANDBOXED_JOBS = ["ci.yml#rust", "mutants.yml#plan", "mutants.yml#shard", "mutants-full.yml#full", "ci.yml#execution-paths", "generated.yml#paths"];
/// The steps of each sandboxed job that run code of the change, at the least, as the policy reads
/// them: fewer means the reading lost one. The plan of a pull request's mutation run has one, its
/// baseline, where each other job had two at the least.
const CODE_STEPS = new Map([
  ["ci.yml#rust", 6],
  ["mutants.yml#plan", 1],
  ["mutants.yml#shard", 2],
  ["mutants-full.yml#full", 2],
  ["ci.yml#execution-paths", 2],
  ["generated.yml#paths", 3],
]);

/// The step that sets up the sandbox the code of a change runs in on Linux, and proves it on that
/// runner with the canary: exactly these two commands, and, in a testing job, which records its
/// tools, the check of the tools after the canary, whose probe makes and removes a file among them
/// as the runner's user.
const SANDBOX_SETUP = `${SETUP}\n${CHECK}\n`;
const VERIFY_TOOLS = `${VERIFY}\n`;
/// What is wrong with where a sandboxed job holds its bound: once, as BOUND, right after the `ran`
/// of its last step that runs code of the change, when every sandboxed command has been counted;
/// held earlier, the canary's fixed cost would outweigh the time so far.
export function boundPlacementProblems(key, jobSteps) {
  const bounds = [];
  let last = null;
  jobSteps.forEach((s, k) => {
    if (typeof s.run !== "string") return;
    const lines = logicalLines(s.run).map((l) => l.trim());
    lines.forEach((l, at) => {
      if (/test-sandbox\.sh bound\b/.test(l)) bounds.push({ k, at, l });
    });
    if (lines.some((l) => runsCode(l))) last = { k, lines };
  });
  if (last === null) return [`${key} runs no code of the change, so it holds no bound`];
  const ranAt = last.lines.findIndex((l) => l === RAN || l.startsWith(`${RAN} `));
  const held = bounds.length === 1 && bounds[0].k === last.k && bounds[0].l === BOUND && ranAt >= 0 && bounds[0].at === ranAt + 1;
  return held ? [] : [`${key} does not hold the sandbox's bound once, as \`${BOUND}\` right after the \`ran\` of its last step that runs code`];
}
/// A cap of the lints of cargo-mutants' own, on its line: the mutation runs take theirs from
/// limits.sh, for the baseline and every mutant alike, and a second cap would change the flags of
/// every mutant's build from the baseline's, which would then rebuild everything.
const MUTANTS_CAP = /\s--cap-lints\b/;
/// The argument, on each line that runs mutants, by which cargo-mutants has nextest forward cargo's
/// JSON messages, rustc's diagnostics among them, into each mutant's build log, where the floor reads
/// them (the review of 75e5eeb: rustc's rendering for people placed an error where it was not).
const MUTANTS_JSON = " --cargo-arg=--cargo-message-format=json ";
/// The ways past the order of a gate job's lines, over the legs of the jobs under it as they are.
function plantOrder() {
  const [limits, env] = SANDBOX_SOURCES;
  for (const [key, records] of [["ci.yml#rust", true], ["ci.yml#execution-paths", false], ["generated.yml#paths", false]]) {
    const [file, id] = key.split("#");
    const job = workflows().find((w) => w.file === file).doc.jobs[id];
    const code = (l) => runsCode(gateCommand(l, key).command);
    // What the order holds in place: every line of a job that records its tools, and in another the
    // order's own and the code's; the declared lines hold that a build or a report stands.
    const placed = (l) => records || code(l) || [SETUP, CHECK, RAN, BOUND, ...CHECKERS.values()].includes(l);
    for (const runner of runnersOf(job)) {
      const lines = legScripts(key, job, runner);
      const refused = (planted, what) => assert.ok(legOrderProblems(planted, records, key).length > 0, `${key} on ${runner}: the order lets through ${what}`);
      const from = lines.indexOf(records ? INSTALL_NEXTEST : SETUP);
      assert.ok(from > 0);
      // From the sandbox's setup on, in rust from nextest's install: no line can go, stand twice, change
      // places with the next, or, in rust, have another before or after it. A run with no record holds a
      // group of lines together, and between two groups afterCodeProblems refuses a line.
      const groups = (k) => records || ![RAN, CHECK, BOUND].includes(lines[k]) || lines[k + 1] === BOUND;
      for (let k = from; k < lines.length; k++) {
        if (!placed(lines[k])) continue;
        refused(lines.toSpliced(k, 1), `no ${lines[k]} at ${k}`);
        refused(lines.toSpliced(k, 0, lines[k]), `${lines[k]} twice at ${k}`);
        if (k + 1 < lines.length) refused(lines.toSpliced(k, 2, lines[k + 1], lines[k]), `${lines[k + 1]} before ${lines[k]} at ${k}`);
        if (k + 1 < lines.length && groups(k)) refused(lines.toSpliced(k + 1, 0, "node tools/x.mjs"), `a line after ${lines[k]} at ${k}`);
      }
      if (records) refused([...lines, "node tools/x.mjs"], "a last line without the check of the tools");
      // A line of the change's code before the sandbox, prefixed or not, and one of the order's.
      for (const l of ["cargo test --locked", `${limits}; cargo test --locked`, `${env}; cargo run --bin mn`, RAN, VERIFY, BOUND, CHECK]) refused(lines.toSpliced(1, 0, l), `${l} before the sandbox`);
      // A code line whose prefix goes, or, for nextest's, is the sandbox's alone; and one with an own ran.
      for (const [k, l] of lines.entries()) {
        const { prefix, command } = gateCommand(l, key);
        if (prefix === null || !runsCode(command)) continue;
        refused(lines.with(k, command), `${command} with no prefix`);
        refused(lines.with(k, `${prefix}; ${l}`), `${command} with two`);
        if (/nextest/.test(command)) refused(lines.with(k, `${env}; ${command}`), `${command} without the limits`);
      }
      for (const [l, spelled] of [[RAN, `${RAN} 0`], [BOUND, `${BOUND} 0`], [SETUP, SETUP.replace("/usr/bin/", "")], [CHECK, `${CHECK} || true`], ...(records ? [[VERIFY, VERIFY.replace("/usr/bin/", "")], [RECORD, `${RECORD} x`]] : [])]) {
        refused(lines.with(lines.lastIndexOf(l), spelled), spelled);
      }
      refused(lines.filter((l) => !code(l) && l !== RAN && l !== BOUND), "no code of the change at all");
      // The three legs' own: a checker of another list, or one given other words, and the job held as
      // the other kind.
      for (const [list, checker] of CHECKERS) {
        const k = lines.indexOf(checker);
        assert.equal(k >= 0, lines.includes(list), `${key} on ${runner}: ${checker}`);
        if (k < 0) continue;
        refused(lines.with(k, [...CHECKERS.values()].find((c) => c !== checker)), `another checker after ${list}`);
        refused(lines.with(k, `${checker} x`), `${checker} with another word`);
      }
      assert.ok(legOrderProblems(lines, !records, key).length > 0, `${key} passes as a job of the other kind`);
    }
  }
}

/// The ways past TEST_FORMS: a form in another job, or with one part of it changed, is a line no reader
/// takes for the change's code in the sandbox, and in its job's place the order refuses it.
function plantForms() {
  const [, env] = SANDBOX_SOURCES;
  const key = "generated.yml#paths";
  const job = workflows().find((w) => w.file === "generated.yml").doc.jobs.paths;
  assert.deepEqual([...TEST_FORMS.keys()], [key]);
  const forms = [...TEST_FORMS.get(key).keys()];
  const [programs, conformance] = forms;
  assert.equal(forms.length, 2);
  const variables = (form) => form.slice(0, form.indexOf(" timeout "));
  const refused = (form, line, what, k = key) => {
    assert.ok(!runsInSandbox(line, k), `${what}: the sandbox takes ${line} in ${k}`);
    assert.equal(gateCommand(line, k).command, line.startsWith(`${env}; `) ? line.slice(env.length + 2) : line, `${what}: part of ${line} is taken off`);
    for (const runner of runnersOf(job)) {
      const lines = legScripts(key, job, runner);
      const at = lines.indexOf(`${env}; ${form}`);
      assert.ok(at > 0, `${form} is no line on ${runner}`);
      if (k === key) assert.ok(legOrderProblems(lines.with(at, line), false, key).length > 0, `${what}: the order on ${runner} lets through ${line}`);
    }
  };
  for (const form of forms) {
    const line = `${env}; ${form}`;
    assert.ok(runsInSandbox(line, key), line);
    for (const other of ["ci.yml#rust", "ci.yml#execution-paths", "fuzz.yml#fuzz"]) refused(form, line, "another job", other);
    const file = /"\$RUNNER_TEMP\/([a-z]+\.txt)"$/.exec(form)[1];
    for (const [what, planted] of [
      ["no native code", form.replace("MENTE_GEN_SHOW=50", "MENTE_GEN_NATIVE=0 MENTE_GEN_SHOW=50")],
      ["no checked run", form.replace("MENTE_GEN_SHOW=50", "MENTE_GEN_SHOW=50 MENTE_GEN_CHECKED=0")],
      ["a misspelt name", form.replace("MENTE_GEN_SHOW=50", "MENTE_GEN_SHOWN=50")],
      ["a variable less", form.replace(" MENTE_GEN_SHOW=50", "")],
      ["another value", form === programs ? form.replace('"$GATE_IN_PROGRAMS"', "1") : form.replace("CALLS=64", "CALLS=1")],
      ["the other test's variables", form.replace(variables(form), variables(form === programs ? conformance : programs))],
      ["another test", form.replace(/_run_alike_on_the_three_paths/, "_x")],
      ["a second pipe", `${form} | cat`],
      ["another file", form.replace(file, "x.txt")],
      ["a file in the checkout", form.replace(`"$RUNNER_TEMP/${file}"`, file)],
      ["its failure passed over", `${form} || true`],
      ["a command after it", `${form}; true`],
      ["no standard error", form.replace(" 2>&1", "")],
      ["a longer time", form.replace("timeout 15m", "timeout 60m")],
    ]) {
      assert.notEqual(planted, form, what);
      refused(form, `${env}; ${planted}`, what);
    }
    // The variables before the prefix, which then takes none of them off, and the form with no prefix.
    refused(form, form.replace(variables(form), `${variables(form)} ${env};`), "the variables before the prefix");
    refused(form, form.replace(" timeout ", ` ${env}; timeout `), "the prefix after the variables");
    assert.ok(!runsInSandbox(form, key), `the sandbox takes ${form} with no prefix`);
  }
}

check("on Linux the testing jobs prove the tests' sandbox first, and every step that runs code of the change ran it there", () => {
  assert.deepEqual([...CODE_STEPS.keys()], SANDBOXED_JOBS, "CODE_STEPS holds other jobs than SANDBOXED_JOBS");
  // Each step's lines stand where the rules below read them. The planted cases: a step file, a shell
  // file of no list, a sandbox's file of another directory, each however it is started, and npm.
  const sandboxedSteps = allJobs().filter(({ file, id }) => SANDBOXED_JOBS.includes(`${file}#${id}`)).flatMap(({ file, id, job }) => steps(job).map((s) => ({ key: stepKey(file, id, s), s })));
  for (const { key, s } of sandboxedSteps) assert.deepEqual(outOfSight(s), [], key);
  assert.deepEqual([...new Set(sandboxedSteps.flatMap(({ s }) => namedShells(String(s.run ?? ""))))].sort(), SANDBOX_SHELLS, "SANDBOX_SHELLS lists exactly the shell files the steps of the sandboxed jobs name");
  for (const f of [...STEP_SHELLS, ".github/scripts/gate-shell.sh", "benchmark/harness/sandbox.sh"]) {
    for (const start of ["bash", "/usr/bin/bash -e", ".", "env A=1 sh"]) assert.ok(outOfSight({ run: `${SANDBOX_SETUP}${start} ${f}` }).some((p) => p.startsWith(`it names ${f}, `)), `${start} ${f}`);
  }
  for (const run of ["npm run test:policy", "npm test", "npx --no-install spec-guard", "true; npm ci"]) assert.ok(outOfSight({ run }).length > 0, run);
  for (const f of SANDBOX_SHELLS) assert.deepEqual(outOfSight({ run: `bash ${f}` }), [], f);
  for (const key of SANDBOXED_JOBS) {
    const [file, id] = key.split("#");
    const w = workflows().find((x) => x.file === file);
    assert.ok(w?.doc.jobs?.[id], `${file} has no job ${id}`);
    const job = w.doc.jobs[id];
    const all = steps(job);
    // Under GATE_SHELL each of these lines is a step, held to its order on each leg.
    if (GATE_SHELL_JOBS.has(key)) {
      for (const runner of runnersOf(job)) {
        const lines = legScripts(key, job, runner);
        assert.deepEqual(legOrderProblems(lines, TESTING_JOBS.includes(key), key), [], `${key} on ${runner}`);
        const running = lines.filter((l) => runsCode(gateCommand(l, key).command)).length;
        assert.ok(running >= CODE_STEPS.get(key), `${key} on ${runner}: the policy reads ${running} lines that run code of the change, fewer than CODE_STEPS holds`);
      }
      continue;
    }
    const bash = (s) => {
      const shell = s.shell ?? job.defaults?.run?.shell ?? w.doc.defaults?.run?.shell;
      return shell === "bash" || (shell === undefined && /^ubuntu-/.test(String(job["runs-on"])));
    };
    // One step sets the sandbox up and proves it. In a testing job it is the step right after the
    // tools are recorded, before the tests are built, and so before any runs.
    const naming = all.flatMap((s, k) => (/test-sandbox\.sh (setup|check)\b/.test(String(s.run ?? "")) ? [k] : []));
    assert.equal(naming.length, 1, `${key}: ${naming.length} steps set up or prove the sandbox, not one`);
    const sandbox = all[naming[0]];
    const where = stepKey(file, id, sandbox);
    assert.equal(sandbox.run, TESTING_JOBS.includes(key) ? SANDBOX_SETUP + VERIFY_TOOLS : SANDBOX_SETUP, `${where} does not set up and prove the sandbox as SANDBOX_SETUP in .github/scripts/policy/sandbox.test.mjs reads it`);
    assert.deepEqual(Object.keys(sandbox).filter((k) => k !== "if").sort(), ["name", "run"], `${where} carries more than its name, its script and the watch's condition`);
    assert.ok(bash(sandbox), `${where} does not run in bash`);
    if (TESTING_JOBS.includes(key)) {
      const record = all.findIndex((s) => String(s.run ?? "").trim() === "/usr/bin/bash .github/scripts/tools.sh record");
      assert.ok(record >= 0 && naming[0] === record + 1, `${key}: the sandbox is not set up and proven right after the tools are recorded`);
    }
    let running = 0;
    for (const [k, s] of all.entries()) {
      if (typeof s.run !== "string") continue;
      const lines = logicalLines(s.run).map((l) => l.trim());
      for (const l of lines) assert.ok(!runsCodeUnread(l), `${stepKey(file, id, s)} starts code of the change in a form the policy does not read, which cargo's runner may never see: ${l}`);
      const runs = lines.flatMap((l, at) => (runsCode(l) ? [at] : []));
      if (runs.length === 0) continue;
      running++;
      const step = stepKey(file, id, s);
      assert.ok(k > naming[0], `${step} runs code of the change before the sandbox is set up and proven`);
      const source = lines.findIndex((l) => SANDBOX_SOURCES.includes(l));
      assert.ok(source >= 0 && source < runs[0], `${step} runs code of the change before it sources the limits or test-sandbox-env.sh, and so outside the sandbox: ${lines[runs[0]]}`);
      assert.ok(bash(s), `${step} sources the sandbox's settings in a shell that is not bash`);
      const mutants = lines.some((l) => /^cargo mutants (?!.*--list)/.test(l));
      // Every run of mutants caps the lints at warnings, so that a lint the change denies cannot
      // make a mutant fail to build, and count as unviable, not missed: limits.sh exports the cap
      // under the mutation runs' profile, for the baseline and every mutant alike, so the step
      // sources limits.sh, the workflow sets that profile, and cargo-mutants adds no cap of its
      // own (docs/design-review.md, untrusted-test-isolation).
      if (mutants) {
        assert.ok(lines.includes(". .github/scripts/limits.sh"), `${step} runs mutants without sourcing limits.sh, which caps the lints`);
        assert.equal(w.doc.env?.NEXTEST_PROFILE, "mutants", `${file} runs mutants outside the mutation runs' profile, under which limits.sh caps the lints`);
        for (const l of lines.filter((x) => /^cargo mutants (?!.*--list)/.test(x))) {
          assert.doesNotMatch(l, MUTANTS_CAP, `${step} gives cargo-mutants a cap of the lints of its own, beside limits.sh's: ${l}`);
          // The floor's evidence reads rustc's JSON diagnostics in each mutant's build log, which
          // nextest forwards only when told to (.github/scripts/lib/mutants-floor.mjs).
          assert.equal(l.split(MUTANTS_JSON).length, 2, `${step} runs mutants without forwarding rustc's JSON diagnostics to their logs, once: ${l}`);
        }
      }
      const ran = lines.flatMap((l, at) => (l === RAN || l.startsWith(`${RAN} `) ? [at] : []));
      assert.ok(ran.length === 1 && ran[0] > runs.at(-1), `${step} runs code of the change and does not check, once and after it, that it ran in the sandbox`);
      assert.equal(lines[ran[0]], mutants ? `${RAN} "$caught"` : RAN, `${step} checks other than that ${mutants ? "each mutant caught" : "a command"} ran in the sandbox`);
    }
    assert.ok(running >= CODE_STEPS.get(key), `${key}: the policy reads ${running} steps that run code of the change, fewer than CODE_STEPS holds`);
    assert.deepEqual(boundPlacementProblems(key, all), []);
  }
  plantOrder();
  plantForms();
  // The planted cases: the bound missing, twice, spelled otherwise, before the `ran`, after the
  // check of the tools, or in a step before the last that runs code.
  const tests = ". .github/scripts/limits.sh\ncargo-nextest nextest run --locked --workspace --profile ci";
  const last = { run: `${tests}\n${RAN}\n${BOUND}\n${VERIFY_TOOLS}` };
  const earlier = { run: `${tests}\n${RAN}\n${VERIFY_TOOLS}` };
  assert.deepEqual(boundPlacementProblems("x.yml#y", [earlier, last]), []);
  for (const [what, list] of [
    ["no bound", [earlier, { run: `${tests}\n${RAN}\n${VERIFY_TOOLS}` }]],
    ["two bounds", [{ run: `${tests}\n${RAN}\n${BOUND}` }, last]],
    ["a bound with an argument", [earlier, { run: `${tests}\n${RAN}\n${BOUND} 0` }]],
    ["a bound before the ran", [earlier, { run: `${tests}\n${BOUND}\n${RAN}` }]],
    ["a bound after the check of the tools", [earlier, { run: `${tests}\n${RAN}\n${VERIFY_TOOLS}${BOUND}` }]],
    ["a bound in an earlier step", [{ run: `${tests}\n${RAN}\n${BOUND}` }, earlier]],
  ]) {
    assert.ok(boundPlacementProblems("x.yml#y", list).length > 0, `the bound's place lets through ${what}`);
  }
  for (const line of ['cargo mutants --in-place --cap-lints=true --timeout 600 || status=$?', "cargo mutants --in-place --cap-lints=false", "cargo mutants --cap-lints true"]) assert.match(line, MUTANTS_CAP, line);
  assert.doesNotMatch('cargo mutants --in-diff pr.diff --in-place --timeout 600 || status=$?', MUTANTS_CAP);
  for (const [line, runs] of [
    ["cargo-nextest nextest run --locked --workspace --profile ci", true],
    ["cargo-nextest nextest list --locked --workspace --run-ignored all --message-format json > x", true],
    ["cargo nextest run --workspace 2>&1 | tee baseline.log", true],
    ["cargo test --locked -p mente-cli --test gates", true],
    ["timeout 15m cargo test --release --locked -p mente-cli -- --ignored matches_the_reference_interpreter", true],
    ["cargo run --locked --bin mn -- spec", true],
    ['cargo mutants "${shard[@]}" --in-place || status=$?', true],
    ["bash .github/scripts/overflow-proof.sh", true],
    ["cargo test --locked --workspace --no-run", false],
    ["cargo test --locked --workspace --doc -- --list > x 2>&1", false],
    ["cargo mutants --in-diff pr.diff --list --json > diff-mutants.json", false],
    ["cargo fmt --all --check", false],
  ]) {
    assert.equal(runsCode(line), runs, line);
    assert.ok(!runsCodeUnread(line), `a line the policy reads counts as unread: ${line}`);
  }
  for (const [line, unread] of [
    ["(cd ../base && timeout 15m cargo test --release --locked -p mente-cli -- --ignored x)", true],
    ["MENTE_X=1 cargo test --locked", true],
    ["if cargo-nextest nextest run; then echo passed; fi", true],
    ["bash .github/scripts/overflow-proof.sh || true", true],
    ["./target/release/mn smt examples --out x", true],
    ["target/release/mn fuzz --seed 1", true],
    ["status=0; target/debug/mn spec || status=$?", true],
    ["mn=target/debug/mn", true],
    ["cargo t --release -p mente-cli", true],
    ["cargo --locked test --release -p mente-cli", true],
    ["cargo bench --locked", true],
    ["cargo r --locked --bin mn -- spec", true],
    ['cargo build --release --locked && "./target/release/mn" spec', true],
    ['"$PWD/target/release/mn" spec', true],
    ["cd target/release && ./mn spec", true],
    ["timeout 15m cargo test --config \"target.x86_64-unknown-linux-gnu.runner='env'\" --release --locked -p mente-cli", true],
    ["unset CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUNNER", true],
    ['echo x >> "$RUNNER_TEMP/test-sandbox-runs.log"', true],
    ['echo "added 0" >> "$RUNNER_TEMP/test-sandbox-cost"', true],
    ['if git show --no-textconv "origin/${GITHUB_BASE_REF}:.cargo/mutants.toml" > base-mutants.toml 2>/dev/null; then', false],
    ['cargo mutants --list --json "${config[@]}" > base-all-mutants.json', false],
    ['node .github/scripts/test-list.mjs nextest "$RUNNER_TEMP/tests.json"', false],
    ['cargo install cargo-mutants --locked --git https://github.com/sourcefrog/cargo-mutants --rev "$CARGO_MUTANTS_REV"', false],
    ['cargo install cargo-mutants --locked --git https://github.com/sourcefrog/cargo-mutants --rev "$CARGO_MUTANTS_REV"', false],
    ["cargo clippy --all-targets --workspace --locked -- -D warnings", false],
    ["# cargo test runs here", false],
    ["rustup toolchain install", false],
  ]) {
    assert.equal(runsCodeUnread(line), unread, line);
  }
  // limits.sh sources test-sandbox-env.sh on Linux, last, and that file takes cargo's runner from
  // the sandbox's script and stops when there is no sandbox.
  assert.match(
    read(".github/scripts/limits.sh").replace(/\r\n/g, "\n"),
    /\n  Linux\)\n(?:(?!\n    ;;\n)[\s\S])*\n    \. \.github\/scripts\/test-sandbox-env\.sh\n    ;;\n/,
    "limits.sh does not source test-sandbox-env.sh on Linux",
  );
  assert.match(
    read(".github/scripts/test-sandbox-env.sh").replace(/\r\n/g, "\n"),
    /\nif ! test_sandbox_env=\$\(\/usr\/bin\/bash \.github\/scripts\/test-sandbox\.sh env\); then\n  echo "\$test_sandbox_env"\n  exit 1\nfi\neval "\$test_sandbox_env"\n/,
    "test-sandbox-env.sh does not take cargo's runner from test-sandbox.sh env, or goes on without it",
  );
  // A trap on EXIT runs when the script ends, after every function has returned and its local
  // variables are gone. One that reads them then fails, under `set -u`, a canary that had passed,
  // as the first such trap did on every runner. So in the pinned scripts a trap on EXIT names what
  // it needs when it is set, in double quotes.
  const lateExitTrap = /^\s*trap '[^'\n]*\$[^'\n]*' EXIT\b/m;
  for (const f of [...PINNED_FILES.keys()].filter((f) => f.endsWith(".sh"))) {
    assert.doesNotMatch(read(f), lateExitTrap, `${f} sets a trap on EXIT that reads its variables only when the script ends, where a function's are gone`);
  }
  assert.match(`  trap 'kill "$decoy" "$listener" 2> /dev/null || true' EXIT`, lateExitTrap);
  assert.doesNotMatch('  trap "kill $decoy $listener 2> /dev/null || true" EXIT', lateExitTrap);
  assert.doesNotMatch("  trap 'signal=15' TERM", lateExitTrap);
  // A trap on a signal can make bash drop the exit of a child that ends as the signal comes, and its
  // job table then lists the child for ever (docs/escapes/child-exit-lost-to-a-trapped-signal.md);
  // so each script that sets one waits on the kernel's word. And one that comes as bash expands a
  // substitution leaves its parser inside it (docs/escapes/give-back-cut-by-a-trapped-signal.md); so
  // what runs under a handler is read by the grammar of handler-region.mjs, which refuses what it
  // does not hold, and that file says what review alone holds.
  const byFile = (find) => Object.fromEntries([...tracked()].filter(isShell).sort().map((f) => [f, find(unix(f)).sort()]).filter(([, l]) => l.length > 0));
  const listed = (...lists) => {
    const files = [...new Set(lists.flatMap((l) => Object.keys(l)))].sort();
    return Object.fromEntries(files.map((f) => [f, lists.flatMap((l) => l[f] ?? []).sort()]));
  };
  assert.deepEqual(byFile(trapLines), listed(TRAP_LINES, TRAP_TEXT), "a line of shell holds the word trap and is not listed");
  for (const [f, lines] of Object.entries(TRAP_LINES)) for (const l of lines) assert.notEqual(trapForm(l), null, `${f}: ${l} is a trap line of no form the rule reads`);
  const handlers = Object.keys(TRAP_LINES).filter((f) => TRAP_LINES[f].some((l) => trapForm(l).kind === "sets"));
  assert.ok(handlers.length > 0, "no script sets a handler, so the rule reads none");
  for (const lines of Object.values(READING_COMMENTS)) for (const l of lines) assert.ok(l.startsWith("#"), `${l} is listed as a comment and starts with no "#"`);
  for (const f of handlers) assert.deepEqual(judged(f), { unread: [], refused: [] }, `${f}, or a file it sources, sources a file the rule does not read, or it runs text the rule refuses while a signal has a handler`);
  assert.match(unix(".github/scripts/test-sandbox.sh"), /\n  wait -- "\$child" \|\| status=\$\?\n(?:  #.*\n)*  while \[ -e "\/proc\/\$child" \]; do\n/);
  for (const f of ["benchmark/harness/step-root.sh", "benchmark/harness/sandbox-root.sh"]) {
    assert.match(read(f), /\nrunning\(\) \{ mente_child_lives "\$ns"; \}\n/, `${f} reads whether its namespace's process lives otherwise than from the kernel`);
  }
  // The first hunt's plants, each in the real script. A plant in step-check.sh, which sets no
  // handler, has to show as an unlisted trap line.
  const [STEP, RUN] = ["benchmark/harness/step-root.sh", "benchmark/harness/sandbox-root.sh"];
  // `line` right after the root half's first line under its handler, `define` right above it.
  const plant = (f, line, define) => {
    const [set, under] = ["\ntrap stop TERM INT HUP ALRM USR1 USR2\n", '\nif [ "$stopped" = true ]; then stop; fi\n'];
    for (const place of [set, under]) assert.equal(unix(f).split(place).length, 2, `${f}: the plant's place does not stand once`);
    return unix(f).replace(set, () => `\n${define}${set.slice(1)}`).replace(under, () => `${under}${line}\n`);
  };
  for (const f of [STEP, RUN]) {
    assert.deepEqual(problemsOf(f, plant(f, "note", "note() {\n  :\n}\n")), [], `${f}: a plant of nothing is refused, so the plants below show nothing`);
    for (const [line, define] of [
      ["note", 'note () {\n  now="$(date)"\n}\n'],
      ["note", 'function note {\n  now="$(date)"\n}\n'],
      ["note", 'note()\n{\n  now="$(date)"\n}\n'],
      ["note", 'note() {\n  now="$(date)"\n}\n'],
      ["note", "note() {\n  :\n} > /dev/null\n"],
      ["note", "note() {\n  :\n}\nif false; then\n  note() {\n    :\n  }\nfi\n"],
      ["mente_path_ok x", ""],
      ["eval 'started=\"$(date)\"'", ""],
      ['. "$here/other.sh"', ""],
      ["cat <<EOF2\n# $(date)\nEOF2", ""],
      ['now="${p@P}"', ""],
      ["if [ -n x ]; then\n  trap '' TERM INT HUP ALRM USR1 USR2\nfi\nnow=\"$(date)\"", ""],
      ["trap stop TERM INT HUP ALRM USR1 USR2", ""],
      ["live=$(jobs -rp)", ""],
      ['jobs > "$RUNNER_TEMP/x"', ""],
      ["return 0", ""],
      ["true", "true() {\n  :\n}\n"],
      ["true", "kill () { :; }\n"],
      ["true", "alias true=mark\n"],
      ["true", "BASH_ALIASES[true]=mark\n"],
      ["true", "set -o posix\n"],
      ["true", "declare -i stopped\n"],
      ["true", "tr\\\nap stop TERM\nev\\\nal x\n"],
    ]) {
      assert.notDeepEqual(problemsOf(f, plant(f, line, define)), [], `${f} passes with ${line} under its handler and ${define} above it`);
    }
  }
  const mounts = unix("benchmark/harness/mounts.sh");
  for (const add of ["\ntrap x TERM\n", "\nstop() {\n  :\n}\n", "\nkill() {\n  :\n}\n", "\nshopt -s extdebug\n"]) {
    assert.notDeepEqual(problemsOf(STEP, unix(STEP), { "benchmark/harness/mounts.sh": mounts + add }), [], `step-root.sh passes with ${add} in the file it sources`);
  }
  // F2 of the final pass: a line that sources is a form of its script, whole, wherever the word stands
  // on it, whether READING_LINES holds it or not; the form of one script is none in another; and the
  // file a script sources may source nothing. The row of the carriage return holds this function
  // alone: `unix` takes the one that ends a line of a real script away, and the text rule refuses the
  // byte (textProblem, in actions-and-permissions.test.mjs).
  const SETUP = ".github/scripts/test-sandbox.sh";
  for (const [f, line] of [
    ...['if [ -e "$EXTRA" ]; then source "$EXTRA"; fi', '[ -e "$EXTRA" ] && source "$EXTRA"', 'builtin source "$EXTRA"', 'EXTRA=/x; . "$EXTRA"', 'source "$EXTRA"', 'source "$MOUNTS" x', '# $(source "$EXTRA")', ...["\u00a0", "\r", "\f", "\u2028"].map((c) => `source "$MOUNTS"${c}`)].map((l) => [STEP, l]),
    [SETUP, 'source "$MOUNTS"'],
    [SETUP, 'source "$MENTE_MOUNTS"'],
    [MOUNTS, 'source "$MOUNTS"'],
    [MOUNTS, '. "$EXTRA"'],
  ]) assert.deepEqual(sourcesOf(f, `${line}\n${unix(f)}`).unread, [line], `${f} may source a file by ${line}`);
  assert.deepEqual([STEP, RUN, SETUP, MOUNTS].map((f) => sourcesOf(f, unix(f)).files), [[MOUNTS], [MOUNTS], [], []]);
  // The question is put to the script and to the file it sources, by the judgment each real script
  // gets, whose other half finds what runs under the handler (the review of 289, F5).
  for (const s of [STEP, MOUNTS]) assert.deepEqual(judged(STEP, (f) => (f === s ? `. /x\n${unix(f)}` : unix(f))).unread, [`${s}: . /x`]);
  const cut = judged(STEP, (f) => (f === STEP ? plant(STEP, 'now="$(date)"', "") : unix(f)));
  assert.ok(cut.unread.length === 0 && cut.refused.length > 0, "the judgment of a script leaves out what runs under its handler");
  // F4: the refusal names the line that is new and the one that is gone.
  const [added, removed] = ["# The lock's source of truth is the configuration.", "local -a f=()"];
  const renamed = problemsOf(STEP, `${added}\n${unix(STEP).replace(removed, "local f=a")}`);
  assert.ok(renamed.some((p) => p.includes(`not listed: ${added}`) && p.includes(`listed and gone: ${removed}`)), `the refusal names no line: ${renamed}`);
  assert.ok(problemsOf(STEP, unix(STEP).replace(removed, "local f=a")).some((p) => p.endsWith(`: listed and gone: ${removed}`)), "a listed line may go and stay listed");
  assert.ok(problemsOf(STEP, `shopt -s nullglob\n${unix(STEP)}`).length > 0, "a listed line may stand once more than it is listed");
  // A comment that names a function with its brackets is refused with its line.
  for (const line of ["# A wait() that a signal ends returns 128 and its number.", "# What running() reads is the kernel's word."]) {
    const named = problemsOf(STEP, `${line}\n${unix(STEP)}`);
    assert.ok(named.length === 1 && named[0].includes(line), `the refusal does not name ${line}: ${named}`);
  }
  // F1: no line is a comment, whatever it is written with.
  for (let c = 0x20; c < 0x7f; c++) {
    const [set, read] = ["trap h TERM", "eval x"].map((w) => `#${String.fromCharCode(c)} ${w}`);
    assert.deepEqual([trapLines(`a\n${set}\nb`), readingLines(`a\n${read}\nb`)], [[set], [read]], `a line that starts with "#" is not read: ${set}`);
  }
  for (const line of ["\"trap\" 'x=1' TERM", "t=trap; $t 'x=1' TERM", "trap\\\n  'x=1' TERM", "tr\\\nap 'x=1' TERM", "# it's; trap x TERM"]) assert.equal(trapLines(`a\n${line}\nb`).length, 1, line);
  for (const [line, held] of [["#trap a TERM", ["#trap a TERM"]], ["traps x", []], ["# ends in tr\\\nap x", ["# ends in trap x"]]]) assert.deepEqual(trapLines(`a\n${line}\nb`), held, line);
  // In a script that sets no handler the job table is not at risk, and jobs is free.
  assert.deepEqual(trapLines('jobs>"$RUNNER_TEMP/x"'), []);
  assert.deepEqual(readingLines("the set a half takes\nset a b\nset -e\nset \"$x\"\nlocal x=1\nlocal -n x\n. ./a\necho a.b\ntyp\\\neset x"), ["set -e", 'set "$x"', "local -n x", ". ./a", "typeset x"]);
  // What the rule reads outside a region, by the verification of ac5ec06d. V1: a line that
  // starts with "#" is read for the listed words and for the functions' names. And no option of local
  // and export hides behind a redirection, a brace or an unquoted value, nor the dot behind
  // a bracket.
  for (const [text, line] of [
    ["x=a\\\n#b; trap h TERM", "#b; trap h TERM"],
    [": ${y:-`\n# `}; trap h TERM", "# `}; trap h TERM"],
    ["x=(a\n# b\n); trap h TERM", "); trap h TERM"],
  ]) assert.deepEqual(trapLines(text), [line], text);
  for (const line of ["local 2> /dev/null -i s", "local {-i,s}", "local $o s", "local$IFS-i${IFS}s", "export -n s", 'case a in a). "$D/lib.sh" ;; esac', '{.,"$D/lib.sh"}', '.$IFS"$D/lib.sh"', '{,.} "$D/lib.sh"', '.< /dev/null "$D/lib.sh"', "set 2> /dev/null -k"]) {
    assert.deepEqual(readingLines(line), [line], line);
  }
  assert.deepEqual(readingLines("# a file's name (b), a list, c. d\nlocal a=1 b\nexport A\n[[ a =~ ^b\\.c$ ]]\necho \"a ${b}.\""), []);
  for (const define of ["x=a\\\n#b; note () {\n  :\n}\n", ": ${y:-`\n# `}; note () { :; }\n", 'y="\n# ${ note() { :; }; }"\n']) {
    assert.notDeepEqual(problemsOf(STEP, plant(STEP, "note", `note() {\n  :\n}\n${define}`)), [], `step-root.sh passes with two functions of one name, the second by ${define}`);
  }
  // Each row of the table beside what it refuses, the values of the review's D1 among them. Every
  // line that changes how bash reads a text is listed here, so that the grammar alone refuses.
  const small = (line, body = ":") => {
    const text = `h() { :; }\nf() {\n  ${body}\n}\ntrap h TERM\n${line}\ntrap '' TERM INT\nz="$(a)"\n`;
    return regionProblems(text, { traps: ["trap h TERM", "trap '' TERM INT", "trap '' INT", "trap f EXIT"], reading: { script: readingLines(text) } });
  };
  for (const line of [
    "", "# $(d) it's", "a=b", 'a="$x"', "a=$?", "a=$!", "a=()", 'a="${b[1]:-}"', 'a="${b##*) }"', "true", ":", "set +e", "f", 'f "$x" y', "trap '' INT", "trap f EXIT",
    'wait -- "$a"', 'wait -n -p e -- "$a" "$b"', 'kill -0 -- "$a"', 'kill -TERM -- "$a" 2> /dev/null || true', 'exit -- "$a"', "exit 3", "echo", 'echo "a $b" >&2', 'pkill -KILL -P "$a"', 'sleep 1 \\\n  2 > /dev/null 2>&1 &',
    'read -r a < "$b"', 'read -r -a a <<< "$b"', "IFS= read -r -d '' a < \"$b\"", '{ read -r a < "$b"; } 2> /dev/null', '[ -n "$a" ] || true', '[ "$a" -le 3 ] && ! f', '[[ "$a" != Z* ]] || f', '[[ "$a" =~ ^[0-9]+$ ]]',
    'if [ -e "$a" ]; then f; fi', 'while [ -z "$a" ]; do\n  break\ndone', 'for a in "${b[@]}"; do\n  f\ndone',
  ]) assert.deepEqual(small(line), [], `the grammar refuses ${line}`);
  for (const line of [
    'a="$(d)"', "a=`d`", 'f "`d`"', "read -r a < <(d)", "f > >(d)", "f <<E\n$(d)\nE", 'a="${ d; }"', 'a="${b:-$(d)}"', 'a="${b[$i]}"', 'a="${!b}"', 'a="${b:$i}"', 'a="${b@P}"', "a=$((b))", "((b))", 'a="$[b]"',
    'wait "$a"', 'wait -n -p a -- ', 'wait -n -p "$a" -- "$b"', 'wait -- "${a[@]}"', "[ -n $a ]", '[ -n "${a[@]}" ]', '[ -n "$@" ]', "[ -n {x,-a} ]", '[ -v "$a" ]', '[ "$a" ]', '[ "$a" "$b" "$c" ]', '[ -n "$a" -a -n "$b" ]',
    '[[ "$a" -le 3 ]]', '[[ "$a" =~ $b ]]', '[[ "$a" != "$b" ]]', '[[ -v "$a" ]]', "local a=b", "read -r RANDOM", "read a", 'read -r "$a"', "for RANDOM in \"${b[@]}\"; do\n  f\ndone", 'for a in "$b"; do\n  f\ndone', "RANDOM=a", "a+=b",
    'kill "$a"', 'kill -s "$b" -- "$a"', "kill -l", 'echo "$a"', "echo -e a", "exit", 'exit "$a"', "exit a", "exit --", "exit -- 3 4", 'exit "$a" "$b"', "break", "if f; then break; fi", 'while [ -z "$a" ]; do\n  f\ndone\nbreak', "set -x", "set +e -x", "$a", '"f"', "\\f", "f; $a", 'f "$@"', 'f "a"b', "f a*", "f ~", "f a=b", "f | f", "(f)", "f & f",
    "if f; then", "if f\nthen\n  f\nfi", "fi", "}", "f &&", "f &&\nf", "trap f TERM", "trap f INT", "trap '' TERM", "eval f", "source f", ". f", "jobs", "printf a", "return 0", "a='b'", "f\tb", "f \\\\", "f # it's", "x=1 f", "case a in\nesac", "unset a", "test a", "time f",
  ]) assert.notDeepEqual(small(line), [], `the grammar passes ${line}`);
  for (const body of ["return 0", 'local a="$1"\n  local b=$?\n  a=()\n  return -- "$a"', "trap '' TERM INT\n  a=\"$(d)\""]) assert.deepEqual(small("f", body), [], `the grammar refuses the function ${body}`);
  for (const body of ['a="$(d)"', "local a=b a=c", "local a=()", "a=()\n  local a=b", "if true; then\n    local a=b\n  fi", "local $o", 'local "a=b"', "local -n a=b", "if true; then\n    trap '' TERM INT\n  fi\n  a=\"$(d)\"", "break", 'return "$a"']) {
    assert.notDeepEqual(small("f", body), [], `the grammar passes the function ${body}`);
  }
  // V2 and V3 in the shape of wrap, whose function sets the handler: the region has to end the script
  // in every bash, whatever value an exit is handed, and an EXIT trap may stand in any function.
  const wrapped = (exit, { elsewhere = ":", end = "exit 0" } = {}) => {
    const text = `other() {\n  ${elsewhere}\n}\nwrap() {\n  ${exit}\n  trap 'x=1' TERM\n  :\n  ${end}\n}\nother\nwrap\n`;
    return regionProblems(text, { traps: trapLines(text), reading: { script: readingLines(text) } });
  };
  const around = (line) => {
    const text = `while :; do\ntrap h TERM\n${line}\ntrap '' TERM\nbreak\ndone\nx="$(d)"\n`;
    return regionProblems(`h() { :; }\n${text}`, { traps: trapLines(text), reading: {} });
  };
  assert.deepEqual(around(":"), [], "the rule refuses a loop around the region");
  assert.notDeepEqual(around("break"), [], "the rule passes a break that leaves a loop around the region");
  const unread = `trap 'rm -f "$(cat x)"' EXIT`;
  for (const [exit, more] of [[":"], ["trap 'x=2' EXIT"], [":", { elsewhere: "trap 'x=2' EXIT" }], [":", { end: 'exit -- "$x"\n  exit 2' }]]) assert.deepEqual(wrapped(exit, more), [], `the rule refuses wrap with ${exit} and ${JSON.stringify(more)}`);
  for (const [exit, more] of [[unread], [`if true; then ${unread}; fi`], [`trap \\\n    'x="$(d)"' EXIT`], [":", { elsewhere: unread }], [":", { end: 'exit "$x"' }], [":", { end: 'exit "$x"\n  exit 2' }], [":", { end: 'exit -- "$x"' }], [":", { end: ":" }]]) {
    assert.notDeepEqual(wrapped(exit, more), [], `the rule passes wrap with ${exit} and ${JSON.stringify(more)}`);
  }
});

check("the sandbox's script, its one program and the floor name the one sandbox: its home, root, user and program", () => {
  // test-sandbox.sh sets the sandbox up and names cargo's runner; test-sandbox.rs is that runner and
  // the namespace's first process; the floor reads nextest's line that names it. A value that
  // differed between them would point cargo at no program, the program at a root or a user setup
  // did not make, or the floor at a runner that no longer runs.
  const sh = read(".github/scripts/test-sandbox.sh").replace(/\r\n/g, "\n");
  const rs = read(".github/scripts/test-sandbox.rs").replace(/\r\n/g, "\n");
  const shell = (name) => {
    const m = new RegExp(`^${name}=(\\S+)$`, "m").exec(sh);
    assert.ok(m, `test-sandbox.sh sets no ${name}`);
    return m[1].replace(/^\$home(?=\/)/, home);
  };
  const rust = (name) => {
    const m = new RegExp(`^const ${name}: [^=]+ = "?([^";]+)"?;$`, "m").exec(rs);
    assert.ok(m, `test-sandbox.rs has no constant ${name}`);
    return m[1];
  };
  const home = /^home=(\/\S+)$/m.exec(sh)?.[1];
  assert.ok(home, "test-sandbox.sh sets no home of the sandbox");
  assert.equal(rust("HOME"), home, "the program's home of the sandbox is not the script's");
  assert.equal(rust("ROOT"), shell("root"), "the program's root of the sandbox is not the script's");
  assert.equal(rust("UID"), shell("uid"), "the program runs the command as another user than the script's");
  assert.equal(rust("GID"), shell("gid"), "the program runs the command in another group than the script's");
  assert.equal(rust("PROGRAM"), shell("program"), "the program starts another program as the namespace's first process than the one setup installs");
  assert.equal(SANDBOX_PROGRAM, shell("program"), "the floor reads nextest's line for another runner than the sandbox's program");
  // cargo's runner, as `env` names it on both Linux targets, is that program's `run`; the wrapper
  // starts that program's `inner` through sudo and unshare.
  for (const triple of ["X86_64_UNKNOWN_LINUX_GNU", "AARCH64_UNKNOWN_LINUX_GNU"]) {
    assert.ok(sh.includes(`  printf "export CARGO_TARGET_${triple}_RUNNER='%s run'\\n" "$program"\n`), `test-sandbox.sh env does not name the program's run as cargo's runner for ${triple}`);
  }
  assert.ok(rs.includes('"--kill-child=SIGKILL", "--", PROGRAM, "inner",'), "the program's wrapper does not start the program's own inner in the namespace");
});

check("every required job on Linux runs the change's code in the sandbox, or says why it does not", () => {
  const lists = [
    ["SANDBOXED_JOBS", new Set(SANDBOXED_JOBS)],
    ["LEFT_OUTSIDE", new Set(LEFT_OUTSIDE.keys())],
    ["GATE_ONLY", new Set(GATE_ONLY.keys())],
  ];
  const required = new Set();
  for (const { file, id, job } of requiredJobs()) {
    const key = `${file}#${id}`;
    required.add(key);
    const runners = runnersOf(job);
    assert.ok(runners && runners.every((r) => RUNNERS.has(r)), `${key} runs on ${JSON.stringify(job["runs-on"])}, which is no literal of RUNNERS nor a matrix value that is one`);
    const linux = runners.some((r) => r.startsWith("ubuntu-"));
    const holding = lists.filter(([, set]) => set.has(key)).map(([name]) => name);
    if (!linux) {
      assert.deepEqual(holding.filter((n) => n !== "SANDBOXED_JOBS"), [], `${key} runs on no Linux runner, and is classified for one in ${holding.join(", ")}`);
      continue;
    }
    assert.equal(holding.length, 1, `${key}, a required job on a Linux runner, is in ${holding.length === 0 ? "none" : holding.join(" and ")} of SANDBOXED_JOBS, LEFT_OUTSIDE and GATE_ONLY in .github/scripts/policy/sandbox.test.mjs and sandbox.mjs, not exactly one: it says, with its reason, whether its code of the change runs in the sandbox, outside it, or not at all`);
    if (GATE_ONLY.has(key)) assert.ok(PINNED_JOBS.has(key), `${key}, a job of GATE_ONLY, is not pinned whole: its exact steps are what it may run`);
  }
  for (const [name, set] of lists) {
    for (const key of set) assert.ok(required.has(key) || (name === "SANDBOXED_JOBS" && key === "mutants-full.yml#full") || (name === "GATE_ONLY" && PINNED_JOBS.has(key)), `${name} names ${key}, which is no required job${name === "GATE_ONLY" ? " and no pinned one" : ""}`);
  }
  // Nothing of the change lies under target/, where the tests are built: root mounts the tests'
  // own directory there, and refuses to through a link the change tracks (test-sandbox.sh); this
  // refuses the tracked file before any job runs.
  const underTarget = [...tracked()].filter((f) => f === "target" || f.startsWith("target/"));
  assert.deepEqual(underTarget, [], "files under target/ are tracked: the sandbox mounts the tests' own directory there, and a tracked link could aim it elsewhere");
  // The runners a job names, as the classification reads them: the third review's P7c, a label
  // spelled by an expression, is no runner at all.
  assert.deepEqual(runnersOf({ "runs-on": "ubuntu-24.04" }), ["ubuntu-24.04"]);
  assert.deepEqual(runnersOf({ "runs-on": "${{ matrix.os }}", strategy: { matrix: { include: [{ os: "ubuntu-24.04" }, { os: "windows-2025" }] } } }), ["ubuntu-24.04", "windows-2025"]);
  for (const on of ["${{ format('{0}-24.04', 'ubuntu') }}", ["ubuntu-24.04"], { group: "x" }]) assert.equal(runnersOf({ "runs-on": on }), null, JSON.stringify(on));
  assert.equal(runnersOf({ "runs-on": "${{ matrix.os }}", strategy: { matrix: "${{ fromJSON('[]') }}" } }), null);
});

/// A plan (planOf in secrets.mjs) chooses the runs and stops before any call or build, so it
/// measures nothing: the harness plans each secret run under its secret step's line on every
/// change. A line is a plan exactly when it is a node line of a secret job, as that job holds it,
/// followed by ` --plan`: nodeLine ends with the arguments, so that is nodeLine of planOf of the
/// line, and the secrets check holds every node line of a secret job equal to its derived line.
/// A shard of the bench step's loop (SHARD_LOOP) is planned once, as the line with no shard.
/// Every other line that names bench.ts measures, the harness's run against the stub broker
/// included, and so does any line a word `--plan` merely stands in.
const withoutKept = (l) => (l.endsWith(KEEP_STATUS) ? l.slice(0, -KEEP_STATUS.length) : l);
const PLANS = new Set(
  allJobs()
    .filter(({ file, id }) => SECRET_JOBS.has(`${file}#${id}`))
    .flatMap(({ job }) => steps(job).flatMap((s) => (typeof s.run === "string" ? logicalLines(s.run) : [])))
    .map((l) => withoutKept(l.trim()))
    .map((l) => (l.endsWith(SHARD_LOOP.suffix) && l.slice(0, -SHARD_LOOP.suffix.length).endsWith(SHARD_ARG) ? l.slice(0, -SHARD_LOOP.suffix.length - SHARD_ARG.length) : l))
    .map((l) => `${l} --plan`),
);
const measures = (s, plans = PLANS, textOf = read) => stepLines(s, textOf).some((l) => /benchmark\/harness\/bench\.ts/.test(l) && !plans.has(withoutKept(l)));
/// The one condition the sandbox check and a measured run may carry: the watch's, which skips both
/// together, and never one that runs a step after an earlier one failed.
const WATCHED = "steps.watch.outputs.run != 'false'";

check("every measured benchmark run proves its sandbox first", () => {
  let measured = 0;
  for (const { file, id, job } of allJobs()) {
    const all = steps(job);
    const run = all.findIndex((s) => measures(s));
    if (run < 0) continue;
    measured++;
    // The check is looked for in a step's own lines alone: one moved to a file is not found, and fails.
    const check = all.findIndex((s) => /benchmark\/harness\/sandbox-check\.ts/.test(String(s.run ?? "")));
    assert.ok(check >= 0 && check < run, `${file}, job ${id}: the benchmark runs agent code before sandbox-check.ts proves the sandbox`);
    assert.ok(!("continue-on-error" in all[check]), `${file}, job ${id}: the sandbox check carries continue-on-error:, so a run could measure without it`);
    for (const [what, s] of [
      ["the sandbox check", all[check]],
      ["a measured run", all[run]],
    ]) {
      assert.ok(!("if" in s) || s.if === WATCHED, `${file}, job ${id}: ${what} carries if: ${s.if}, so a run could measure without the sandbox proven`);
    }
  }
  assert.ok(measured > 0, "no workflow runs benchmark/harness/bench.ts");
  // A plan is a secret line and ` --plan`, kept or not; a line that only holds the word measures.
  const line = "node benchmark/harness/bench.ts --runs 1";
  const plans = new Set([`${line} --plan`]);
  for (const plan of [`${line} --plan`, `${line} --plan${KEEP_STATUS}`]) assert.ok(!measures({ run: plan }, plans), `a plan read as a measured run: ${plan}`);
  for (const run of [line, `${line}; echo --plan`, `${line} --tasks --plan`, `${line} # --plan`, `${line} --plan || { exit 1; }`, "node benchmark/harness/bench.ts --plan", `${line} --plan-x`]) {
    assert.ok(measures({ run }, plans), `a run read as a plan: ${run}`);
  }
  refusedWherever((s, textOf) => (measures(s, plans, textOf) ? ["it measures"] : []), line, /^it measures$/);
  // The harness's plan of the benchmark is one, by the secret job's own line.
  const harness = allJobs().find(({ file, id }) => file === "harness.yml" && id === "fixtures");
  assert.ok(
    steps(harness.job).some((s) => typeof s.run === "string" && logicalLines(s.run).some((l) => /benchmark\/harness\/bench\.ts/.test(l)) && !measures(s)),
    "the harness's plan of the benchmark is read as a measured run",
  );
});

/// The sandbox every job that confines agent code names, and nothing else may change.
const SANDBOX = "benchmark/harness/sandbox.sh";

check("every job that confines agent code names the one sandbox", () => {
  const confines = (s, textOf) => (stepScripts(s.run, textOf).some(({ text }) => /--sandbox "\$SANDBOX"/.test(text)) ? ["it confines"] : []);
  const writes = (s, textOf) => (stepScripts(s.run, textOf).some(({ text }) => /\bSANDBOX=/.test(text)) ? ["it writes SANDBOX"] : []);
  refusedWherever(confines, 'node benchmark/harness/bench.ts --sandbox "$SANDBOX"', /^it confines$/);
  refusedWherever(writes, 'echo "SANDBOX=" >> "$GITHUB_ENV"', /^it writes SANDBOX$/);
  let confining = 0;
  for (const { file, doc, id, job } of allJobs()) {
    if (!steps(job).some((s) => confines(s).length > 0)) continue;
    confining++;
    const where = `${file}, job ${id}`;
    assert.equal(job.env?.SANDBOX, SANDBOX, `${where}: SANDBOX is not ${SANDBOX}: an empty one runs agent code unconfined`);
    assert.ok(!(doc.env && "SANDBOX" in doc.env), `${file} sets SANDBOX for every job`);
    for (const s of steps(job)) {
      assert.ok(!(s.env && "SANDBOX" in s.env), `${stepKey(file, id, s)} sets its own SANDBOX`);
      assert.deepEqual(writes(s), [], `${stepKey(file, id, s)} writes SANDBOX for the steps after it`);
    }
  }
  assert.ok(confining >= 3, "the benchmark, the preliminary runs and the harness confine agent code");
});
