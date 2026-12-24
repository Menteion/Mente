// The workflow policy: the required checks (README.md in this directory). Every check main requires
// is one job that runs everywhere and cannot pass without checking.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { FACTS, HOOKS, isShellFile, read, tracked } from "./repo.mjs";
import {
  AFTER_CHANGE_CODE,
  GATE_ACTIONS,
  GATE_ACTION_KEYS,
  GATE_ENV_LINE,
  GATE_JOB_KEYS,
  GATE_RUN_KEYS,
  GATE_SHELL,
  GATE_SHELL_JOBS,
  GATE_SHELL_SCRIPT,
  GATE_SHELL_WINDOWS,
  GATE_STAGE_SCRIPT,
  GATE_STEP_ENV,
  GATE_WORKFLOW_KEYS,
  NO_CHANGE_CODE,
  READ_AS_TEXT,
  afterCodeProblems,
  allowedProblems,
  conditionHolds,
  gateCommand,
  gateShellProblems,
  gateShellScriptProblems,
  jobEnvFiles,
  runsInSandbox,
  stepRoles,
  stepShell,
  unpinnable,
} from "./gate-shell.mjs";
import { ALLOWED_FILE, ENV_NAMES, GATE_ENV_NAMES } from "../lib/tool-env.mjs";
import { GATE_FILES, owns } from "./pins.mjs";
import { CHECK, RAN, SANDBOX_SOURCES, SETUP, runnersOf } from "./sandbox.mjs";
import { SHARD_LOOP } from "./secrets.mjs";
import { REPORT_FORMS, REQUIRED_EVENTS, REQUIRED_FILE, SHELLS_APART, STEP_SHELLS, WATCH_FORMS, WORKFLOWS, allJobs, hasWatch, isPlain, isReport, logicalLines, namedShells, needsOf, normalize, outsideComments, refusedWherever, repoPaths, requiredChecks, requiredJobs, scriptTexts, stepKey, stepScripts, stepWork, steps, triggers, workflows } from "./workflows.mjs";

/// Every check of this module counts itself when it runs, and the module fails when fewer ran than
/// FLOOR, the number of checks below: a skip or a filter of the test runner cannot leave the
/// policy passing with less of it checked. test_the_documentation_job_runs_the_workflow_policy keeps
/// each module's FLOOR equal to the checks it declares.
const FLOOR = 11;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of required-checks.test.mjs ran: a skip or a filter left the rest out`);
});
/// The one job-level condition a required job may carry: it holds on both events a required check
/// reports on, so the job is never skipped there.
const REQUIRED_JOB_IF = "github.event_name == 'pull_request' || github.event_name == 'merge_group'";
/// The conditions steps of required jobs without a watch may carry, each by what the step does
/// (stepWork). In a job under GATE_SHELL each is one conditionHolds reads, and the step's line is
/// declared for the runners it holds on.
const STEP_CONDITIONS = new Map([
  // One platform formats and lints for all three.
  ["ci.yml#rust#cargo fmt --all --check", "matrix.os == 'ubuntu-24.04'"],
  ["ci.yml#rust#cargo clippy --all-targets --workspace --locked -- -D warnings", "matrix.os == 'ubuntu-24.04'"],
  // Windows' runner has cdb; Linux's needs the image's package lists and gdb.
  ["ci.yml#debuggers#sudo apt-get update -q", "runner.os == 'Linux'"],
  ["ci.yml#debuggers#sudo apt-get install -y -q gdb", "runner.os == 'Linux'"],
  // A shard keeps its outcomes and logs whether it passed or not.
  ["mutants.yml#shard#actions/upload-artifact", "always()"],
]);
/// The steps of required jobs that may fail without failing the job, each by what it does (stepWork),
/// with its reason.
const CONTINUE_ON_ERROR = new Map([
  // "Install perf and let it count": x86-64's runner exposes no counters, so its probe fails there;
  // AArch64's job requires the counters through perf/run.mjs --require-instructions instead.
  ["perf.yml#kernels#sha256:2e00ea6e22b2c816153ab1da81e7449fc91a45fd8f91f6807a6c0c30bf5a560d", "the counters are required by run.mjs where they exist"],
  // "A run the runner times out mid-run, through the root half", the Fable final pass of PR 260, F2:
  // the runner's own timeout is the plant, and the step after it fails the job unless the plant timed
  // out and left nothing.
  ["harness.yml#fixtures#sha256:bc6298c72e9edc02d9b59b67e70e0c82298b9d5f24c25ee96cd37e7b1aa90b6c", "the step after it requires that it timed out, and checks what it left"],
]);

check("the required checks are listed once each", () => {
  const names = requiredChecks();
  assert.ok(names.length > 0);
  const twice = names.filter((n, k) => names.indexOf(n) !== k);
  assert.deepEqual(twice, [], `${REQUIRED_FILE} lists these twice`);
});

/// The jobs that run on pull requests, or on pushes to a branch other than main, and are no required
/// check, each with why it gates nothing. A check that runs on a pull request or a branch and is not
/// required looks like a gate and is not one: "Build the site" ran on pull requests through a
/// `paths:` filter for weeks, which kept it from being required, so a change that broke the site
/// could merge. Read job by job, so that a job beside a required one of its workflow is held too,
/// and with a reason each (the review of 7ba7a5c).
const ADVISORY_JOBS = new Map([
  ["ci.yml#coverage", "a report of line coverage, in the run summary and as lcov, of the tests the required Rust jobs run as the gate"],
  ["spike-cranelift.yml#check", "a spike in a workspace of its own (spikes/cranelift-debug-info), whose findings are data for the register; ci.yml's Debuggers checks are the gate"],
  ["spike-error-return.yml#check", "a spike in a workspace of its own (spikes/error-return-registers), whose findings are data for the register"],
  ["spike-tier1.yml#measure", "the Tier-1 latency spike's measurement, data for the register; ci.yml's Tier-1 latency is the gate, and the Rust jobs run the spike's tests"],
]);

/// Whether triggers `on` run a workflow on a pull request, or on a push to a branch other than
/// main: a push with no filter, with paths alone, or with branches other than main exactly. A push
/// of tags alone runs on no branch.
export function runsBeyondMain(on) {
  if ("pull_request" in on || "pull_request_target" in on) return true;
  if (!("push" in on)) return false;
  const push = on.push;
  if (!isPlain(push)) return true;
  const branches = "branches" in push || "branches-ignore" in push;
  if (!branches) return !("tags" in push || "tags-ignore" in push);
  return !(Array.isArray(push.branches) && push.branches.length === 1 && push.branches[0] === "main" && !("branches-ignore" in push));
}

/// Why the jobs `jobs` ({ file, id, on }) are not each a required check, one of `required`
/// ("file#id"), or one `advisory` names with a reason, when they run beyond main; and why
/// `advisory` names what it should not.
export function advisoryProblems(jobs, required, advisory) {
  const found = [];
  const keys = new Set();
  for (const { file, id, on } of jobs) {
    const key = `${file}#${id}`;
    keys.add(key);
    const beyond = runsBeyondMain(on);
    const listed = advisory.has(key);
    const reason = advisory.get(key);
    if (beyond && !required.has(key) && !listed) found.push(`${key} runs on pull requests or on a branch other than main, and is no required check: make it one, or name it in ADVISORY_JOBS with why it gates nothing`);
    if (listed && (typeof reason !== "string" || reason.trim() === "")) found.push(`${key} is in ADVISORY_JOBS with no reason`);
    if (listed && required.has(key)) found.push(`${key} is in ADVISORY_JOBS, and is a required check`);
    if (listed && !beyond) found.push(`${key} is in ADVISORY_JOBS, and runs on no pull request and no branch other than main`);
  }
  for (const key of advisory.keys()) if (!keys.has(key)) found.push(`ADVISORY_JOBS names ${key}, which is no job`);
  return found;
}

check("every job that runs on pull requests or on a branch other than main is a gate, or says why it gates nothing", () => {
  const jobs = allJobs().map(({ file, doc, id }) => ({ file, id, on: triggers(doc) }));
  const required = new Set(requiredJobs().map(({ file, id }) => `${file}#${id}`));
  assert.deepEqual(advisoryProblems(jobs, required, ADVISORY_JOBS), []);
  assert.ok(required.has("pages.yml#build"), "the site's build is no required check");
  const refused = (list, req = required, advisory = ADVISORY_JOBS) => advisoryProblems(list, req, advisory);
  const pages = jobs.find((j) => j.file === "pages.yml" && j.id === "build");
  // Planted: the site's build as it was, required by nothing; a job beside it in its required
  // workflow; a pull_request_target workflow; and each push that reaches a branch other than main.
  assert.ok(refused(jobs, new Set([...required].filter((k) => k !== "pages.yml#build"))).some((p) => p.startsWith("pages.yml#build runs on")), "the site's build, required by nothing, passes");
  assert.ok(refused([...jobs, { ...pages, id: "extra" }]).some((p) => p.startsWith("pages.yml#extra runs on")), "a job beside a required one passes");
  assert.ok(refused([{ file: "x.yml", id: "j", on: { pull_request_target: null } }]).some((p) => p.startsWith("x.yml#j runs on")), "a job on pull_request_target passes");
  for (const push of [null, { paths: ["src/**"] }, { branches: ["main", "dev"] }, { branches: ["*"] }, { "branches-ignore": ["main"] }, { branches: ["main"], "branches-ignore": ["x"] }, { tags: ["m*"], branches: ["dev"] }]) {
    assert.ok(refused([{ file: "x.yml", id: "j", on: { push } }]).some((p) => p.startsWith("x.yml#j runs on")), `a job on push ${JSON.stringify(push)} passes`);
  }
  // What is no gate's business: main's pushes, tags alone, a schedule, a run by hand.
  for (const on of [{ push: { branches: ["main"] } }, { push: { tags: ["m*"] } }, { schedule: [{ cron: "0 0 * * *" }] }, { workflow_dispatch: null }]) {
    assert.deepEqual(refused([{ file: "x.yml", id: "j", on }], required, new Map()), [], JSON.stringify(on));
  }
  // A reason that is empty or blank; a listed job that is required, that runs on no pull request,
  // or that is no job.
  for (const reason of ["", "   ", undefined]) {
    assert.ok(refused(jobs, required, new Map([...ADVISORY_JOBS, ["spike-tier1.yml#measure", reason]])).includes("spike-tier1.yml#measure is in ADVISORY_JOBS with no reason"), `the reason ${JSON.stringify(reason)} passes`);
  }
  assert.ok(refused(jobs, new Set([...required, "spike-tier1.yml#measure"])).includes("spike-tier1.yml#measure is in ADVISORY_JOBS, and is a required check"), "a listed required check passes");
  const byHand = jobs.map((j) => (j.file === "spike-tier1.yml" ? { ...j, on: { workflow_dispatch: null } } : j));
  assert.ok(refused(byHand).includes("spike-tier1.yml#measure is in ADVISORY_JOBS, and runs on no pull request and no branch other than main"), "a listed job that runs on no pull request passes");
  assert.ok(refused(jobs, required, new Map([...ADVISORY_JOBS, ["gone.yml#j", "x"]])).includes("ADVISORY_JOBS names gone.yml#j, which is no job"), "a listed name of no job passes");
});

check("a workflow that holds a required job runs only on pull requests, the queue and main", () => {
  for (const file of new Set(requiredJobs().map((j) => j.file))) {
    const on = triggers(workflows().find((w) => w.file === file).doc);
    for (const event of Object.keys(on)) assert.ok(REQUIRED_EVENTS.has(event), `${file} runs on ${event}, beside a required job`);
    if ("push" in on) assert.deepEqual(on.push, { branches: ["main"] }, `${file} runs on pushes other than to main`);
    assert.doesNotMatch(read(`${WORKFLOWS}/${file}`), /\binputs\.|github\.event\.inputs/, `${file} reads inputs`);
  }
});

/// The commands each required job exists to run (.github/gate-commands.txt), by workflow and job, each
/// as { runner, line }, `runner` null for a line of every leg. In a job under GATE_SHELL the lines are its
/// whole sequence, so a line may stand twice, and may name the one runner it runs on; in any other job
/// neither.
export function gateCommands(text = read(".github/gate-commands.txt")) {
  const out = new Map();
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^([\w.-]+\.yml#[\w-]+)(?:@([\w.-]+))?: (.+)$/.exec(line);
    assert.ok(m, `.github/gate-commands.txt:${n + 1}: not <workflow>#<job>: <command>`);
    const [, key, runner = null, command] = m;
    if (!out.has(key)) out.set(key, []);
    if (!GATE_SHELL_JOBS.has(key)) {
      assert.equal(runner, null, `.github/gate-commands.txt:${n + 1}: names a runner, in a job that is not under GATE_SHELL`);
      assert.ok(!out.get(key).some((e) => e.line === command), `.github/gate-commands.txt:${n + 1}: twice`);
    }
    out.get(key).push({ runner, line: command });
  }
  return out;
}

/// The gate commands that run inside a compound command of their step, each with its reason: none
/// since the plan of "Mutants in the diff" checks the floor of the whole diff, which shard 0 alone
/// did inside an `if`.
const NESTED_GATES = new Map([]);

/// Why a step's script could pass though a gate command in it failed, or run it other than as
/// declared: no line of the script is the command exactly (so nothing is added to it, no argument,
/// no `|| true`, no `&&`, and it is neither commented out nor negated); the line is nested in a
/// compound command (rustfmt-like indentation: a top-level command starts its line); the command
/// itself is a list whose failure the shell forgives; it holds a pipe in a shell without pipefail,
/// which GitHub's bash has only when a step names it (`shell: bash`, here or in the defaults); or
/// the step turns errexit or pipefail off. The one suffix allowed is `|| status=$?`, with
/// `exit "$status"` on a later line of the script; and the one background form, a shard of the
/// bench step's loop (SHARD_LOOP of secrets.mjs), whose lines around it are exactly the loop's and
/// whose wait keeps the status, with `exit "$status"` on a later line.
export function gateLineProblems(script, command, pipefail, nested = false) {
  const found = [];
  const text = String(script);
  if (/\bset\s+(\+[a-z]*e[a-z]*\b|\+o\s+(errexit|pipefail)\b)/.test(text)) found.push("the script turns off errexit or pipefail");
  if (/\bset\s+-[a-z]*o\s+pipefail\b/.test(text)) pipefail = true;
  if (/\|\||&&|;|&\s*$/.test(command)) found.push(`${command} is itself a list whose failure the shell forgives`);
  const lines = logicalLines(text);
  const trimmed = lines.map((l) => l.trim());
  const inLoop = (k) =>
    JSON.stringify(trimmed.slice(k - SHARD_LOOP.before.length, k)) === JSON.stringify(SHARD_LOOP.before) &&
    JSON.stringify(trimmed.slice(k + 1, k + 1 + SHARD_LOOP.after.length)) === JSON.stringify(SHARD_LOOP.after);
  const sharded = new Set(lines.flatMap((l, k) => (l.trim() === `${command}${SHARD_LOOP.suffix}` && k >= SHARD_LOOP.before.length && inLoop(k) ? [k] : [])));
  const holding = lines.flatMap((l, k) => (l.trim() === command || l.trim() === `${command} || status=$?` || sharded.has(k) ? [[l, k]] : []));
  if (holding.length === 0) found.push(`no line of the script is exactly ${command}`);
  // Before the command, nothing that could end the script, or change how it ends, while the step
  // still passed: an exit with no failing literal, return, exec, a trap, a kill, eval, builtin or
  // command (which run any word), a source of anything but the shared limits, an alias or shopt,
  // or a function named as the command's first word (the fourth review of PR 137: `exit 0` before
  // a gate command passed).
  const first = holding.length > 0 ? holding[0][1] : lines.length;
  const word = command.split(/\s+/)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = String.raw`(?:^|[;&|({]\s*|\b(?:then|do|else|elif|if|while|until)\s+|!\s+)`;
  for (const line of lines.slice(0, first).map((l) => l.trim())) {
    if (line === "" || line.startsWith("#")) continue;
    if (new RegExp(`${start}exit(?!\\s+[1-9][0-9]*\\s*(?:[;&|)}]|$))\\b`).test(line)) found.push(`it may exit before ${command}: ${line}`);
    if (new RegExp(`${start}(return|exec|trap|kill|eval|builtin|command|source|alias|shopt|enable)\\b`).test(line)) found.push(`it runs a word that could end or bend the script before ${command}: ${line}`);
    if (new RegExp(`${start}\\.\\s`).test(line) && !SANDBOX_SOURCES.includes(line)) found.push(`it sources a script before ${command}: ${line}`);
    if (new RegExp(`(?:^|[;&|({]\\s*)(?:function\\s+${word}\\b|${word}\\s*\\(\\s*\\))`).test(line)) found.push(`it defines a function named ${command.split(/\s+/)[0]} before it`);
  }
  for (const [line, k] of holding) {
    if (line.trim() !== command && !lines.slice(k + 1).some((l) => /\bexit "\$status"/.test(l))) found.push(`keeps the status of ${command} and never exits with it`);
    if (!nested && !sharded.has(k) && /^\s/.test(line)) found.push(`${command} is nested in a compound command`);
    if (!pipefail && /(^|[^|])\|([^|]|$)/.test(command)) found.push(`${command} is piped in a shell without pipefail`);
  }
  return found;
}

/// Why the step `s`, whose shell is `shell` (stepShell), could pass though its declared `line` failed:
/// what gateLineProblems says of its script. In the gate shell, whose script is the line alone, a prefix
/// (gateCommand, for the job `key`) is taken off both first, and the rest is judged as a command; in any
/// other shell a line with a prefix is a list.
export function gateStepProblems(s, line, shell, nested = false, key = null) {
  // GATE_SHELL runs the script under -euo pipefail.
  if (shell !== "gate") return gateLineProblems(s.run, line, shell !== "default", nested);
  return gateLineProblems(gateCommand(String(s.run).replace(/\n$/, ""), key).command, gateCommand(line, key).command, true, nested);
}

check("every required job runs the commands it exists for, in steps that cannot be skipped", () => {
  const declared = gateCommands();
  for (const [text, message] of [
    ["mutants.yml#plan@ubuntu-24.04: x\n", /names a runner, in a job that is not under GATE_SHELL/],
    ["mutants.yml#plan: x\nmutants.yml#plan: x\n", /:2: twice/],
    ["ci.yml#rust@: x\n", /not <workflow>#<job>: <command>/],
  ]) assert.throws(() => gateCommands(text), message, text);
  const required = requiredJobs();
  const requiredNames = new Set(requiredChecks());
  for (const key of declared.keys()) {
    assert.ok(required.some(({ file, id }) => `${file}#${id}` === key), `.github/gate-commands.txt names ${key}, which is no required job`);
  }
  for (const { file, doc, id, job, names } of required) {
    const key = `${file}#${id}`;
    // An aggregate, a job of a required check's name that needs others, runs no command of its
    // own: aggregateProblems holds its one step. The jobs it needs run theirs.
    if (needsOf(job).length > 0 && names.some((n) => requiredNames.has(n))) {
      assert.ok(!declared.has(key), `${key}, an aggregate, is named in .github/gate-commands.txt`);
      continue;
    }
    const commands = declared.get(key) ?? [];
    assert.ok(commands.length > 0, `${key} is a required job with no command in .github/gate-commands.txt`);
    const releases = scriptTexts(doc, job).some((t) => /\bcargo\s+(build|test|run)\b[^\n]*--release/.test(t));
    if (releases) assert.ok(commands.some((c) => c.runner === null && gateCommand(c.line, key).command === "bash .github/scripts/overflow-proof.sh"), `${key} builds in release without proving its overflow checks`);
    const roles = new Map(GATE_SHELL_JOBS.has(key) ? stepRoles(key, job).map((r) => [r.s, r]) : []);
    for (const { runner, line: command } of commands) {
      const runs = steps(job).filter((s) => typeof s.run === "string" && logicalLines(s.run).some((l) => l.trim() === command || l.trim() === `${command} || status=$?` || l.trim() === `${command}${SHARD_LOOP.suffix}`));
      assert.ok(runs.length > 0, `${key}: no step runs exactly ${command}`);
      for (const s of runs) {
        const where = `${stepKey(file, id, s)}, which runs ${command}`;
        assert.ok(!("continue-on-error" in s), `${where}, may fail quietly`);
        // bash, named or the default of a Linux runner, or GATE_SHELL on a job under it, which runs
        // the script under -euo pipefail: pwsh ends with the last native command's code, so a line
        // after the gate command could decide the step (the fourth review).
        const shell = stepShell(key, doc, job, s);
        assert.notEqual(shell, "other", `${where}, runs in another shell than bash`);
        assert.deepEqual(gateStepProblems(s, command, shell, NESTED_GATES.has(`${key}: ${command}`), key), [], `${where}: its failure could pass the step`);
        const condition = normalize(s.if ?? "");
        // In a job under GATE_SHELL the step's role says when it runs, and a line declared for one
        // runner stands in a step whose condition the policy holds, and holds there.
        const { role, on } = roles.get(s) ?? {};
        const placed = role === "os-line" ? runner !== null && STEP_CONDITIONS.has(stepWork(file, id, s)) && on.includes(runner) : role !== null && runner === null;
        const allowed = roles.has(s) ? placed : hasWatch(job) ? WATCH_FORMS.includes(condition) : !("if" in s);
        assert.ok(allowed, `${where}, runs only if ${s.if}`);
      }
    }
  }
  // What the line rule refuses, and what it lets through.
  const verdict = (script, command = "gate --x", pipefail = true) => gateLineProblems(script, command, pipefail).length > 0;
  for (const script of [
    "gate --x || true\n",
    "gate --x || :\n",
    "gate --x && echo done\nnext\n",
    "gate --x; echo done\n",
    "gate --x &\n",
    "! gate --x\n",
    "# gate --x\nnext\n",
    "echo # gate --x\n",
    "gate --x --more\n",
    "gate --x -- --skip test_\n",
    "gate --x > /dev/null\n",
    "if false; then\n  gate --x\nfi\n",
    "set +e\ngate --x\n",
    "set +o errexit\ngate --x\n",
    "gate --x \\\n  --more || true\n",
    "status=0\ngate --x || status=$?\necho done\n",
    // The fourth review's plants, and the other words that end or bend a script before the command.
    "exit 0\ngate --x\n",
    "exit\ngate --x\n",
    'exit "$ok"\ngate --x\n',
    "if true; then exit 0; fi\ngate --x\n",
    "true && exit\ngate --x\n",
    "trap 'exit 0' EXIT\ngate --x\n",
    "exec true\ngate --x\n",
    "return 0\ngate --x\n",
    "kill -9 $$\ngate --x\n",
    'eval "exit 0"\ngate --x\n',
    "builtin exit 0\ngate --x\n",
    "command exit 0\ngate --x\n",
    "source ./x.sh\ngate --x\n",
    ". ./x.sh\ngate --x\n",
    "alias gate=true\ngate --x\n",
    "gate() { true; }\ngate --x\n",
    "function gate { :; }\ngate --x\n",
    // The final pass on 253: a line bash ends that the policy joined hid what follows it. A comment
    // that ends in a backslash, and a line that ends in an escaped one, end there for both.
    "# a note \\\nexit 0\ngate --x\n",
    "echo a \\\\\nexit 0\ngate --x\n",
  ]) {
    assert.ok(verdict(script), `the line rule lets through: ${script}`);
  }
  // Behind a prefix, in the gate shell, the rest is judged as any command is; a second prefix, or one in
  // another shell, makes a list.
  for (const source of SANDBOX_SOURCES) {
    const of = (command, shell = "gate") => gateStepProblems({ run: `${source}; ${command}` }, `${source}; ${command}`, shell).length > 0;
    assert.ok(!of("gate --x"), `the line rule refuses gate --x behind ${source}`);
    assert.ok(!of("gate --x | tee y"), "the gate shell has pipefail");
    for (const command of ["gate --x || true", "gate --x && true", "gate --x; true", "gate --x &", `${source}; gate --x`]) assert.ok(of(command), `the line rule lets through, behind ${source}: ${command}`);
    assert.ok(of("gate --x", "bash"), "the line rule lets a prefix through in another shell");
    assert.ok(gateStepProblems({ run: `${source}; gate --x --more` }, `${source}; gate --x`, "gate").length > 0, "the line rule lets a word added behind a prefix through");
  }
  assert.ok(gateStepProblems({ run: ". ./x.sh; gate --x" }, ". ./x.sh; gate --x", "gate").length > 0, "the line rule lets another source through");
  assert.deepEqual(["matrix.os == 'windows-2025'", "${{ runner.os == 'Windows' }}", "runner.os == 'Linux'"].map((c) => conditionHolds(c, "windows-2025")), [true, true, false]);
  for (const c of ["always()", "matrix.os != 'ubuntu-24.04'", "runner.os == 'macOS'", "matrix.os == 'windows-2025' || true", ...WATCH_FORMS, ...REPORT_FORMS]) assert.equal(conditionHolds(c, "windows-2025"), null, c);
  // The one background form: the shard loop, exactly, ending in `exit "$status"`. Any other loop
  // around it, a loop with no wait or a wait that forgives, or no exit with the status, is refused.
  const loop = (before, line, after, end = 'exit "$status"') => [...before, line, ...after, end].join("\n") + "\n";
  assert.ok(!verdict(loop(SHARD_LOOP.before, `  gate --x${SHARD_LOOP.suffix}`, SHARD_LOOP.after)), "the line rule refuses the shard loop");
  for (const script of [
    loop(SHARD_LOOP.before, "  gate --x &", SHARD_LOOP.after, "true"),
    loop(SHARD_LOOP.before.slice(1), "  gate --x &", SHARD_LOOP.after),
    loop(["pids=()", "for shard in 0; do"], "  gate --x &", SHARD_LOOP.after),
    loop(SHARD_LOOP.before, "  gate --x &", SHARD_LOOP.after.map((l) => (l.startsWith("wait") ? 'wait "$pid" || true' : l))),
    loop(SHARD_LOOP.before, "  gate --x &", SHARD_LOOP.after.filter((l) => !l.startsWith("wait"))),
    loop(SHARD_LOOP.before, "  gate --x & disown", SHARD_LOOP.after),
    loop([], "gate --x &", SHARD_LOOP.after),
  ]) {
    assert.ok(verdict(script), `the line rule lets through: ${script}`);
  }
  // And a script of a form the two readings disagree on, before a gate command, is refused outright:
  // a fold glued to its word, which bash joins with no break, behind a `#` that may begin a comment,
  // or after an escaped blank; a here-document whose delimiter line ends in a backslash, which
  // bash ends otherwise than it looks and then runs the next line; a line ending inside a quote; and
  // a fold at the script's end.
  for (const script of [
    "echo a\\\nexit 0\ngate --x\n",
    "echo a # b \\\nexit 0\ngate --x\n",
    "echo a\\\\\\\nexit 0\ngate --x\n",
    "echo a\\ \\\nexit 0\ngate --x\n",
    "cat <<EOF\nEOF \\\nexit 0\ngate --x\n",
    'echo "a \\\nexit 0"\ngate --x\n',
    "echo 'a\nexit 0'\ngate --x\n",
    "echo a\ngate --x \\",
  ]) {
    assert.throws(() => verdict(script), /no form the policy reads as bash does/, script);
  }
  // The reader itself: a fold after a plain blank joins by one space, the next line's indentation
  // dropped, quotes closed before it read as they stand; a line ending in an escaped backslash and a
  // whole-line comment, an apostrophe in it included, end their line; a fold after a fold joins too.
  assert.deepEqual(logicalLines("a \\\n  b \\\n\tc\nd"), ["a b c", "d"]);
  assert.deepEqual(logicalLines("a\t\\\nb"), ["a b"]);
  assert.deepEqual(logicalLines('a "b c" \'d\' \\\ne'), ['a "b c" \'d\' e']);
  assert.deepEqual(logicalLines("a \\\\\nb"), ["a \\\\", "b"]);
  assert.deepEqual(logicalLines("  # a \\\nb"), ["  # a \\", "b"]);
  assert.deepEqual(logicalLines("# it's \\\nb"), ["# it's \\", "b"]);
  assert.deepEqual(logicalLines('echo "a\\"b" x # it\'s\nc'), ['echo "a\\"b" x # it\'s', "c"]);
  assert.deepEqual(logicalLines("a \\\n"), ["a "]);
  assert.deepEqual(logicalLines("a \\\r\nb"), ["a \\\r", "b"]);
  assert.deepEqual(logicalLines(""), [""]);
  for (const script of [
    "a\\\nb",
    "a \\\\\\\nb",
    'a "#" \\\nb',
    "a \\\n# b \\\nc",
    "a \\",
    "a\\ \\\nb",
    "a \\\\\\ \\\nb",
    'a "b \\\nc"',
    "a 'b \\\nc'",
    "a 'b\nc'",
    'a "b\nc"',
    "cat <<EOF\nx\nEOF",
    "cat <<-'EOF'\nx\nEOF",
    "a <<< b",
  ]) {
    assert.throws(() => logicalLines(script), /no form the policy reads as bash does/, script);
  }
  for (const script of ["if [ -z \"$x\" ]; then echo none; exit 1; fi\ngate --x\n", ". .github/scripts/limits.sh\ngate --x\n", "count() { :; }\ngate --x\n", "echo exit\ngate --x\n"]) {
    assert.ok(!verdict(script), `the line rule refuses: ${script}`);
  }
  assert.ok(verdict("gate --x | tee log\n", "gate --x | tee log", false), "a pipe in a shell without pipefail");
  assert.ok(verdict("set +o pipefail\ngate --x | tee log\n", "gate --x | tee log"), "pipefail turned off");
  assert.ok(verdict("gate --x || true\n", "gate --x || true"), "a declared command that forgives itself");
  for (const script of ["gate --x\n", "gate \\\n  --x\n", "set +o xtrace\ngate --x\n", "status=0\ngate --x || status=$?\nexit \"$status\"\n"]) {
    assert.ok(!verdict(script), `the line rule refuses: ${script}`);
  }
  assert.ok(!verdict("gate --x | tee log\n", "gate --x | tee log"), "a pipe under pipefail");
  assert.ok(!verdict("set -o pipefail\ngate --x | tee log\n", "gate --x | tee log", false), "pipefail set in the script");
});

/// The most time each required job may take, by workflow and job: a hang in a step without a
/// limit of its own holds a runner no longer, and a longer time is a change to the policy too.
const TIMEOUTS = new Map([
  ["ci.yml#rust", 45],
  ["ci.yml#bench", 30],
  ["ci.yml#execution-paths", 45],
  ["ci.yml#debuggers", 35],
  ["ci.yml#tier1-latency", 30],
  ["ci.yml#docs", 20],
  ["commits.yml#commits", 10],
  ["mutants.yml#plan", 60],
  ["mutants.yml#shard", 360],
  ["mutants.yml#aggregate", 5],
  ["generated.yml#paths", 120],
  ["smt.yml#z3", 45],
  ["fuzz.yml#fuzz", 30],
  ["mir-mutants.yml#gate", 30],
  ["perf.yml#kernels", 60],
  ["harness.yml#fixtures", 30],
  ["pages.yml#build", 15],
]);

/// The time an ignored test may take where a required job runs it by name, in release: those runs
/// took at most 2.7 minutes with their build, on any runner, in the runs of #120, #127 and main.
/// nextest's limits do not reach them, since they run through `cargo test` to show their output.
const IGNORED_TEST_LIMIT = "15m";

/// What each line of `script` that runs ignored tests, or a timeout, does without the limit: null for
/// a line of ignored tests that holds it, and a reason for each that does not, or whose timeout would
/// not run in bash or would fail only the last command of a pipe.
export function ignoredTestProblems(script, inBash, pipefail) {
  const out = [];
  if (/\bset\s+-[a-z]*o\s+pipefail\b/.test(script)) pipefail = true;
  for (const line of logicalLines(String(script))) {
    // Every timeout runs in bash, GNU's: Windows' own shell finds timeout.exe, which only waits. A
    // job's default shell is bash only on a Linux runner named as such.
    if (/(^|[\s(&;|])timeout\s+\d/.test(line) && !inBash) out.push(`runs timeout in another shell than bash: ${line.trim()}`);
    if (!/\bcargo\s+test\b.*\s--ignored\b/.test(line)) continue;
    if (!new RegExp(`(^|[\\s(&;])timeout ${IGNORED_TEST_LIMIT} cargo test\\b`).test(line)) out.push(`runs ignored tests without their limit: timeout ${IGNORED_TEST_LIMIT} cargo test ...: ${line.trim()}`);
    // Piped, its timeout would fail only the last command of the pipe without pipefail, which
    // GitHub's bash has only when a step names it.
    else if (/(^|[^|])\|([^|]|$)/.test(line) && !pipefail) out.push(`pipes ignored tests under timeout without pipefail: ${line.trim()}`);
    else out.push(null);
  }
  return out;
}

/// What ignoredTestProblems says of each script of a step (stepScripts). A file of STEP_SHELLS runs in
/// bash whatever the step's shell, and has pipefail only where it sets it; npm runs a script of
/// package.json in the system's shell, which is not bash everywhere.
export function stepIgnoredTests(s, shell, textOf) {
  return stepScripts(s.run, textOf).flatMap(({ file, text }) => {
    const found = file === null ? ignoredTestProblems(text, shell !== "other", shell === "gate" || shell === "bash") : ignoredTestProblems(text, file !== "package.json", false);
    return found.map((p) => (p === null ? null : `${file ?? "run:"} ${p}`));
  });
}

check("every ignored test a required job runs has a time limit of its own", () => {
  let found = 0;
  for (const { file, doc, id, job } of requiredJobs()) {
    for (const s of steps(job)) {
      const shell = stepShell(`${file}#${id}`, doc, job, s);
      const lines = stepIgnoredTests(s, shell);
      assert.deepEqual(lines.filter((p) => p !== null), [], stepKey(file, id, s));
      found += lines.length;
    }
  }
  assert.ok(found >= 6, "the policy reads the commands that run ignored tests");
  // The shell files a gate job's lines start whose text the rules of a step's script do not read
  // (SHELLS_APART) start no ignored test: none names cargo's flag for them outside a comment.
  const apart = (textOf) => [...SHELLS_APART.keys()].filter((f) => /--(run-)?ignored\b/.test(outsideComments(textOf(f))));
  assert.deepEqual(apart(read), []);
  for (const f of [".github/scripts/overflow-proof.sh", ".github/scripts/tools.sh"]) {
    assert.deepEqual(apart((g) => (g === f ? `${read(f)}\ntimeout 15m cargo test --release -- --ignored x\n` : read(g))), [f]);
  }
  const refused = (s, textOf) => stepIgnoredTests(s, "gate", textOf).filter((p) => p !== null);
  refusedWherever(refused, "cargo test --release -- --ignored x", /runs ignored tests without their limit/);
  // bench-base.sh, with its own limit taken out.
  const base = ".github/scripts/bench-base.sh";
  const unlimited = read(base).replace(`timeout ${IGNORED_TEST_LIMIT} `, "");
  assert.notEqual(unlimited, read(base), "bench-base.sh runs its tests under no limit");
  assert.match(String(refused({ run: `bash ${base}` }, (f) => (f === base ? unlimited : read(f)))), /^\.github\/scripts\/bench-base\.sh runs ignored tests without their limit/);
  const line = `timeout ${IGNORED_TEST_LIMIT} cargo test -- --ignored x`;
  // Piped, in each step file: taken where the file sets pipefail, refused with that taken out.
  for (const f of STEP_SHELLS) {
    const piped = `${read(f)}\n${line} | tee y\n`;
    const without = piped.replace(/^set -euo pipefail$/m, "set -eu");
    assert.notEqual(without, piped, `${f} sets no pipefail`);
    const says = (text) => refused({ run: `bash ${f}` }, (g) => (g === f ? text : read(g)));
    assert.deepEqual(says(piped), [], f);
    assert.ok(says(without).includes(`${f} pipes ignored tests under timeout without pipefail: ${line} | tee y`), `${f} without pipefail: ${JSON.stringify(says(without))}`);
  }
  assert.match(String(ignoredTestProblems(line, false, true)), /^runs timeout in another shell than bash/);
  assert.match(String(ignoredTestProblems(`${line} | tee y`, true, false)), /^pipes ignored tests/);
  assert.deepEqual(ignoredTestProblems(`${line} | tee y`, true, true), [null]);
});

check("every required job takes at most the time the policy holds for it", () => {
  const keys = new Set();
  for (const { file, id, job } of requiredJobs()) {
    const key = `${file}#${id}`;
    keys.add(key);
    assert.ok(TIMEOUTS.has(key), `${key} is a required job without a time in TIMEOUTS`);
    assert.equal(job["timeout-minutes"], TIMEOUTS.get(key), `${key}: timeout-minutes is ${job["timeout-minutes"]}, where the policy holds ${TIMEOUTS.get(key)}`);
  }
  assert.deepEqual([...TIMEOUTS.keys()].filter((k) => !keys.has(k)), [], "TIMEOUTS holds a time for a job that is not required");
});

/// The one condition an aggregate carries: it runs whatever the jobs it needs did, since a job
/// skipped, as a job with needs: is when one it needs fails, reports a check GitHub counts as
/// passing; `!cancelled()` would skip it on a cancellation.
const AGGREGATE_IF = "always()";
/// The values an aggregate's step may read: the event, and the result and outputs of a job it
/// needs, each an expression of its own.
const AGGREGATE_ENV = /^\$\{\{ (github\.event_name|needs\.([\w-]+)\.(result|outputs\.[\w-]+)) \}\}$/;

/// The one job-level condition each job an aggregate needs may carry, by workflow and job: a job
/// with none runs whenever the aggregate's workflow does (the review of 560ccd9: the shards'
/// condition was held by the pin alone).
const PART_JOB_IF = new Map([["mutants.yml#shard", "needs.plan.outputs.run == 'true' && needs.plan.outputs.count != '0'"]]);

/// Why a job an aggregate needs could let the aggregate pass with less checked: it may continue on
/// error, which reports success for a failed job, or it runs under a condition other than its
/// PART_JOB_IF entry, or under one where it has none.
export function partProblems(key, job) {
  const found = [];
  if ("continue-on-error" in job) found.push(`${key}: a job a required aggregate needs may continue on error, and so report success when it failed`);
  const held = PART_JOB_IF.get(key);
  if ("if" in job ? normalize(job.if) !== held : held !== undefined) found.push(`${key} runs if: ${job.if ?? "(none)"}, where the policy holds ${held ?? "no condition"} (PART_JOB_IF)`);
  return found;
}

/// Why an output a job gives could say other than a step of it found: each output an aggregate
/// reads is exactly `${{ steps.<id>.outputs.<the same key> }}` of a step of that job, never a value
/// written into the workflow (the review of 560ccd9: `reason: no-mutants` and `count: "0"` written
/// so passed every check but the pin).
export function outputProblems(key, need, outputKey) {
  const value = need?.outputs?.[outputKey];
  const m = /^\$\{\{ steps\.([\w-]+)\.outputs\.([\w-]+) \}\}$/.exec(String(value ?? ""));
  if (!m || m[2] !== outputKey || !steps(need ?? {}).some((s) => s.id === m[1])) return [`${key} gives outputs.${outputKey} as ${JSON.stringify(value ?? null)}, not \${{ steps.<id>.outputs.${outputKey} }} of a step of its own`];
  return [];
}

/// Why a required job that needs others is no aggregate of its workflow, which passes only when
/// they do: it runs if: always(); it needs every other job of its workflow; it is a name, a runner,
/// a time limit and one step, with no matrix, container, services or defaults; and that step is a
/// name, variables and a script, no action and so no checkout, whose every variable is the event or
/// the result or an output of a job it needs, and which reads every such job's result. What its
/// script decides is pinned whole (PINNED_JOBS), and mutation.test.mjs runs the script of "Mutants
/// in the diff" over the results its jobs can give.
export function aggregateProblems(key, doc, job) {
  const found = [];
  const [file, id] = key.split("#");
  const needs = needsOf(job);
  const others = Object.keys(doc.jobs ?? {}).filter((other) => other !== id);
  if (normalize(job.if ?? "") !== AGGREGATE_IF) found.push(`${key} runs if: ${job.if ?? "(none)"}, not ${AGGREGATE_IF}: a skipped aggregate reports a check GitHub counts as passing`);
  if ([...needs].sort().join(",") !== [...others].sort().join(",")) found.push(`${key} needs ${needs.join(", ") || "nothing"}, not every other job of its workflow: ${others.join(", ")}`);
  const keys = Object.keys(job).filter((k) => !["name", "needs", "if", "runs-on", "timeout-minutes", "steps"].includes(k));
  if (keys.length > 0) found.push(`${key} sets ${keys.join(", ")}, beyond a name, its needs, its condition, a runner, a time limit and its step`);
  const all = steps(job);
  if (all.length !== 1) found.push(`${key} has ${all.length} steps, not one`);
  for (const s of all) {
    const extra = Object.keys(s).filter((k) => !["name", "env", "run"].includes(k));
    if (extra.length > 0 || typeof s.run !== "string") found.push(`${stepKey(file, id, s)} is more than a name, variables and a script: ${extra.join(", ")}`);
    const read = new Set();
    for (const [name, value] of Object.entries(isPlain(s.env) ? s.env : {})) {
      const m = AGGREGATE_ENV.exec(String(value));
      if (!m || (m[2] !== undefined && !needs.includes(m[2]))) found.push(`${key} reads ${name}: ${value}, neither the event nor the result or an output of a job it needs`);
      else if (m[3] === "result") read.add(m[2]);
      else if (m[3]?.startsWith("outputs.")) found.push(...outputProblems(`${file}#${m[2]}`, doc.jobs?.[m[2]], m[3].slice("outputs.".length)));
    }
    for (const need of needs) if (!read.has(need)) found.push(`${key} does not read the result of ${need}, which it needs`);
  }
  return found;
}

check("every run step of a job under GATE_SHELL is its declared line, run in the environment built from its job's file", () => {
  const declared = gateCommands();
  const readOrNull = (f) => (tracked().has(f) ? read(f) : null);
  const jobs = new Map(requiredJobs().map((j) => [`${j.file}#${j.id}`, j]));
  // What each set holds, by the workflow or the job, and what they use.
  const SETS = { workflowKeys: GATE_WORKFLOW_KEYS, jobKeys: GATE_JOB_KEYS, runKeys: GATE_RUN_KEYS, actionKeys: GATE_ACTION_KEYS, actions: GATE_ACTIONS, stepEnv: GATE_STEP_ENV };
  const used = Object.fromEntries(Object.keys(SETS).map((name) => [name, new Map()]));
  const add = (name, key, names) => used[name].set(key, new Set([...(used[name].get(key) ?? []), ...names]));
  const pinnedLines = new Set();
  const gateJobs = [];
  for (const key of GATE_SHELL_JOBS.keys()) {
    const j = jobs.get(key);
    assert.ok(j !== undefined && declared.has(key), `GATE_SHELL_JOBS names ${key}, which is no required job with declared lines`);
    assert.deepEqual(gateShellProblems(j.file, j.doc, j.id, j.job, declared.get(key), readOrNull), [], key);
    add("workflowKeys", j.file, Object.keys(j.doc));
    add("jobKeys", key, Object.keys(j.job));
    for (const s of steps(j.job)) {
      add("run" in s ? "runKeys" : "actionKeys", key, Object.keys(s));
      if ("uses" in s) add("actions", key, [s.uses]);
      if ("env" in s) add("stepEnv", `${key}: ${s.run.trim()}`, Object.keys(s.env));
    }
    for (const f of jobEnvFiles(key, j.job)) for (const line of read(f).split("\n")) if (line !== "") pinnedLines.add(`${/\.([^.]+)\.env$/.exec(f)[1]} ${line}`);
    gateJobs.push({ key, job: j.job, lines: declared.get(key) });
  }
  assert.deepEqual(gateShellScriptProblems(read(GATE_SHELL_SCRIPT), read(GATE_STAGE_SCRIPT)), [], GATE_SHELL_SCRIPT);
  // The closed sets hold what each workflow and job under the rule uses and no more.
  for (const [name, set] of Object.entries(SETS)) {
    const unused = [...set].flatMap(([key, held]) => [...held.keys()].filter((k) => !used[name].get(key)?.has(k)).map((k) => `${key}: ${k}`));
    assert.deepEqual(unused, [], `${name} holds what the job does not use`);
  }
  for (const held of GATE_ACTIONS.values()) for (const a of held.keys()) assert.match(a, /^[a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40}$/, `GATE_ACTIONS holds ${a}, no action of another repository at its full commit`);
  assert.deepEqual(unpinnable([...ENV_NAMES.keys(), ...GATE_ENV_NAMES.keys()]), [], "ENV_NAMES or GATE_ENV_NAMES holds a name gate-shell.sh passes or sets itself");
  assert.deepEqual([...GATE_ENV_NAMES.keys()].filter((n) => ENV_NAMES.has(n)), [], "GATE_ENV_NAMES repeats a name of ENV_NAMES");
  assert.deepEqual(unpinnable(["PATH", "GITHUB_ENV", "RUNNER_TEMP", "NODE_OPTIONS"]), ["GITHUB_ENV", "RUNNER_TEMP", "NODE_OPTIONS"]);

  // The table of values holds what the jobs' files pin, each once with its reason, and no more.
  const table = read(ALLOWED_FILE);
  assert.deepEqual(allowedProblems(table, pinnedLines), [], ALLOWED_FILE);
  for (const [text, message] of [
    [`${table}# x\nLinux-X64 HOME=/tmp\n`, /^Linux-X64 HOME=\/tmp is a value no gate job's file pins$/],
    [`${table}# x\nLinux-X64 CI=true\n`, /^Linux-X64 CI=true stands twice$/],
    [table.replace(/# [^\n]*\n(Linux-X64 CI=true\n)/, (_, line) => line), /^Linux-X64 CI=true has no reason in the line above it$/],
    [table.replace(/^Windows-X64 node HOME=.*\n/m, ""), /^Windows-X64 HOME=\/c\/Users\/runneradmin has no line below it of what node reads$/],
    [table.replace(/^(Windows-X64 CI=true\n)/m, "$1Windows-X64 node CI=true\n"), /^Windows-X64 node CI=true stands under no value msys rewrites$/],
    [table.replace(/^(Windows-X64 node HOME=.*\n)/m, "$1$1"), /^Windows-X64 node HOME=\S+ stands under no value msys rewrites$/],
    [table.replace(/^(Linux-X64 HOME=.*\n)/m, "$1Windows-X64 node HOME=C:\\x\n"), /^Windows-X64 node HOME=\S+ stands under no value msys rewrites$/],
  ]) {
    const found = allowedProblems(text, pinnedLines);
    assert.ok(found.length === 1 && message.test(found[0]), `the table's rule says ${JSON.stringify(found)}, not ${message} alone`);
  }

  // Planted: a job with one thing changed, the Commits job where none is named, each refused with its
  // own message and no other, so that a plant another rule refuses holds nothing. The control is
  // the job itself, above. A plant that changes a line changes the declared lines with it, where equality would refuse it first.
  const KEY = "commits.yml#commits";
  const DOCS = "ci.yml#docs";
  const RUST = "ci.yml#rust";
  const PATHS = "ci.yml#execution-paths";
  const DEBUGGERS = "ci.yml#debuggers";
  const GENERATED = "generated.yml#paths";
  const FUZZ = "fuzz.yml#fuzz";
  const MIR = "mir-mutants.yml#gate";
  const PAGES = "pages.yml#build";
  /// The step of a job by its name, and the declared lines as the plants hold them: a line of every leg by
  /// its text.
  const stepNamed = (p, name) => p.job.steps.find((s) => s.name === name) ?? assert.fail(`no step ${name}`);
  const plain = (e) => (e.runner === null ? e.line : e);
  const asEntry = (l) => (typeof l === "string" ? { runner: null, line: l } : l);
  const watchOf = (p) => p.job.steps.find((s) => s.id === "watch") ?? assert.fail("no watch");
  /// The step at `k` and the next one in each other's place.
  const swapped = (p, k) => p.job.steps.splice(k, 2, p.job.steps[k + 1], p.job.steps[k]);
  const legShell = (p, os) => p.job.strategy.matrix.include.find((l) => l.os === os);
  const real = jobs.get(KEY);
  const extra = (run) => (p) => {
    p.job.steps.push({ name: "Planted", run });
    p.lines.push(run);
  };
  const at = { action: 0, gateEnv: 1, commits: 2 };
  assert.ok("uses" in real.job.steps[at.action] && /gate-env\.mjs/.test(real.job.steps[at.gateEnv].run) && /commits\.mjs/.test(real.job.steps[at.commits].run), "the Commits job's steps are not where the plants change them");
  const pinned = ".github/tool-env/commits.commits.Linux-X64.env";
  const fuzzPinned = ".github/tool-env/fuzz.fuzz.Linux-X64.env";
  const docsPinned = ".github/tool-env/ci.docs.Linux-X64.env";
  const NODE_PATH = /^PATH=.*$/m.exec(read(docsPinned))[0];
  const rustOn = (platform) => `.github/tool-env/ci.rust.${platform}.env`;
  const plants = [
    ["a workflow's env:", (p) => (p.doc.env = { LD_PRELOAD: "/x.so" }), /^the workflow has the key env,/],
    ["a workflow's defaults", (p) => (p.doc.defaults = { run: { "working-directory": "x" } }), /^the workflow has the key defaults,/],
    ["a job's env:", (p) => (p.job.env = { LD_PRELOAD: "/x.so" }), /^the job has the key env,/],
    ["a container", (p) => (p.job.container = "someone/image"), /^the job has the key container,/],
    ["a job that may fail quietly", (p) => (p.job["continue-on-error"] = true), /^the job has the key continue-on-error,/],
    ["a job's if:", (p) => (p.job.if = "false"), /^the job has the key if,/],
    ["a matrix", (p) => (p.job.strategy = { "fail-fast": false }), /^the job has the key strategy,/],
    ["the runner's default shell", (p) => delete p.job.defaults, /^the job's defaults are undefined, not GATE_SHELL alone/],
    ["another default shell", (p) => (p.job.defaults.run.shell = "bash"), /^the job's defaults are .*"bash".*, not GATE_SHELL alone/],
    ["a job's default working directory", (p) => (p.job.defaults.run["working-directory"] = "x"), /^the job's defaults are .*working-directory.*, not GATE_SHELL alone/],
    ["a runner no file stands for", (p) => (p.job["runs-on"] = "ubuntu-24.04-arm"), /^no pinned environment \.github\/tool-env\/commits\.commits\.Linux-ARM64\.env/],
    ["a runner of no known platform", (p) => (p.job["runs-on"] = "macos-15"), /^a runner of the job is none whose platform/],
    ["a job with no pinned file", (p) => delete p.files[pinned], /^no pinned environment \.github\/tool-env\/commits\.commits\.Linux-X64\.env/],
    ["a pinned file that does not parse", (p) => (p.files[pinned] += "x=1\n"), /Linux-X64\.env: the line "x=1" is no NAME=value/],
    ["a value the table does not list", (p) => (p.files[pinned] = p.files[pinned].replace("HOME=/home/runner", "HOME=/tmp")), /Linux-X64\.env: 'HOME=\/tmp' is no value/],
    ["no table of values", (p) => delete p.files[ALLOWED_FILE], /Linux-X64\.env: 'PATH=.*' is no value/],
    ["a file without CI", (p) => (p.files[pinned] = p.files[pinned].replace("CI=true\n", "")), /Linux-X64\.env: it does not pin CI=true$/],
    ["the tool cache on the PATH of a job that sets no node up", (p) => (p.files[pinned] = p.files[pinned].replace(/^PATH=.*$/m, NODE_PATH)), /Linux-X64\.env: its PATH names the runner's tool cache/],
    ["the image's node before the one the job sets up", (p) => (p.files[docsPinned] = p.files[docsPinned].replace(/^PATH=.*$/m, "PATH=/home/runner/.cargo/bin:/usr/local/bin:/usr/bin:/bin")), /Linux-X64\.env: its PATH starts with \/home\/runner\/\.cargo\/bin, not with the node/, DOCS],
    [
      "a platform's file with a name less",
      (p) => {
        p.sets.jobKeys = new Map([[KEY, new Set([...GATE_JOB_KEYS.get(KEY), "strategy"])]]);
        p.job.strategy = { matrix: { os: ["ubuntu-24.04", "ubuntu-24.04-arm"] } };
        p.job["runs-on"] = "${{ matrix.os }}";
        p.files[pinned.replace("X64", "ARM64")] = "PATH=/usr/bin\nCI=true\n";
        p.files[ALLOWED_FILE] += "# x\nLinux-ARM64 PATH=/usr/bin\n# x\nLinux-ARM64 CI=true\n";
      },
      /Linux-ARM64\.env: it pins CI, PATH, and another platform's file /,
    ],
    ["an action after a run step", (p) => p.job.steps.push(...p.job.steps.splice(1, 1)), /^the step of actions\/setup-node@\w+: it stands after a run step$/, DOCS],
    [
      "an action of another job's",
      (p) => {
        p.job.steps.splice(1, 0, structuredClone(jobs.get(DOCS).job.steps[1]));
        const [PATH] = /^PATH=.*$/m.exec(p.files[jobEnvFiles(DOCS, jobs.get(DOCS).job)[0]]);
        p.files[pinned] = p.files[pinned].replace(/^PATH=.*$/m, () => PATH);
      },
      /^the step of actions\/setup-node@\w+: it is none of the actions/,
    ],
    ["a key of another job's steps", (p) => (p.job.steps[1].env = {}), /^the step .* has the key env,/, "ci.yml#tier1-latency"],
    ["a pinned file with no PATH", (p) => (p.files[pinned] = ""), /Linux-X64\.env: it pins no PATH$/],
    ["an action no list names", (p) => p.job.steps.splice(1, 0, { uses: `someone/env@${"a".repeat(40)}` }), /^the step of someone\/env@a+: it is none of the actions/],
    ["a listed action at another commit", (p) => (p.job.steps[at.action].uses = `actions/checkout@${"a".repeat(40)}`), /^the step of actions\/checkout@a+: it is none of the actions/],
    ["a local action", (p) => p.job.steps.splice(1, 0, { uses: "./.github/actions/x" }), /^the step of \.\/\.github\/actions\/x: it is none of the actions/],
    ["a checkout into another directory", (p) => (p.job.steps[at.action].with.path = "x"), /^the step of actions\/checkout@\w+: its inputs are .*"path":"x"/],
    ["a checkout that keeps its token", (p) => (p.job.steps[at.action].with["persist-credentials"] = true), /^the step of actions\/checkout@\w+: its inputs are .*"persist-credentials":true/],
    ["an action's env:", (p) => (p.job.steps[at.action].env = { LD_PRELOAD: "/x.so" }), /^the step of actions\/checkout@\w+ has the key env,/],
    ["an action's if:", (p) => (p.job.steps[at.action].if = "false"), /^the step of actions\/checkout@\w+ has the key if,/],
    ["a step's own shell", (p) => (p.job.steps[at.commits].shell = "bash"), /^the step Check .* has the key shell,/],
    ["a step's working directory", (p) => (p.job.steps[at.commits]["working-directory"] = "x"), /^the step Check .* has the key working-directory,/],
    ["a step that may fail quietly", (p) => (p.job.steps[at.commits]["continue-on-error"] = true), /^the step Check .* has the key continue-on-error,/],
    ["a gate that runs only on failure", (p) => (p.job.steps[at.commits].if = "failure()"), /^the step Check .* has the key if,/],
    ["a loader's variable in a step's env:", (p) => (p.job.steps[at.commits].env.LD_PRELOAD = "/x.so"), /^the step Check .*: its env: maps LD_PRELOAD, which \.github\/tool-env\/step-env\.txt does not declare/],
    ["a family's name in the first step's env:", (p) => (p.job.steps[at.gateEnv].env = { GITHUB_JOB: "x" }), /^the step Hold .*: its env: maps GITHUB_JOB, which \.github\/tool-env\/step-env\.txt does not declare/],
    ["another value of a declared name", (p) => (p.job.steps[at.commits].env.GITHUB_TOKEN = "${{ secrets.OTHER }}"), /^the step Check .*: its env: maps GITHUB_TOKEN to "\$\{\{ secrets\.OTHER \}\}", not to its declared/],
    ["a declared name left out", (p) => delete p.job.steps[at.commits].env, /^the step Check .*: its env: maps GITHUB_TOKEN to undefined, not to its declared/],
    [
      "a declared name that is none a step may map",
      (p) => {
        p.job.steps[at.gateEnv].env = { LD_PRELOAD: "/x.so" };
        p.sets.stepEnv.set(`${KEY}: ${GATE_ENV_LINE}`, new Map([["LD_PRELOAD", { value: "/x.so", why: "planted" }]]));
      },
      /^the step Hold .*: \.github\/tool-env\/step-env\.txt declares LD_PRELOAD, no name a step may map/,
    ],
    // The secrets context in each way an expression names it, its case aside.
    ...["${{ secrets.OTHER }}", "${{ secrets['OTHER'] }}", "${{ toJSON(Secrets) }}", "${{ secrets.OTHER != '' && secrets.OTHER }}", "${{ secrets.OTHER != '' }}${{ secrets.OTHER }}"].map((value) => [
      `a declared secret, ${value}`,
      (p) => {
        p.job.steps[at.commits].env.GITHUB_TOKEN = value;
        p.sets.stepEnv.set(`${KEY}: ${p.lines[1]}`, new Map([["GITHUB_TOKEN", { value, why: "planted" }]]));
      },
      /^the step Check .*: \.github\/tool-env\/step-env\.txt declares GITHUB_TOKEN as a secret/,
    ]),
    ["a run: that is no string", (p) => p.job.steps.push({ name: "Planted", run: 1 }), /^the step Planted: its run: is no string/],
    ["two lines in one step", extra("node a.mjs\nnode b.mjs"), /^the step Planted: its script is more than one line/],
    ["an expression the runner substitutes", extra('node a.mjs "${{ github.sha }}"'), /^the step Planted: its script holds an expression/],
    ["a name the line expands that nothing pins or passes", extra('node a.mjs "$HOME" "$RUNNER_TEMP" "$BASH_ENV"'), /^the step Planted: expands \$BASH_ENV, which/],
    ["a name the line expands that another line declares", extra('node a.mjs "$GITHUB_TOKEN"'), /^the step Planted: expands \$GITHUB_TOKEN, which \.github\/tool-env\/step-env\.txt does not declare for its line$/],
    [
      "gate-env.mjs left out, and its line",
      (p) => {
        p.job.steps.splice(at.gateEnv, 1);
        p.lines.shift();
      },
      /^its first run step is "node \.github\/scripts\/commits\.mjs", not "node \.github\/scripts\/gate-env\.mjs"/,
    ],
    [
      "gate-env.mjs after another line",
      (p) => {
        p.job.steps.push(...p.job.steps.splice(at.gateEnv, 1));
        p.lines.push(p.lines.shift());
      },
      /^its first run step is "node \.github\/scripts\/commits\.mjs", not "node \.github\/scripts\/gate-env\.mjs"/,
    ],
    // The jobs on more than one runner: each leg's shell, its steps' conditions and its own lines.
    ["Linux' shell on the Windows leg", (p) => (legShell(p, "windows-2025")["gate-shell"] = GATE_SHELL), /^the job's defaults are .*matrix\.gate-shell.*, not GATE_SHELL alone/, RUST],
    ["Windows' shell on a Linux leg", (p) => (legShell(p, "ubuntu-24.04-arm")["gate-shell"] = GATE_SHELL_WINDOWS), /^the job's defaults are .*, not GATE_SHELL alone/, PATHS],
    ["another shell on one leg", (p) => (legShell(p, "windows-2025")["gate-shell"] = "pwsh"), /^the job's defaults are .*, not GATE_SHELL alone/, DEBUGGERS],
    ["a leg with no shell", (p) => delete legShell(p, "ubuntu-24.04")["gate-shell"], /^the job's defaults are .*, not GATE_SHELL alone/, DEBUGGERS],
    ["another expression as the shell", (p) => (p.job.defaults.run.shell = "${{ matrix.shell }}"), /^the job's defaults are .*, not GATE_SHELL alone/, RUST],
    ["Linux' shell on every leg", (p) => (p.job.defaults.run.shell = GATE_SHELL), /^the job's defaults are .*, not GATE_SHELL alone/, RUST],
    ["a matrix with a second list", (p) => (p.job.strategy.matrix["gate-shell"] = ["pwsh"]), /^the job's defaults are .*, not GATE_SHELL alone/, RUST],
    ["a step that runs on failure alone", (p) => (stepNamed(p, "rustfmt").if = "failure()"), /^the step rustfmt: its if: failure\(\) does not hold on some/, RUST],
    ["a step that runs on no runner of the job", (p) => (stepNamed(p, "rustfmt").if = "matrix.os == 'ubuntu-22.04'"), /^the step rustfmt: its if: .* does not hold on some/, RUST],
    ["a watch's condition", (p) => (stepNamed(p, "clippy").if = WATCH_FORMS[0]), /^the step clippy: its if: .* does not hold on some/, RUST],
    ["a condition that holds on one leg more", (p) => (stepNamed(p, "rustfmt").if = "runner.os == 'Linux'"), /^on ubuntu-24\.04-arm, its run steps are .*, not its declared lines/, RUST],
    ["a condition where the job may have none", (p) => (stepNamed(p, "The sandbox proven, before any of that code runs").if = "runner.os == 'Linux'"), /^the step The sandbox proven.* has the key if,|^on windows-2025, its run steps are/, PATHS, 2],
    ["a line for a runner the job lacks", (p) => p.lines.push({ runner: "windows-2022", line: "true" }), /^a line is declared for windows-2022, which is no runner of the job$/, RUST],
    ["a line declared for a leg its step leaves out", (p) => p.lines.push({ runner: "windows-2025", line: "true" }), /^on windows-2025, its run steps are .*, not its declared lines/, RUST],
    ["the runner's name from elsewhere", (p) => (p.job.steps.find((s) => s.env).env.GATE_IN_RUNNER = "ubuntu-24.04"), /its env: maps GATE_IN_RUNNER to "ubuntu-24\.04", not to its declared/, RUST],
    ["rust with no RUSTFLAGS on one leg", (p) => (p.files[rustOn("Windows-X64")] = p.files[rustOn("Windows-X64")].replace(/^RUSTFLAGS=.*\n/m, "")), /Windows-X64\.env: it (does not pin RUSTFLAGS=-D warnings|pins .*, and another platform's file .*)$/, RUST, 2],
    ["RUSTFLAGS in another job's file", (p) => (p.files[pinned] += "RUSTFLAGS=-D warnings\n"), /Linux-X64\.env: it pins RUSTFLAGS, which only the files of ci\.yml#rust may$/],
    ["a home in the checkout", (p) => (p.files[rustOn("Linux-ARM64")] = p.files[rustOn("Linux-ARM64")].replace("HOME=/home/runner", "HOME=.")), /Linux-ARM64\.env: 'HOME=\.' is no value/, RUST],
    ["a home with a dotted entry", (p) => (p.files[rustOn("Linux-X64")] = p.files[rustOn("Linux-X64")].replace("HOME=/home/runner", "HOME=/home/runner/../x")), /Linux-X64\.env: 'HOME=\/home\/runner\/\.\.\/x' is no value/, RUST],
    ["another platform's value", (p) => (p.files[rustOn("Linux-ARM64")] = p.files[rustOn("Linux-X64")]), /Linux-ARM64\.env: 'PATH=\/opt\/hostedtoolcache\/node\/24\.22\.1\/x64\/bin:.*' is no value .* lists for Linux-ARM64$/, RUST],
    [
      "Windows' own node before the one the job sets up, and the table with it",
      (p) => {
        const [, first, rest] = /^PATH=([^:]*):(.*)$/m.exec(p.files[rustOn("Windows-X64")]);
        const moved = `PATH=${rest}:${first}`;
        p.files[rustOn("Windows-X64")] = p.files[rustOn("Windows-X64")].replace(/^PATH=.*$/m, () => moved);
        p.files[ALLOWED_FILE] += `# x\nWindows-X64 ${moved}\n`;
      },
      /Windows-X64\.env: its PATH starts with \/c\/Users\/runneradmin\/\.cargo\/bin, not with the node/,
      RUST,
    ],
    // The jobs with a watch, and the upload: each step has the one role its place, its id and its
    // condition give it, or none.
    ["the gate-env line under a condition", (p) => (p.job.steps[at.gateEnv].if = WATCH_FORMS[0]), /^the step Hold .*: it has a condition$/, FUZZ],
    ["the watch before the gate-env line", (p) => swapped(p, at.gateEnv), /^its first run step is "node \.github\/scripts\/watch\.mjs fuzz\.yml", not |^the step Hold .*: its second run step is "node \.github\/scripts\/gate-env\.mjs", not /, FUZZ, 2],
    ["the watch under a condition", (p) => (watchOf(p).if = WATCH_FORMS[0]), /^the step Whether .*: it has a condition$/, FUZZ],
    ["the watch under another id", (p) => (watchOf(p).id = "decide"), /^the step Whether .*: its id is decide$/, FUZZ],
    ["the watch of another list", (p) => (watchOf(p).run = "node .github/scripts/watch.mjs smt.yml"), /^the step Whether .*: its second run step is .*smt\.yml", not .*fuzz\.yml"$/, FUZZ],
    ["the watch's id on a second step", (p) => (stepNamed(p, "Fuzz").id = "watch"), /^the step Fuzz: it has an id, which the watch alone may have$/, FUZZ],
    ["an id on a step of a watched job", (p) => (stepNamed(p, "Fuzz").id = "x"), /^the step Fuzz: it has an id, which the watch alone may have$/, FUZZ],
    ["a line of a watched job with no condition", (p) => delete stepNamed(p, "Fuzz").if, /^the step Fuzz: its if: \(none\) is not steps\.watch/, FUZZ],
    ["a report's condition on the fuzzer", (p) => (stepNamed(p, "Fuzz").if = REPORT_FORMS[0]), /^the step Fuzz: its if: always\(\) && .* is not steps\.watch/, FUZZ],
    ["a report's condition on the generated programs", (p) => (stepNamed(p, "Generated programs on the three paths").if = REPORT_FORMS[1]), /^the step Generated .*: its if: failure\(\) && .* is not steps\.watch/, GENERATED],
    ["a condition of one leg in a watched job", (p) => (stepNamed(p, "Overflow checks in this job's release build").if = "runner.os == 'Linux'"), /^the step Overflow .*: its if: runner\.os == 'Linux' is not steps\.watch/, GENERATED],
    ["a watch's condition in a job with no watch", (p) => (stepNamed(p, "Test the site generator and its link check").if = WATCH_FORMS[0]), /^the step Test the site .* has the key if,/, PAGES],
    ["the checkout of a watched job under a condition", (p) => (p.job.steps[at.action].if = WATCH_FORMS[0]), /^the step of actions\/checkout@\w+: it has a condition$/, FUZZ],
    ["setup-node under a condition", (p) => (p.job.steps[1].if = WATCH_FORMS[0]), /^the step of actions\/setup-node@\w+ has the key if,/, GENERATED],
    ["a line of the fuzzer that may fail quietly", (p) => (stepNamed(p, "Fuzz")["continue-on-error"] = true), /^the step Fuzz has the key continue-on-error,/, FUZZ],
    ["an upload before a run step", (p) => p.job.steps.splice(at.gateEnv, 0, p.job.steps.pop()), /^the step of actions\/upload-artifact@\w+: it stands before every run step$/, FUZZ],
    ["an upload that is not last", (p) => swapped(p, p.job.steps.length - 2), /^the step of actions\/upload-artifact@\w+: it is not the job's last step$/, FUZZ],
    ["two uploads", (p) => p.job.steps.push(structuredClone(p.job.steps.at(-1))), /^the step of actions\/upload-artifact@\w+: it is not the job's last step$/, PAGES],
    ["an upload with one input more", (p) => (p.job.steps.at(-1).with.overwrite = true), /^the step of actions\/upload-artifact@\w+: its inputs are .*"overwrite":true/, FUZZ],
    ["an upload of another path", (p) => (p.job.steps.at(-1).with.path = "."), /^the step of actions\/upload-artifact@\w+: its inputs are .*"path":"\."/, MIR],
    ["an upload at another commit", (p) => (p.job.steps.at(-1).uses = `actions/upload-artifact@${"a".repeat(40)}`), /^the step of actions\/upload-artifact@a+: it is none of the actions/, FUZZ],
    ["another action last", (p) => p.job.steps.push(structuredClone(p.job.steps[at.action])), /^the step of actions\/checkout@\w+: it stands after a run step$|^the step of actions\/upload-artifact@\w+: it is not the job's last step$/, FUZZ, 2],
    ["a condition on the upload of a job with no watch", (p) => (p.job.steps.at(-1).if = "always()"), /^the step of actions\/upload-artifact@\w+ has the key if,/, PAGES],
    ["no condition on the upload of a watched job", (p) => delete p.job.steps.at(-1).if, /^the step of actions\/upload-artifact@\w+: its if: \(none\) is not always\(\) && /, FUZZ],
    ["an upload in a job that has none", (p) => p.job.steps.push(structuredClone(jobs.get(PAGES).job.steps.at(-1))), /^the step of actions\/upload-artifact@\w+ has the key name,|^the step of actions\/upload-artifact@\w+: it is none of the actions/, DOCS, 2],
    ["the fuzzer without its debug assertions", (p) => (p.files[fuzzPinned] = p.files[fuzzPinned].replace(/^CARGO_PROFILE.*\n/m, "")), /Linux-X64\.env: it does not pin CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=true$/, FUZZ],
    ["the fuzzer's debug assertions off", (p) => (p.files[fuzzPinned] = p.files[fuzzPinned].replace("ASSERTIONS=true", "ASSERTIONS=false")), /Linux-X64\.env: 'CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=false' is no value/, FUZZ],
    ["debug assertions in another job's file", (p) => (p.files[pinned] += "CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=true\n"), /Linux-X64\.env: it pins CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS, which only the files of fuzz\.yml#fuzz may$/],
    ["another count of programs", (p) => (stepNamed(p, "Enough of them compared").env.GATE_IN_PROGRAMS = 1), /^the step Enough .*: its env: maps GATE_IN_PROGRAMS to 1, not to its declared/, GENERATED],
    ["no count of programs", (p) => delete stepNamed(p, "Generated programs on the three paths").env, /^the step Generated .*: its env: maps GATE_IN_PROGRAMS to undefined, not to its declared/, GENERATED],
    ["an undeclared step", (p) => p.job.steps.push({ run: "exit 0" }), /^its run steps are .*"exit 0".*, not its declared lines/],
    ["a declared line no step runs", (p) => p.lines.push("node a.mjs"), /^its run steps are .*, not its declared lines .*a\.mjs/],
    ["a line with a word added", (p) => p.job.steps.push({ name: "Planted", run: "node a.mjs || true" }) && p.lines.push("node a.mjs"), /^its run steps are .*\|\| true.*, not its declared lines/],
  ];
  const files = [ALLOWED_FILE, ...[...GATE_SHELL_JOBS.keys()].flatMap((key) => jobEnvFiles(key, jobs.get(key).job))];
  // A plant with a count breaks as many rules, each of which says it.
  for (const [what, plant, message, key = KEY, count = 1] of plants) {
    const j = jobs.get(key);
    const p = { doc: structuredClone(j.doc), lines: declared.get(key).map(plain), files: Object.fromEntries(files.map((f) => [f, read(f)])), sets: { ...SETS, stepEnv: new Map(GATE_STEP_ENV) } };
    p.job = p.doc.jobs[j.id];
    plant(p);
    const found = gateShellProblems(j.file, p.doc, j.id, p.job, p.lines.map(asEntry), (f) => p.files[f] ?? null, p.sets);
    assert.ok(found.length === count && found.every((m) => message.test(m)), `${what}: the rule says ${JSON.stringify(found)}, not ${message} alone`);
  }
  // The two scripts' texts, each part of what they must apply taken out, each refused with its
  // message.
  const texts = { [GATE_SHELL_SCRIPT]: read(GATE_SHELL_SCRIPT), [GATE_STAGE_SCRIPT]: read(GATE_STAGE_SCRIPT) };
  for (const [what, from, to, message, f = GATE_SHELL_SCRIPT] of [
    ["the line pattern widened", "=~ ^[A-Z][A-Z0-9_]*= ]] ||", "=~ ^[^=]*= ]] ||", /^it does not hold the line pattern/],
    ["the table's pattern widened", "=~ ^[A-Za-z]+-[A-Z0-9]+\\ ", "=~ ^.*\\ ", /^it does not hold the table's pattern/],
    ["a name added to those a file pins", "PATH | HOME | ", "PATH | LD_PRELOAD | HOME | ", /^it does not take exactly the names/],
    ["a family added", '"${!GATE_IN_@}"; do', '"${!GATE_IN_@}" "${!NODE_@}"; do', /^it does not pass exactly the families/],
    ["exec -c dropped", '\nexec -c "${gate_hop[@]}"', '\nexec "${gate_hop[@]}"', /^it does not set NODE_OPTIONS last and exec/],
    ["a value of Windows' dropped", "\n    gate_add COMSPEC 'C:\\Windows\\System32\\cmd.exe'\n", "\n", /^it does not set exactly what SHELL_SETS and HOP_SETS give Windows alone$/],
    ["a value of Windows' from the step", "gate_add MSYSTEM UCRT64", 'gate_add MSYSTEM "${MSYSTEM:-}"', /^it does not set exactly what SHELL_SETS and HOP_SETS give Windows alone$/],
    ["Visual Studio's directory from the step", "'ProgramFiles(x86)=C:\\Program Files (x86)'", "'ProgramFiles(x86)=D:\\x'", /^it does not set exactly what SHELL_SETS and HOP_SETS give Windows alone$/],
    ["a runner's OS with no values taken", "\n  Linux) ;;\n", "\n  Linux | macOS) ;;\n", /^it does not set exactly what SHELL_SETS and HOP_SETS give Windows alone$/],
    ["more of the table passed over", "=~ ^Windows-[A-Z0-9]+\\ node\\ ", "=~ ^Windows-[A-Z0-9]+\\ ", /^it does not pass over exactly the lines of/],
    ["the second stage without -p", "--norc -p .github/scripts/gate-stage.sh", "--norc .github/scripts/gate-stage.sh", /^it does not set NODE_OPTIONS last and exec/],
    ["node's flag dropped", "gate_add NODE_OPTIONS --disallow-code-generation-from-strings\n", "", /^it does not set NODE_OPTIONS last and exec/],
    ["its own PATH dropped", "\nPATH=/usr/bin:/bin\n", "\nPATH=/bin\n", /^it does not set its own PATH$/],
    ["the names it was given from bash's own list", "\nmapfile -d '' -t gate_raw < /proc/self/environ\n", "\nmapfile -t gate_raw < <(compgen -e)\n", /^it does not read what it was given whole, before it changes anything$/],
    ["a job's line widened", "=~ ^[a-z0-9-]+\\.yml#", "=~ ^.*#", /^it does not read \.github\/tool-env\/step-env\.txt by/],
    ["a mapped name widened", "=~ ^[A-Z][A-Z0-9_]*= ]]; then", "=~ ^.*= ]]; then", /^it does not read \.github\/tool-env\/step-env\.txt by/],
    ["a name added to those whose value varies", " | GITHUB_STEP_SUMMARY) ", " | GITHUB_STEP_SUMMARY | GITHUB_SHA) ", /^it does not hold every name it was given but/],
    ["a varying name's presence not held", " gate_line=$gate_name= ;;", " continue ;;", /^it does not hold every name it was given but/],
    ["a family of names not held", "    GITHUB_TOKEN | GATE_IN_*)", "    GITHUB_* | GATE_IN_*)", /^it does not hold every name it was given but/],
    ["an undeclared name let through", '      [ -n "${gate_mapped["k:$gate_name"]+x}" ] || gate_bad+=" $gate_word"\n', "", /^it does not hold every name it was given but/],
    ["another line that writes what the job was given", 'if [ "$gate_step" = "node .github/scripts/gate-env.mjs" ]; then', 'if [[ "$gate_step" = node* ]]; then', /^it does not write what the job was given on/],
    ["what the job was given written over", "\n  set -C\n", "\n", /^it does not write what the job was given once, for its owner alone$/],
    ["what the job was given for every user", "\n  umask 077\n", "\n", /^it does not write what the job was given once, for its owner alone$/],
    ["its own locale dropped", "\nLC_ALL=C\n", "\n", /^it does not set its own locale$/],
    ["TMPDIR left as the step has it", "\nunset TMPDIR\n", "\n", /^it does not choose where its here-string's file goes$/],
    ["the script run without pipefail", "-euo pipefail \"$1\"", "-eu \"$1\"", /^its second stage does not close fd 3 and exec the script last$/, GATE_STAGE_SCRIPT],
    ["fd 3 left open", "\nexec 3<&-\n", "\n", /^its second stage does not close fd 3 and exec the script last$/, GATE_STAGE_SCRIPT],
    ["the second stage's locale dropped", "\nLC_ALL=C\n", "\n", /^its second stage does not set its own locale$/, GATE_STAGE_SCRIPT],
  ]) {
    assert.equal(texts[f].split(from).length, 2, `${f} no longer holds ${from} once`);
    const p = { ...texts, [f]: texts[f].replace(from, () => to) };
    const found = gateShellScriptProblems(p[GATE_SHELL_SCRIPT], p[GATE_STAGE_SCRIPT]);
    assert.ok(found.length === 1 && message.test(found[0]), `${f} with ${what}: the rule says ${JSON.stringify(found)}, not ${message} alone`);
  }

  // What runs after the change's code, outside the sandbox: each line named, with its reason.
  assert.deepEqual(afterCodeProblems(gateJobs), []);
  for (const { lines, jobs: keys, why } of NO_CHANGE_CODE) assert.ok(lines.length > 0 && keys.length > 0 && why.length > 0);
  // A line that runs none of the change's code names no script a change may touch without its owner:
  // in the line, in the package.json script or the shell file it runs, or among what its modules
  // import. Every file they name has an owner, whatever its name, but the text of READ_AS_TEXT.
  const unowned = (line) => {
    const named = [...repoPaths([line, ...scriptTexts({}, { steps: [{ run: line }] })])];
    return named.filter((w) => !READ_AS_TEXT.some((t) => t.test(w)) && !GATE_FILES.some((p) => owns(p, w))).sort();
  };
  for (const { lines } of NO_CHANGE_CODE) for (const line of lines) assert.deepEqual(unowned(line), [], `NO_CHANGE_CODE names ${line}, which names a file with no owner`);
  for (const line of ["node site/build.mjs --out x", 'A="a # b" node site/build.mjs']) assert.deepEqual(unowned(line), ["site/build.mjs", "site/check.mjs", "site/markdown.mjs"], line);
  // A file of any other kind, in the line or in a script it runs, and a name in other capitals.
  for (const [line, file] of [
    ["node .github/scripts/commits.mjs LICENSE-MIT", "LICENSE-MIT"],
    ["cat perf/README.md LICENSE-APACHE", "LICENSE-APACHE"],
    ["bash compiler/mente-cli/tests/debuggers/CHECK.sh", "compiler/mente-cli/tests/debuggers/check.sh"],
    ["NODE=x node Site/Check.mjs", "site/check.mjs"],
  ]) assert.ok(unowned(line).includes(file), `${line}: ${JSON.stringify(unowned(line))}`);
  for (const t of READ_AS_TEXT) assert.ok([...tracked()].some((f) => t.test(f) && !GATE_FILES.some((p) => owns(p, f))), `READ_AS_TEXT: ${t} matches no file without an owner`);
  // Every shell file a gate job's line names, or a file of STEP_SHELLS in turn, is read as a step's
  // script, or stands apart with why, whatever starts it.
  const named = (run, textOf) => stepScripts(run, textOf).flatMap(({ text }) => namedShells(text));
  const listed = [...STEP_SHELLS, ...SHELLS_APART.keys()];
  const shells = new Set(gateJobs.flatMap(({ lines }) => lines.flatMap((l) => named(l.line))));
  assert.deepEqual([...shells].sort(), listed.toSorted(), "STEP_SHELLS and SHELLS_APART list exactly the shell files the lines of the jobs under GATE_SHELL name");
  // Whether an entry is still named is asked of the code alone: planted, a name in a comment after
  // code, in a line or in a file a line runs, counts as named above and keeps no entry alive here.
  const still = (run, textOf = read) => named(outsideComments(run), (f) => (isShellFile(f) ? outsideComments(textOf(f)) : textOf(f)));
  const alive = new Set(gateJobs.flatMap(({ lines }) => lines.flatMap((l) => still(l.line))));
  assert.deepEqual(listed.filter((f) => !alive.has(f)), [], "STEP_SHELLS and SHELLS_APART name a shell file no line of the jobs under GATE_SHELL names outside a comment");
  const OVERFLOW = ".github/scripts/overflow-proof.sh";
  for (const comment of [`true # ${OVERFLOW}`, `true;# ${OVERFLOW}`, `true\t#${OVERFLOW}`, `echo "$#" # ${OVERFLOW}`]) {
    assert.deepEqual([named(comment), still(comment)], [[OVERFLOW], []], comment);
    const inFile = (f) => (f === STEP_SHELLS[0] ? `${comment}\n` : read(f));
    assert.deepEqual([named(`bash ${STEP_SHELLS[0]}`, inFile), still(`bash ${STEP_SHELLS[0]}`, inFile)], [[STEP_SHELLS[0], OVERFLOW], [STEP_SHELLS[0]]], comment);
  }
  assert.deepEqual(still(`echo "$#"; bash ${OVERFLOW} a#b`), [OVERFLOW]);
  const unlisted = (s, textOf) => named(s.run, textOf).filter((f) => !listed.includes(f));
  for (const start of ["bash", "sh", "bash -e", "env A=1 bash", "timeout 5m /usr/bin/bash", "A=1 bash", ".", "exec", "cat"]) {
    refusedWherever(unlisted, `${start} .github/scripts/memory-guard.sh ran`, /^\.github\/scripts\/memory-guard\.sh$/);
  }
  refusedWherever(unlisted, "cd .github/scripts && bash ./memory-guard.sh", /^\.github\/scripts\/memory-guard\.sh$/);
  refusedWherever(unlisted, 'bash "$GITHUB_WORKSPACE/.github/scripts/memory-guard.sh"', /^\.github\/scripts\/memory-guard\.sh$/);
  for (const name of [".github/scripts/Memory-Guard.sh", ".GITHUB/scripts/memory-guard.sh", "./MEMORY-GUARD.SH"]) refusedWherever(unlisted, `bash ${name}`, /^\.github\/scripts\/memory-guard\.sh$/);
  for (const start of ['A="a # b" bash', 'env "A=a # b" bash', 'echo "a # b"; bash', "x # sh"]) {
    refusedWherever(unlisted, `${start} .github/scripts/memory-guard.sh`, /^\.github\/scripts\/memory-guard\.sh$/);
  }
  assert.deepEqual(namedShells("# bash .github/scripts/memory-guard.sh\n  # sh memory-guard.sh\n"), []);
  // git's hooks are named in lint-sh.sh's line for shellcheck alone, so no step starts one.
  const LINT_SH = ".github/scripts/lint-sh.sh";
  const HOOKS_READ = `\n"$RUNNER_TEMP/lint/shellcheck" --norc --shell=sh -x -- ${HOOKS.join(" ")}\n`;
  const hooks = (s, textOf) =>
    stepScripts(s.run, textOf).flatMap(({ file, text }) => namedShells(file === LINT_SH ? text.replace(HOOKS_READ, "\n") : text)).filter((f) => HOOKS.includes(f));
  for (const { key, lines } of gateJobs) for (const { line } of lines) assert.deepEqual(hooks({ run: line }), [], `${key}: ${line} names a hook of git's`);
  for (const f of HOOKS) refusedWherever(hooks, `sh ${f}`, /^tools\/(gate-entries\/hooks|git-hooks)\/pre-push$/);
  const TIER1 = "ci.yml#tier1-latency";
  const BENCH = "ci.yml#bench";
  const planted = (key, change) => gateJobs.map((j) => (j.key === key ? { ...j, lines: change(j.lines.map(plain)).map(asEntry) } : j));
  const without = (map, prefix) => new Map([...map].filter(([k]) => !k.startsWith(prefix)));
  for (const [what, list, noChange, after, message] of [
    ["a new line of the change's code", planted(TIER1, (l) => [...l, "cargo test"]), NO_CHANGE_CODE, AFTER_CHANGE_CODE, /^ci\.yml#tier1-latency@ubuntu-24\.04: cargo test runs after the change's code, and/],
    ["a line of the owner's after the change's code", planted(BENCH, (l) => [...l.filter((x) => !x.includes("bench-base.sh")), "bash .github/scripts/bench-base.sh"]), NO_CHANGE_CODE, AFTER_CHANGE_CODE, /^ci\.yml#bench@ubuntu-24\.04: bash \.github\/scripts\/bench-base\.sh runs after/],
    ["an entry of AFTER_CHANGE_CODE left out", gateJobs, NO_CHANGE_CODE, without(AFTER_CHANGE_CODE, TIER1), /^ci\.yml#tier1-latency@ubuntu-24\.04: MENTE_BENCH_ENFORCE=1 .* runs after/],
    ["an entry for a runner the job lacks", gateJobs, NO_CHANGE_CODE, new Map([...AFTER_CHANGE_CODE, [`${TIER1}@windows-2025: cargo test`, "x"]]), /^AFTER_CHANGE_CODE names ci\.yml#tier1-latency@windows-2025: cargo test, which is no line/],
    ["an entry of NO_CHANGE_CODE no job uses", gateJobs, [...NO_CHANGE_CODE, { lines: ["true"], jobs: [KEY], why: "x" }], AFTER_CHANGE_CODE, /^NO_CHANGE_CODE names commits\.yml#commits: true, which is no line/],
    ["an entry for a leg the sandbox covers", gateJobs, NO_CHANGE_CODE, new Map([...AFTER_CHANGE_CODE, [`${PATHS}@ubuntu-24.04: ${RAN}`, "x"]]), /^AFTER_CHANGE_CODE names ci\.yml#execution-paths@ubuntu-24\.04: .* ran, which is no line/],
    ["a line after the debuggers' own", planted(DEBUGGERS, (l) => [...l, { runner: "windows-2025", line: "true" }]), NO_CHANGE_CODE, AFTER_CHANGE_CODE, /^ci\.yml#debuggers@windows-2025: true runs after/],
    ["an entry of NO_CHANGE_CODE for a runner its line does not name", gateJobs, [...NO_CHANGE_CODE, { lines: ["cargo fmt --all --check"], jobs: [RUST], why: "x" }], AFTER_CHANGE_CODE, /^NO_CHANGE_CODE names ci\.yml#rust: cargo fmt --all --check, which is no line/],
    ["a line named for another job alone", planted(DOCS, (l) => [...l, "node .github/scripts/commits.mjs", "true"]), NO_CHANGE_CODE, AFTER_CHANGE_CODE, /^ci\.yml#docs@ubuntu-24\.04: true runs after/],
  ]) {
    const found = afterCodeProblems(list, noChange, after);
    assert.ok(found.length === 1 && message.test(found[0]), `${what}: the rule says ${JSON.stringify(found)}, not ${message} alone`);
  }
  // On a sandboxed leg a line NO_CHANGE_CODE does not name is one the sandbox takes, after its check, or
  // is refused on each of the two Linux legs; and on Windows every line after the first has its entry.
  const [limits, env] = SANDBOX_SOURCES;
  const taken = ["cargo test --locked", "cargo run --locked --bin mn -- spec", "timeout 15m cargo test -- --ignored x", "bash .github/scripts/overflow-proof.sh"].flatMap((c) => [`${limits}; ${c}`, `${env}; ${c}`]);
  for (const line of [...taken, `${limits}; cargo-nextest nextest run --locked`]) assert.ok(runsInSandbox(line, PATHS), `the sandbox does not take ${line}`);
  const refused = [
    ...["cargo test", "node tools/x.mjs", "true", `${env}; cargo-nextest nextest run --locked`, `${limits}; ${env}; cargo test`],
    ...[
      ...["./target/debug/mn spec", "cargo t --locked", "cargo --config x.toml test", "env -u CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER cargo run --bin mn", "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER= cargo test"],
      ...["node tools/x.mjs", "cargo test || true", "cargo test $(node x.mjs)", "cargo test `node x.mjs`", "cargo test <(node x.mjs)", "cargo test >(node x.mjs)", "cargo test | node x.mjs", "cargo test & node x.mjs", "cargo test; node x.mjs", "true"],
    ].map((c) => `${limits}; ${c}`),
  ];
  for (const line of refused) {
    assert.ok(!runsInSandbox(line, PATHS), `the sandbox takes ${line}`);
    const at = (place) => afterCodeProblems(planted(PATHS, (l) => l.toSpliced(place(l), 0, line)));
    const linux = (what) => new RegExp(`^ci\\.yml#execution-paths@ubuntu-24\\.04(-arm)?: .* is ${what}, and NO_CHANGE_CODE does not name it$`);
    assert.equal(at((l) => l.length).filter((p) => linux("no line the sandbox takes").test(p)).length, 2, line);
    assert.equal(at((l) => l.indexOf(SETUP)).filter((p) => linux("before the sandbox's check").test(p)).length, 2, line);
  }
  for (const line of taken) {
    const before = afterCodeProblems(planted(PATHS, (l) => l.toSpliced(l.indexOf(CHECK), 0, line)));
    assert.equal(before.filter((p) => / is before the sandbox's check, and/.test(p)).length, 2, line);
  }
  const later = afterCodeProblems(planted(PATHS, (l) => [...l, `${env}; cargo test --locked`]));
  assert.ok(later.length === 1 && /^ci\.yml#execution-paths@windows-2025: .* runs after the change's code, and/.test(later[0]), JSON.stringify(later));
  // An entry gives a line of the owner's its place after the change's code.
  const late = "bash .github/scripts/no-leaked-secret.sh";
  const lateDocs = planted(DOCS, (l) => [...l.filter((x) => x !== late), "cargo test", late]);
  assert.equal(afterCodeProblems(lateDocs).length, 1);
  assert.deepEqual(afterCodeProblems(lateDocs, NO_CHANGE_CODE, new Map([...AFTER_CHANGE_CODE, [`${DOCS}@ubuntu-24.04: ${late}`, "x"]])), []);
});

check("every required check is one job that runs on every pull request and in the merge queue", () => {
  const jobs = allJobs();
  let aggregates = 0;
  for (const name of requiredChecks()) {
    const producers = jobs.filter((j) => j.names.includes(name));
    assert.equal(producers.length, 1, `"${name}" of ${REQUIRED_FILE} is the name of ${producers.length} jobs, not one`);
    const { file, doc, id, job } = producers[0];
    const where = `"${name}" (${file}, job ${id})`;
    const on = triggers(doc);
    for (const event of ["pull_request", "merge_group"]) {
      assert.ok(event in on, `${where}: the workflow does not run on ${event}`);
      const filter = on[event] ?? {};
      for (const key of ["paths", "paths-ignore", "branches", "branches-ignore"]) {
        assert.ok(!(key in filter), `${where}: its ${event} trigger has ${key}:, so a run it skips never reports`);
      }
    }
    const types = on.pull_request?.types;
    if (types) {
      for (const t of ["opened", "synchronize", "reopened"]) assert.ok(types.includes(t), `${where}: its pull_request trigger leaves out ${t}`);
    }
    assert.ok(!("continue-on-error" in job), `${where}: a required job may not continue on error`);
    // A required job with needs: is skipped, and so passes, when a job it needs fails, unless it is
    // an aggregate of its workflow.
    if ("needs" in job) {
      assert.deepEqual(aggregateProblems(`${file}#${id}`, doc, job), [], `${where}: a required job with needs: is no aggregate`);
      aggregates++;
    } else if ("if" in job) assert.equal(normalize(job.if), REQUIRED_JOB_IF, `${where}: a job-level if: could skip it`);
  }
  assert.ok(aggregates > 0, "the policy reads no aggregate, though Mutants in the diff is one");
  // Every job an aggregate needs: no continue-on-error, and its condition the one the policy holds.
  const named = new Set(jobs.filter((j) => j.names.some((n) => requiredChecks().includes(n))).map((j) => `${j.file}#${j.id}`));
  for (const { file, id, job } of requiredJobs().filter((j) => !named.has(`${j.file}#${j.id}`))) assert.deepEqual(partProblems(`${file}#${id}`, job), []);
  // Planted, against the class "a required check that can pass unseen": the aggregate of Mutants
  // with !cancelled(), with no condition, missing a need, with a checkout, as an action, with a
  // matrix, reading a value from elsewhere, and leaving a need's result unread.
  const mutants = workflows().find((w) => w.file === "mutants.yml").doc;
  const aggregate = mutants.jobs.aggregate;
  const step = steps(aggregate)[0];
  assert.deepEqual(aggregateProblems("mutants.yml#aggregate", mutants, aggregate), []);
  for (const [what, job] of [
    ["!cancelled()", { ...aggregate, if: "${{ !cancelled() }}" }],
    ["no condition", Object.fromEntries(Object.entries(aggregate).filter(([k]) => k !== "if"))],
    ["a need left out", { ...aggregate, needs: ["shard"] }],
    ["a checkout", { ...aggregate, steps: [{ uses: "actions/checkout@x" }, step] }],
    ["an action as its step", { ...aggregate, steps: [{ ...step, uses: "actions/github-script@x" }] }],
    ["a matrix", { ...aggregate, strategy: { matrix: { k: [0] } } }],
    ["a value from elsewhere", { ...aggregate, steps: [{ ...step, env: { ...step.env, PLAN: "${{ vars.PLAN }}" } }] }],
    ["a need's result unread", { ...aggregate, steps: [{ ...step, env: Object.fromEntries(Object.entries(step.env).filter(([, v]) => v !== "${{ needs.shard.result }}")) }] }],
  ]) {
    assert.ok(aggregateProblems("mutants.yml#aggregate", mutants, job).length > 0, `an aggregate with ${what} passes`);
  }
  // The review of 560ccd9's plants: the plan's outputs written into the workflow, or bound to a
  // step it does not hold or to another key; the shards continuing on error, or under another
  // condition or none.
  const plan = mutants.jobs.plan;
  for (const [what, outputs] of [
    ["its reason and count written in", { ...plan.outputs, reason: "no-mutants", count: "0" }],
    ["its watch's decision written in", { ...plan.outputs, run: "false" }],
    ["an output of a step it does not hold", { ...plan.outputs, count: "${{ steps.gone.outputs.count }}" }],
    ["an output of another key", { ...plan.outputs, count: "${{ steps.plan.outputs.needed }}" }],
  ]) {
    const planted = { ...mutants, jobs: { ...mutants.jobs, plan: { ...plan, outputs } } };
    assert.ok(aggregateProblems("mutants.yml#aggregate", planted, aggregate).length > 0, `a plan with ${what} passes`);
  }
  const shard = mutants.jobs.shard;
  assert.deepEqual(partProblems("mutants.yml#shard", shard), []);
  assert.deepEqual(partProblems("mutants.yml#plan", plan), []);
  for (const [what, key, job] of [
    ["continue-on-error", "mutants.yml#shard", { ...shard, "continue-on-error": true }],
    ["continue-on-error on the plan", "mutants.yml#plan", { ...plan, "continue-on-error": true }],
    ["another condition", "mutants.yml#shard", { ...shard, if: "needs.plan.outputs.run == 'true'" }],
    ["no condition", "mutants.yml#shard", Object.fromEntries(Object.entries(shard).filter(([k]) => k !== "if"))],
    ["a condition where none is held", "mutants.yml#plan", { ...plan, if: "false" }],
  ]) {
    assert.ok(partProblems(key, job).length > 0, `a job an aggregate needs with ${what} passes`);
  }
});

/// Why a step of the required job `id` of `file` could let it pass without checking. What it reads of
/// STEP_CONDITIONS and CONTINUE_ON_ERROR it adds to `used`.
function passingProblems(file, id, job, used = new Set()) {
  const found = [];
  // In a job under GATE_SHELL each step's role says when it runs, whatever the job's kind.
  const roles = GATE_SHELL_JOBS.has(`${file}#${id}`) ? stepRoles(`${file}#${id}`, job) : null;
  const watched = roles === null && hasWatch(job);
  for (const [k, s] of steps(job).entries()) {
    const where = stepKey(file, id, s);
    const work = stepWork(file, id, s);
    if (roles !== null && roles[k].role === null) found.push(`${where}: ${roles[k].why}`);
    if ("continue-on-error" in s) {
      if (CONTINUE_ON_ERROR.has(work)) used.add(work);
      else found.push(`${where}: continue-on-error on a step of a required job, which CONTINUE_ON_ERROR does not name as ${work}`);
    }
    if (roles !== null && roles[k].role !== "os-line") continue;
    if (/^(\.\/|docker:\/\/)/.test(String(s.uses ?? ""))) found.push(`${where}: a required job runs ${s.uses}, whose steps the policy cannot read`);
    if (watched && k <= 1) continue;
    if (watched) {
      const forms = [...WATCH_FORMS, ...(isReport(file, id, s) ? REPORT_FORMS : [])];
      if (!forms.includes(normalize(s.if ?? ""))) found.push(`${where}: if: ${s.if ?? "(none)"} is not ${forms.join(" or ")}`);
    } else if ("if" in s) {
      if (normalize(s.if) === STEP_CONDITIONS.get(work)) used.add(work);
      else found.push(`${where}: if: ${s.if} could skip a step of a required job, which STEP_CONDITIONS does not name so as ${work}`);
    }
  }
  return found;
}

check("no step of a required job can let it pass without checking", () => {
  const used = new Set();
  for (const { file, id, job } of requiredJobs()) assert.deepEqual(passingProblems(file, id, job, used), []);
  assert.deepEqual([...STEP_CONDITIONS.keys(), ...CONTINUE_ON_ERROR.keys()].filter((k) => !used.has(k)), [], "STEP_CONDITIONS or CONTINUE_ON_ERROR names a step that is not there, or needs it no more");
  // Planted: a check that takes the name of a step a list names, and with it what the list lets that
  // step do.
  for (const [key, taken, check, change, message] of [
    ["ci.yml#rust", "rustfmt", "The tests, as nextest lists them", { if: "matrix.os == 'ubuntu-24.04'" }, /could skip a step of a required job/],
    ["perf.yml#kernels", "Install perf and let it count", "Test the measuring script", { "continue-on-error": true }, /continue-on-error on a step of a required job/],
    ...REPORT_FORMS.flatMap((form) => ["The conformance suite on the three paths", "Enough of them compared"].map((s) => ["generated.yml#paths", "Summary", s, { if: form }, /its if: .* is not steps\.watch/])),
  ]) {
    const [file, id] = key.split("#");
    const { job } = requiredJobs().find((j) => j.file === file && j.id === id);
    const at = steps(job).findIndex((s) => s.name === check);
    assert.ok(at >= 0 && steps(job).some((s) => s.name === taken), `${key} has no step ${check} or ${taken}`);
    const planted = { ...job, steps: steps(job).with(at, { ...steps(job)[at], ...change, name: taken }) };
    const found = passingProblems(file, id, planted);
    assert.ok(found.length === 1 && message.test(found[0]), `${key}: ${check} named ${taken}, with ${JSON.stringify(change)}: ${JSON.stringify(found)}`);
  }
});

// --------------------------------------------------------------------- milestones and their gates

/// The milestones of a ROADMAP.md: `### M<id>: ...` sections, each done when it has items and
/// every one is checked.
export function milestones(roadmap) {
  const out = new Map();
  let current = null;
  for (const line of roadmap.split(/\r?\n/)) {
    const heading = /^### (M\d+[a-z]?):/.exec(line);
    if (heading) {
      current = { id: heading[1], done: 0, open: 0 };
      out.set(current.id, current);
      continue;
    }
    if (/^#{1,3} /.test(line)) current = null;
    if (!current) continue;
    if (/^\s*- \[x\]/i.test(line)) current.done++;
    else if (/^\s*- \[ \]/.test(line)) current.open++;
  }
  return out;
}

const finished = (m) => m.done > 0 && m.open === 0;

/// The milestones done in `baseRoadmap` that have no tag: a pull request that finishes a milestone
/// passes, and the next one fails until the tag is set on that merge (milestone-tags).
export function untagged(baseRoadmap, tags) {
  return [...milestones(baseRoadmap).values()].filter(finished).map((m) => m.id).filter((id) => !tags.has(id.toLowerCase()));
}

check("every milestone done on the base has its tag", () => {
  assert.ok(milestones(read("ROADMAP.md")).size >= 10, "ROADMAP.md lists fewer milestones than stage 1 has");
  // The base, its ROADMAP.md and the tags, as the collector found them.
  const base = FACTS.base;
  assert.deepEqual(untagged(FACTS.baseRoadmap, new Set(FACTS.tags)), [], `milestones done on ${base} have no tag (milestone-tags)`);
  const open = "### M1: a\n- [x] one\n### M2: b\n- [x] two\n- [ ] three\n";
  const closed = open.replace("- [ ] three", "- [x] three");
  assert.deepEqual(untagged(open, new Set(["m1"])), [], "the pull request that closes M2 passes");
  assert.deepEqual(untagged(closed, new Set(["m1"])), ["M2"], "the next one fails until m2 is tagged");
});

/// The checks that run each instrument of the quality table in docs/design-brief.md section 7.7,
/// by the start of its row. A row with no entry here fails the test once its milestone is done.
const RUST = ["Rust (x86-64 Linux)", "Rust (x86-64 Windows)", "Rust (AArch64 Linux)"];
const GENERATED = ["Generated programs (x86-64 Linux)", "Generated programs (x86-64 Windows)", "Generated programs (AArch64 Linux)"];
export const INSTRUMENT_CHECKS = [
  ["A conformance suite", RUST],
  ["An error-code catalogue", RUST],
  ["Three execution paths", [...RUST, ...GENERATED, "Execution paths (x86-64 Linux)", "Execution paths (x86-64 Windows)", "Execution paths (AArch64 Linux)"]],
  ["A generator of well-typed programs", [...GENERATED, "Fuzz"]],
  ["Soundness by execution", [...GENERATED, "Tier 1 against Z3"]],
  ["Mutation testing at two levels", ["Mutants in the diff", "MIR mutation gate with the agent programs", ...RUST]],
  ["A CI matrix", RUST],
  ["Latency, performance and hardware-counter benchmarks", ["Projection benchmark", "Tier-1 latency", "Tight-loop kernels (x86-64 Linux)", "Tight-loop kernels (AArch64 Linux)"]],
  ["The agent benchmark", ["Documentation", "Fixtures in Rust and Odin"]],
  ["Rust hygiene", RUST],
];

check("every instrument scheduled for a finished milestone is a required check", () => {
  const brief = read("docs/design-brief.md");
  const start = brief.indexOf("| Instrument | What it catches | Active from |");
  assert.ok(start >= 0, "the quality table of docs/design-brief.md section 7.7 is gone");
  const lines = brief.slice(start).split(/\r?\n/).slice(2);
  const end = lines.findIndex((l) => !l.startsWith("|"));
  const rows = lines.slice(0, end < 0 ? lines.length : end).map((l) => l.split(" | ").map((c) => c.replace(/^\|\s*|\s*\|$/g, "")));
  assert.ok(rows.length >= 8, "the quality table has fewer rows than it did");
  const all = milestones(read("ROADMAP.md"));
  const isDone = (id) => {
    const parts = [...all.values()].filter((m) => m.id === id || (m.id.startsWith(id) && /^[a-z]$/.test(m.id.slice(id.length))));
    return parts.length > 0 && parts.every(finished);
  };
  const required = new Set(requiredChecks());
  let due = 0;
  for (const row of rows) {
    const instrument = row[0];
    const named = [...row[row.length - 1].matchAll(/\bM\d+[a-z]?\b/g)].map((m) => m[0]);
    assert.ok(named.length > 0, `the row "${instrument.slice(0, 40)}" names no milestone`);
    if (!named.some(isDone)) continue;
    due++;
    const entry = INSTRUMENT_CHECKS.find(([prefix]) => instrument.startsWith(prefix));
    assert.ok(entry, `"${instrument.slice(0, 60)}" is active from a finished milestone, and no required check is named for it here`);
    for (const check of entry[1]) assert.ok(required.has(check), `"${check}", which runs "${entry[0]}", is not in ${REQUIRED_FILE}`);
  }
  assert.ok(due > 0, "no instrument is due, though milestones are done");
});
