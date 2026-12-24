// Page B of the gate classes' design: every run step of a gate job is its declared line, run by
// GATE_SHELL in an environment built from a list. The jobs come under it one set at a time, as
// GATE_SHELL_JOBS lists them; the register's entry `gate-shell-every-gate-job` holds the step that
// replaces the list with every gate job.
import { ALLOWED_FILE, ALLOWED_LINE, ENV_NAMES, GATE_ENV_NAMES, GATE_LINE, HOP_SETS, NODE_LINE, PASSED_FAMILIES, SHELL_SETS, STEP_ENV_FILE, STEP_LINE, STEP_NAME, STEP_OWN, STEP_OWN_FAMILY, STEP_VARIES, envFile, isStepOwn, parseAllowed, parseEnvFile, parseStepEnv, runnerPlatform } from "../lib/tool-env.mjs";
import { read } from "./repo.mjs";
import { BOUND, CHECK, RAN, RECORD, SANDBOX_SOURCES, SETUP, VERIFY, runnersOf, runsCode, runsCodeUnread } from "./sandbox.mjs";
import { REPORT_FORMS, REPORT_STEPS, WATCH_FORMS, hasWatch, isPlain, normalize, stepWork, steps } from "./workflows.mjs";

/// The script every run step of a job under the rule runs in, and its second stage, which it alone
/// starts.
export const GATE_SHELL_SCRIPT = ".github/scripts/gate-shell.sh";
export const GATE_STAGE_SCRIPT = ".github/scripts/gate-stage.sh";
/// The shell of a job under the rule, its job's `defaults.run.shell` exactly, on a Linux runner:
/// `-p` keeps the outer bash from reading BASH_ENV, imported functions and the option variables.
export const GATE_SHELL = `/usr/bin/bash --noprofile --norc -p ${GATE_SHELL_SCRIPT} {0}`;
/// The same on a Windows runner: Git's bash, by the short name of its directory, since the runner
/// splits a shell's text at its first blank.
export const GATE_SHELL_WINDOWS = `C:\\PROGRA~1\\Git\\bin\\bash.exe --noprofile --norc -p ${GATE_SHELL_SCRIPT} {0}`;
const GATE_SHELLS = new Map([
  ["Linux", GATE_SHELL],
  ["Windows", GATE_SHELL_WINDOWS],
]);
/// The one expression a job's default shell may be, in a job under the rule that runs on more than one
/// OS: the runner reads it from the leg's entry of the matrix, whose every value runsGateShell holds.
export const MATRIX_SHELL = "${{ matrix.gate-shell }}";
/// The one `runs-on:` of such a job.
export const MATRIX_RUNNER = "${{ matrix.os }}";
/// Whether each leg of `job` runs its steps in the gate shell of its own OS, by the job's
/// `defaults.run.shell`: GATE_SHELL on Linux runners alone; or MATRIX_SHELL, where the matrix is a
/// literal `include` alone and each entry names its runner and that OS's shell. A platform
/// runnerPlatform does not know has none.
export function runsGateShell(job) {
  const shell = job.defaults?.run?.shell;
  const os = (runner) => (typeof runner === "string" ? runnerPlatform(runner)?.[0] : undefined);
  if (shell === GATE_SHELL) return (runnersOf(job) ?? [null]).every((r) => os(r) === "Linux");
  if (shell !== MATRIX_SHELL || job["runs-on"] !== MATRIX_RUNNER) return false;
  const matrix = job.strategy?.matrix;
  if (!isPlain(matrix) || Object.keys(matrix).join() !== "include" || !Array.isArray(matrix.include) || matrix.include.length === 0) return false;
  return matrix.include.every((leg) => isPlain(leg) && GATE_SHELLS.has(os(leg.os)) && leg["gate-shell"] === GATE_SHELLS.get(os(leg.os)));
}
/// The commands with variables before them and a pipe after them that a job's line may hold, by job, each
/// the text its three parts make and the command alone. The variables are the comparison's own
/// (compiler/mente-cli/src/mir_run/differential.rs), which gives a name it does not know no meaning, so
/// that each stands here with its value, for its one test, and the output goes to its one file.
const comparison = (variables, test, output) => {
  const command = `timeout 15m cargo test --release --locked -p mente-cli -- --ignored --nocapture --exact mir_run::differential::tests::${test}`;
  return [`${variables} ${command} 2>&1 | tee "$RUNNER_TEMP/${output}"`, command];
};
export const TEST_FORMS = new Map([
  [
    "generated.yml#paths",
    new Map([
      comparison('MENTE_GEN_FIRST_SEED=0 MENTE_GEN_PROGRAMS="$GATE_IN_PROGRAMS" MENTE_GEN_SHOW=50', "generated_programs_run_alike_on_the_three_paths", "generated.txt"),
      comparison("MENTE_GEN_CALLS=64 MENTE_GEN_EXHAUSTIVE=4096 MENTE_GEN_SHOW=50", "conformance_programs_run_alike_on_the_three_paths", "conformance.txt"),
    ]),
  ],
]);
/// A declared line of the job `key` as its two parts: `prefix`, the one of SANDBOX_SOURCES it starts with,
/// or null, and `command`, what follows it, without the variables and the pipe where the whole of it is a
/// form of TEST_FORMS. A second prefix stays in the command, which is then a list, and so does all of
/// a text that is no form whole.
export function gateCommand(line, key) {
  const prefix = SANDBOX_SOURCES.find((s) => line.startsWith(`${s}; `)) ?? null;
  const command = prefix === null ? line : line.slice(prefix.length + 2);
  return { prefix, command: (prefix === null ? undefined : TEST_FORMS.get(key)?.get(command)) ?? command };
}
/// Whether a step's `if:` holds on the leg of `runner`: `matrix.os == '<runner>'` or
/// `runner.os == '<OS>'` exactly, or null for any other text, which could be false on every leg.
export function conditionHolds(condition, runner) {
  const m = /^(?:matrix\.os == '([\w.-]+)'|runner\.os == '(Linux|Windows)')$/.exec(normalize(condition));
  if (!m) return null;
  return m[1] !== undefined ? m[1] === runner : runnerPlatform(runner)?.[0] === m[2];
}
/// The lines of `entries`, a job's declared ones ({ runner, line }, `runner` null for every leg), that
/// run on the leg of `runner`, in order.
export const legLines = (entries, runner) => entries.filter((e) => e.runner === null || e.runner === runner);
/// The first run step of every job under the rule: it holds the environment the shell built, and
/// the chain of processes that built it, before any other line runs.
export const GATE_ENV_LINE = "node .github/scripts/gate-env.mjs";
/// The line of a watched job that decides whether the rest runs, and the one id a step may have.
export const watchLine = (file) => `node .github/scripts/watch.mjs ${file}`;
const WATCH_ID = "watch";
const UPLOAD_NAME = "actions/upload-artifact";
/// Each step of the gate job `key` with its one role, null where it has none, the `runners` it runs on,
/// and why it has no role. The one reading of a gate job's steps: a rule that asks which steps run,
/// where, or under what condition asks it here, and refuses a step with no role. One rule still reads
/// them itself, beforeToolchainProblems of toolchain.mjs, for the steps up to the toolchain's.
///
/// - `checkout`, the first step, and `setup-node`, the second: no condition.
/// - `gate-env`, GATE_ENV_LINE, the first run step; and in a job with a watch `watch`, watchLine, the
///   second, whose id is WATCH_ID: no condition.
/// - A later run step: in a job with a watch `watched`, under one of WATCH_FORMS, or `report`, a step of
///   REPORT_STEPS under one of REPORT_FORMS; in any other job `line`, with no condition, or `os-line`,
///   under one conditionHolds reads, true on some of the job's runners and not on others.
/// - `upload`, the last step, after a run step: under one of REPORT_FORMS in a job with a watch, and
///   with no condition in another.
///
/// No other step has an id, so that a condition can read the watch's output alone.
export function stepRoles(key, job) {
  if (!GATE_SHELL_JOBS.has(key)) throw new Error(`${key} is no job under GATE_SHELL`);
  const [file, id] = key.split("#");
  const all = steps(job);
  const watched = hasWatch(job);
  const runners = [...new Set(runnersOf(job) ?? [])];
  let runs = 0;
  return all.map((s, k) => {
    const none = (why) => ({ s, role: null, on: [], why });
    const placed = (role, on = runners) => ({ s, role, on, why: null });
    const action = String(s.uses ?? "").split("@")[0];
    const condition = "if" in s ? normalize(s.if) : null;
    if (!("run" in s)) {
      if (action === UPLOAD_NAME) {
        if (runs === 0) return none("it stands before every run step");
        if (k !== all.length - 1) return none("it is not the job's last step");
        if (watched ? REPORT_FORMS.includes(condition) : condition === null) return placed("upload");
        return none(`its if: ${s.if ?? "(none)"} is not ${watched ? REPORT_FORMS.join(" or ") : "left out, in a job with no watch"}`);
      }
      const role = [["actions/checkout", "checkout"], ["actions/setup-node", "setup-node"]][k];
      if (runs > 0) return none("it stands after a run step");
      if (role?.[0] !== action) return none("it is none of the actions in their places, the checkout first and setup-node second");
      return condition === null ? placed(role[1]) : none("it has a condition");
    }
    const n = runs++;
    const text = typeof s.run === "string" ? runText(s.run) : null;
    const fixed = n === 0 ? ["gate-env", GATE_ENV_LINE] : n === 1 && watched ? ["watch", watchLine(file)] : null;
    if (fixed !== null) {
      if (text !== fixed[1]) return none(`its ${n === 0 ? "first" : "second"} run step is ${JSON.stringify(text)}, not ${JSON.stringify(fixed[1])}`);
      if (condition !== null) return none("it has a condition");
      return (n === 1 ? s.id === WATCH_ID : !("id" in s)) ? placed(fixed[0]) : none(`its id is ${s.id}`);
    }
    if ("id" in s) return none("it has an id, which the watch alone may have");
    if (watched) {
      if (WATCH_FORMS.includes(condition)) return placed("watched");
      const report = REPORT_STEPS.has(stepWork(file, id, s));
      if (report && REPORT_FORMS.includes(condition)) return placed("report");
      return none(`its if: ${s.if ?? "(none)"} is not ${[...WATCH_FORMS, ...(report ? REPORT_FORMS : [])].join(" or ")}`);
    }
    if (condition === null) return placed("line");
    const on = runners.filter((r) => conditionHolds(s.if, r) === true);
    if (on.length > 0 && on.length < runners.length) return placed("os-line", on);
    return none(`its if: ${s.if} does not hold on some of the job's runners and not on others, as matrix.os == '<runner>' or runner.os == '<OS>' does`);
  });
}
/// The jobs under the rule, each with the pull request that put it there. That the list only grows,
/// and that no pull request loosens a job already in it, is held by review only.
export const GATE_SHELL_JOBS = new Map([
  ["commits.yml#commits", "B0: its one step, the Commits check"],
  ["ci.yml#tier1-latency", "B1a: the Tier-1 re-check protocol"],
  ["ci.yml#bench", "B1a: the projection protocol"],
  ["ci.yml#docs", "B1a: the policy, the documentation tools, and the tests of the harness and the local tools"],
  ["ci.yml#rust", "B1b: the workspace's tests, on each platform"],
  ["ci.yml#execution-paths", "B1b: the compiled paths against the reference interpreter, on each platform"],
  ["ci.yml#debuggers", "B1b: the debuggers over a compiled program, and the push guard's tests, on each platform"],
  ["generated.yml#paths", "B2a: generated programs and the conformance suite on the three paths, on each platform"],
  ["fuzz.yml#fuzz", "B2a: mn fuzz over the repository's programs"],
  ["mir-mutants.yml#gate", "B2a: the MIR mutation gate, with the agent programs"],
  ["pages.yml#build", "B2a: the documentation site and its link check"],
]);

// What a workflow with a job under the rule, the job and its steps may hold: closed sets, each job's
// its own, of what that job uses and no more, so that a key or an action the policy never
// considered (`container:`, an action that writes $GITHUB_ENV, `LD_PRELOAD` in an `env:`) is refused
// and not passed over (B-4), and what one job needs stays refused on every other. A pull request
// that brings a job under the rule writes the job's sets, with the plants of what they let in.
/// The keys of each workflow: neither `env` nor `defaults`, which would reach the job from outside it.
/// The policy's other rules judge what stands under each.
export const GATE_WORKFLOW_KEYS = new Map([
  ["commits.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
  ["ci.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
  ["generated.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
  ["fuzz.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
  ["mir-mutants.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
  ["pages.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
]);
/// Each job's keys; its `defaults` are its shell alone (runsGateShell).
export const GATE_JOB_KEYS = new Map([
  ["commits.yml#commits", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#tier1-latency", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#bench", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#docs", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#rust", new Set(["name", "strategy", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#execution-paths", new Set(["name", "strategy", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#debuggers", new Set(["name", "strategy", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["generated.yml#paths", new Set(["name", "strategy", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["fuzz.yml#fuzz", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["mir-mutants.yml#gate", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["pages.yml#build", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
]);
/// The keys of a job's run steps; what an `if:` or an `id:` may say, stepRoles holds.
export const GATE_RUN_KEYS = new Map([
  ["commits.yml#commits", new Set(["name", "env", "run"])],
  ["ci.yml#tier1-latency", new Set(["name", "run"])],
  ["ci.yml#bench", new Set(["name", "env", "run"])],
  ["ci.yml#docs", new Set(["name", "env", "run"])],
  ["ci.yml#rust", new Set(["name", "if", "env", "run"])],
  ["ci.yml#execution-paths", new Set(["name", "run"])],
  ["ci.yml#debuggers", new Set(["name", "if", "run"])],
  ["generated.yml#paths", new Set(["name", "id", "if", "env", "run"])],
  ["fuzz.yml#fuzz", new Set(["name", "id", "if", "run"])],
  ["mir-mutants.yml#gate", new Set(["name", "id", "if", "run"])],
  ["pages.yml#build", new Set(["name", "env", "run"])],
]);
/// The keys of a job's steps that use an action.
export const GATE_ACTION_KEYS = new Map([
  ["commits.yml#commits", new Set(["uses", "with"])],
  ["ci.yml#tier1-latency", new Set(["uses", "with"])],
  ["ci.yml#bench", new Set(["uses", "with"])],
  ["ci.yml#docs", new Set(["uses", "with"])],
  ["ci.yml#rust", new Set(["uses", "with"])],
  ["ci.yml#execution-paths", new Set(["uses", "with"])],
  ["ci.yml#debuggers", new Set(["uses", "with"])],
  ["generated.yml#paths", new Set(["uses", "with"])],
  ["fuzz.yml#fuzz", new Set(["uses", "if", "with"])],
  ["mir-mutants.yml#gate", new Set(["uses", "if", "with"])],
  ["pages.yml#build", new Set(["name", "uses", "with"])],
]);
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const SETUP_NODE = "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1";
const UPLOAD = `${UPLOAD_NAME}@cf430e030ddbb5b0abf93d22962f4752f3646cd9`;
const WHOLE_HISTORY = { with: { "fetch-depth": 0, "persist-credentials": false }, why: "the change's tree with its history, in the workspace itself, and no credential left in it" };
const TREE_ALONE = { with: { "persist-credentials": false }, why: "the change's tree, in the workspace itself, and no credential left in it" };
const ONE_NODE = {
  with: { "node-version": "24.22.1", "package-manager-cache": false },
  why: "the one node every job sets up, with no cache of its own; it writes its directory to $GITHUB_PATH, which the gate shell does not read",
};
/// The inputs of a job's upload, and why it may stand after the run steps.
const uploads = (inputs) => ({
  with: inputs,
  why: "the job's last step, so that no line runs in what it writes to $GITHUB_ENV; what the last line wrote there reaches it uncompared, and can change the artifact and none of the job's checks",
});
/// The actions a job's steps may use, each at its full commit with exactly the inputs it takes and the
/// reason it may stand where stepRoles places it: before the first run step, where it could write
/// $GITHUB_ENV, or as the job's last. No local action, whose code is the change's own. An action's
/// update changes its entry here.
export const GATE_ACTIONS = new Map([
  ["commits.yml#commits", new Map([[CHECKOUT, WHOLE_HISTORY]])],
  ["ci.yml#tier1-latency", new Map([[CHECKOUT, TREE_ALONE]])],
  ["ci.yml#bench", new Map([[CHECKOUT, WHOLE_HISTORY]])],
  [
    "ci.yml#docs",
    new Map([
      [CHECKOUT, WHOLE_HISTORY],
      [SETUP_NODE, ONE_NODE],
    ]),
  ],
  ...["ci.yml#rust", "ci.yml#execution-paths", "ci.yml#debuggers"].map((key) => [
    key,
    new Map([
      [CHECKOUT, TREE_ALONE],
      [SETUP_NODE, ONE_NODE],
    ]),
  ]),
  [
    "generated.yml#paths",
    new Map([
      [CHECKOUT, WHOLE_HISTORY],
      [SETUP_NODE, ONE_NODE],
    ]),
  ],
  [
    "fuzz.yml#fuzz",
    new Map([
      [CHECKOUT, WHOLE_HISTORY],
      [UPLOAD, uploads({ name: "fuzz-failures", path: "fuzz-out", "if-no-files-found": "ignore" })],
    ]),
  ],
  [
    "mir-mutants.yml#gate",
    new Map([
      [CHECKOUT, WHOLE_HISTORY],
      [UPLOAD, uploads({ name: "mir-mutants", path: "${{ runner.temp }}/gate.txt", "if-no-files-found": "ignore" })],
    ]),
  ],
  [
    "pages.yml#build",
    new Map([
      [CHECKOUT, TREE_ALONE],
      [SETUP_NODE, ONE_NODE],
      [UPLOAD, uploads({ name: "docs-site", path: "target/site/book", "retention-days": 14 })],
    ]),
  ],
]);
/// The names a run step maps in its `env:`, by the job and the step's line, each with its one value
/// and its reason: STEP_ENV_FILE, which gate-shell.sh reads too. An entry is a name a step may map
/// (isStepOwn): the shell would hold any other to what the job's first line was given. A value that
/// names the secrets context is refused, but for the one form that says whether a secret is there
/// (SECRET_IS_SET), whose value is true or false. A secret that comes under another name, such as a
/// step's output, is held by review only, and so is that no tool but the gate's own script the line
/// starts reads the family `GATE_IN_`.
export const GATE_STEP_ENV = parseStepEnv(read(STEP_ENV_FILE));
/// The one form in which a step's `env:` may name the secrets context: whether one secret is set.
const SECRET_IS_SET = /^\$\{\{ secrets\.[A-Z][A-Z0-9_]* != '' \}\}$/;
/// The values the pinned files must hold, each with the jobs whose every file holds it and its reason; no
/// other job's file pins the name. A list of the tools that read `CI` would miss a new reader.
export const REQUIRED_PINS = new Map([
  ["CI", { value: "true", jobs: [...GATE_SHELL_JOBS.keys()], why: "the harness and the tools read it, and refuse in CI what they let a laptop skip" }],
  ["RUSTFLAGS", { value: "-D warnings", jobs: ["ci.yml#rust"], why: "a warning of rustc fails the tests' build, which clippy's line, on one platform, would not see on the others" }],
  ["CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS", { value: "true", jobs: ["fuzz.yml#fuzz"], why: "the fuzzed mn checks its own assertions, so that a broken one is a crash the fuzzer sees" }],
]);

/// The tracked files a line of NO_CHANGE_CODE may name with no code owner: text the line reads and
/// nothing runs. Every other file it names, of any name or none, has an owner.
export const READ_AS_TEXT = [/\.md$/, /\.mn$/, /^benchmark\/[\w./-]+\/results\.json$/];

/// Every line of a job under the rule that runs none of the change's code, by job, each with its
/// reason; a line declared for one runner, by `<job>@<runner>`. The change's code is what a pull
/// request can change without its code owner. The scripts a line names and what their modules import the policy holds to the code owner, and a file a program
/// looks up in the root by itself is the owner's or refused (ROOT_LISTED). What they start in turn, and
/// what a program looks up below the root, is held by review only.
export const NO_CHANGE_CODE = [
  { lines: [GATE_ENV_LINE], jobs: [...GATE_SHELL_JOBS.keys()], why: "it is pinned" },
  { lines: ["node .github/scripts/commits.mjs"], jobs: ["commits.yml#commits"], why: "it is pinned, and reads the change as text" },
  {
    lines: ["node .github/scripts/build-time-code.mjs --before-toolchain", "rustup toolchain install", "node .github/scripts/build-time-code.mjs"],
    jobs: [...GATE_SHELL_JOBS.keys()].filter((key) => key !== "commits.yml#commits"),
    why: "the script is pinned, and the owner holds rust-toolchain.toml, which the first run holds to a release alone, with no rust-toolchain beside it",
  },
  ...["generated.yml", "fuzz.yml", "mir-mutants.yml"].map((file) => ({
    lines: [watchLine(file)],
    jobs: [...GATE_SHELL_JOBS.keys()].filter((key) => key.startsWith(`${file}#`)),
    why: "it is pinned, and reads the names of the changed files",
  })),
  { lines: ["bash .github/scripts/bench-base.sh"], jobs: ["ci.yml#bench"], why: "it builds and runs the base branch's code alone, in a worktree beside the checkout" },
  {
    lines: [
      "node .github/scripts/policy-collect.mjs",
      'env -u NODE_OPTIONS node .github/scripts/policy-judge.mjs ".github/scripts/policy/*.test.mjs" .github/scripts/yaml.test.mjs',
      "node --test .github/scripts/policy-run.test.mjs",
    ],
    jobs: ["ci.yml#docs"],
    why: "the files of .github/, which the owner holds; the run test starts a file only when the owner holds it",
  },
  {
    lines: [
      "node .github/scripts/action-pins.mjs",
      "bash .github/scripts/no-leaked-secret.sh",
      "bash .github/scripts/install-lint.sh",
      '"$RUNNER_TEMP/lint/actionlint" -color -shellcheck "$RUNNER_TEMP/lint/shellcheck" -pyflakes ""',
      "bash .github/scripts/lint-sh.sh",
    ],
    jobs: ["ci.yml#docs"],
    why: "pinned scripts, and tools fetched by their digests, which read the change as text",
  },
  { lines: ["npm ci --ignore-scripts"], jobs: ["ci.yml#docs"], why: "npm reads package.json and the lock, which the owner holds, ROOT_LISTED refuses each file of the root it would read before or beside them, and no package's script runs" },
  {
    lines: ["npm run verify:docs", "npm run test:guard", "npm run check:benchmark", "npm run test:benchmark", "npm run test:harness"],
    jobs: ["ci.yml#docs"],
    why: "package.json's scripts start the locked packages and files the owner holds; the owner holds the configuration and the .gitignore those packages look up, and ROOT_LISTED refuses one of another name",
  },
  { lines: ["node --test tools/quick.test.mjs"], jobs: ["ci.yml#docs"], why: "the owner holds the tests and the tools they start" },
  { lines: ["node --test tools/push.test.mjs"], jobs: ["ci.yml#docs", "ci.yml#debuggers"], why: "the same" },
  { lines: ["node --test benchmark/harness/step-fs.test.ts"], jobs: ["ci.yml#debuggers"], why: "the owner holds the harness, its tests among it" },
  {
    lines: ["sudo apt-get update -q", "sudo apt-get install -y -q gdb"],
    jobs: ["ci.yml#debuggers@ubuntu-24.04", "ci.yml#debuggers@ubuntu-24.04-arm"],
    why: "a package of the image's own sources, and the job has run none of the change's code by then",
  },
  {
    lines: ["cargo fmt --all --check", "cargo clippy --all-targets --workspace --locked -- -D warnings"],
    jobs: ["ci.yml#rust@ubuntu-24.04"],
    why: "the pinned toolchain reads and checks the change, and build-time-code.mjs has refused a build script and a proc macro, so none of it runs",
  },
  { lines: ["cargo test --locked --workspace --no-run"], jobs: ["ci.yml#rust"], why: "it compiles the change and starts nothing of it: build-time-code.mjs has refused what runs at build time" },
  { lines: ["cargo build --locked --bin mn"], jobs: ["ci.yml#debuggers", "pages.yml#build"], why: "the same" },
  { lines: [`${SANDBOX_SOURCES[1]}; cargo test --release --locked -p mente-cli --no-run`], jobs: ["generated.yml#paths"], why: "the same" },
  { lines: ["cargo build --locked --release --bin mn"], jobs: ["fuzz.yml#fuzz"], why: "the same" },
  { lines: ["cargo build --release --locked --bin mn"], jobs: ["mir-mutants.yml#gate"], why: "the same" },
  { lines: ["bash .github/scripts/install-mdbook.sh"], jobs: ["pages.yml#build"], why: "a pinned script, which fetches mdBook by its digest" },
  {
    lines: ['. .github/scripts/limits.sh; cargo test --locked --workspace --doc -- --list > "$RUNNER_TEMP/doctests.txt" 2>&1'],
    jobs: ["ci.yml#rust"],
    why: "rustdoc lists the examples it finds in the text and compiles none",
  },
  { lines: ["bash .github/scripts/install-nextest.sh", RECORD, VERIFY], jobs: ["ci.yml#rust"], why: "pinned scripts: nextest by its digest, and the digests of the tools" },
  { lines: [SETUP, CHECK, RAN, BOUND], jobs: ["ci.yml#rust", "ci.yml#execution-paths", "generated.yml#paths"], why: "the sandbox's own script, pinned, whose canary is the policy's" },
  {
    lines: ['node .github/scripts/test-list.mjs nextest "$RUNNER_TEMP/tests.json"', 'node .github/scripts/test-list.mjs doctests "$RUNNER_TEMP/doctests.txt"', "node .github/scripts/test-times.mjs"],
    jobs: ["ci.yml#rust"],
    why: "pinned scripts, which read as text what the line before them left",
  },
  {
    lines: ['node .github/scripts/generated-floor.mjs "$RUNNER_TEMP/generated.txt"', 'node .github/scripts/generated-summary.mjs "$RUNNER_TEMP/generated.txt" "$RUNNER_TEMP/conformance.txt" >> "$GITHUB_STEP_SUMMARY"'],
    jobs: ["generated.yml#paths"],
    why: "pinned scripts, which read as text what the tests printed",
  },
];
/// The lines of rust, of execution-paths and of generated after the change's code on Windows, which has
/// no sandbox yet (docs/design-review.md, untrusted-test-isolation).
const WINDOWS_AFTER = [
  [
    "ci.yml#rust",
    [
      'node .github/scripts/test-list.mjs nextest "$RUNNER_TEMP/tests.json"',
      RAN,
      VERIFY,
      ". .github/scripts/limits.sh; cargo-nextest nextest run --locked --workspace --profile ci",
      "node .github/scripts/test-times.mjs",
      '. .github/scripts/limits.sh; cargo test --locked --workspace --doc -- --list > "$RUNNER_TEMP/doctests.txt" 2>&1',
      'node .github/scripts/test-list.mjs doctests "$RUNNER_TEMP/doctests.txt"',
      ". .github/scripts/limits.sh; cargo test --locked -p mente-cli --test gates",
      ". .github/scripts/limits.sh; cargo run --locked --bin mn -- spec",
      ". .github/scripts/limits.sh; cargo run --locked --bin mn -- test --mutate",
      ". .github/scripts/limits.sh; cargo run --locked --bin mn -- view --spec examples/02_mechanical_sympathy_simd.mn",
      BOUND,
    ],
  ],
  [
    "ci.yml#execution-paths",
    [RAN, ". .github/scripts/test-sandbox-env.sh; timeout 15m cargo test --release --locked -p mente-cli -- --ignored matches_the_reference_interpreter", BOUND],
  ],
  [
    "generated.yml#paths",
    [
      RAN,
      ...[...TEST_FORMS.get("generated.yml#paths").keys()].map((form) => `${SANDBOX_SOURCES[1]}; ${form}`),
      'node .github/scripts/generated-floor.mjs "$RUNNER_TEMP/generated.txt"',
      BOUND,
      'node .github/scripts/generated-summary.mjs "$RUNNER_TEMP/generated.txt" "$RUNNER_TEMP/conformance.txt" >> "$GITHUB_STEP_SUMMARY"',
    ],
  ],
];
/// The lines that stand after the change's code outside the tests' sandbox, where that code can write
/// what a later step reads, or the gate shell itself, and nothing holds what it writes. Each is a
/// decision, with the reason its verdict may stand there, by `<workflow>#<job>@<runner>: <line>`.
export const AFTER_CHANGE_CODE = new Map([
  [
    "ci.yml#tier1-latency@ubuntu-24.04: MENTE_BENCH_ENFORCE=1 timeout 15m cargo test --release --locked -p mente-cli -- --ignored --nocapture tier1_recheck_protocol",
    "it is a test of the change's own code, which could decide its verdict itself; the proof's tests, before it, add no power over it",
  ],
  [
    'ci.yml#bench@ubuntu-24.04: MENTE_BENCH_BASELINE="$RUNNER_TEMP/base-medians.txt" MENTE_BENCH_ENFORCE=1 timeout 15m cargo test --release --locked -p mente-cli -- --ignored --nocapture view_projection_protocol',
    "the same; the proof's tests could alter the base's medians too, and so could the measured test",
  ],
  ...[
    ['target/release/mn fuzz --seed 1 --seconds 120 --jobs "$(nproc)" --out fuzz-out', "it is the change's mn, whose status and summary are the verdict; the proof's tests, before it, add no power over them"],
    ["node .github/scripts/fuzz-floor.mjs fuzz-out/summary.txt", "it reads what that mn wrote, which mn itself decides"],
    ['node .github/scripts/fuzz-summary.mjs fuzz-out "mn fuzz --seed 1 --seconds 120" >> "$GITHUB_STEP_SUMMARY"', "it shows what that mn wrote, and decides nothing"],
  ].map(([line, why]) => [`fuzz.yml#fuzz@ubuntu-24.04: ${line}`, why]),
  ...[
    ['target/release/mn test --mutate --reported examples > "$RUNNER_TEMP/gate.txt"', "it is the change's mn, whose status is the verdict; the proof's tests, before it, add no power over it"],
    ['node .github/scripts/mir-mutants-summary.mjs "$RUNNER_TEMP/gate.txt" >> "$GITHUB_STEP_SUMMARY"', "it shows what that mn printed, and decides nothing"],
  ].map(([line, why]) => [`mir-mutants.yml#gate@ubuntu-24.04: ${line}`, why]),
  [
    'pages.yml#build@ubuntu-24.04: node site/build.mjs --mn target/debug/mn --mdbook "$HOME/.local/mdbook/mdbook" --ref "$GATE_IN_SITE_REF"',
    "it is the change's own site generator, with its link check, over what the change's mn prints; site/ has no code owner, so its tests, before it, add no power over it",
  ],
  ...WINDOWS_AFTER.flatMap(([key, lines]) => lines.map((line) => [`${key}@windows-2025: ${line}`, "the Linux legs run the same line, and there the change's code is in the sandbox"])),
]);

/// Whether a step has `name` as the runner gives it: a passed family's.
const passes = (name) => [...PASSED_FAMILIES.keys()].some((f) => name.startsWith(f));
/// The names of `names` that no job's file may pin: gate-shell.sh passes or sets each itself.
export const unpinnable = (names) => [...names].filter((n) => passes(n) || HOP_SETS.has(n) || [...SHELL_SETS.values()].some((set) => set.has(n)));

/// The files of the job `key`'s pinned environment, one per platform its runners have, or null
/// when a runner is one runnerPlatform does not know.
export function jobEnvFiles(key, job) {
  const platforms = (runnersOf(job) ?? [null]).map((r) => (r === null ? null : runnerPlatform(r)));
  if (platforms.some((p) => p === null)) return null;
  return [...new Set(platforms.map(([os, arch]) => envFile(key, os, arch)))];
}

/// What a step's script runs in: `gate`, the gate shell of a job under the rule; `bash`, which GitHub
/// starts with pipefail when a step or the defaults name it; `default`, a Linux runner's own bash,
/// without pipefail; or `other`.
export function stepShell(key, doc, job, step) {
  const shell = [step.shell, job.defaults?.run?.shell, doc.defaults?.run?.shell].find((x) => x !== undefined);
  if (step.shell === undefined && runsGateShell(job)) return GATE_SHELL_JOBS.has(key) ? "gate" : "other";
  if (shell === undefined) return (runnersOf(job) ?? [""]).every((r) => r.startsWith("ubuntu-")) ? "default" : "other";
  return shell === "bash" ? "bash" : "other";
}

/// The directory of setup-node's node on each platform, as the runner's tool cache lays it out.
const NODE_DIRECTORY = new Map([
  ["Linux-X64", (version) => `/opt/hostedtoolcache/node/${version}/x64/bin`],
  ["Linux-ARM64", (version) => `/opt/hostedtoolcache/node/${version}/arm64/bin`],
  ["Windows-X64", (version) => `/c/hostedtoolcache/windows/node/${version}/x64`],
]);
/// Why a pinned file's `pairs` are not those the job `key` needs: a required value missing or another, or
/// one required of other jobs alone; or a PATH that does not start with the node the job sets up, or
/// that names the tool cache where the job sets none up, where it would find whatever the image has.
function pinProblems(pairs, platform, key, job) {
  const found = [];
  const values = new Map(pairs);
  for (const [name, { value, jobs }] of REQUIRED_PINS) {
    if (jobs.includes(key) && values.get(name) !== value) found.push(`it does not pin ${name}=${value}`);
    if (!jobs.includes(key) && values.has(name)) found.push(`it pins ${name}, which only the files of ${jobs.join(", ")} may`);
  }
  const directories = values.get("PATH").split(":");
  const node = steps(job).find((s) => String(s.uses ?? "").startsWith("actions/setup-node@"));
  if (node === undefined) {
    if (directories.some((d) => /toolcache/i.test(d))) found.push("its PATH names the runner's tool cache, and the job sets no node up");
  } else if (directories[0] !== NODE_DIRECTORY.get(platform)?.(node.with?.["node-version"])) {
    found.push(`its PATH starts with ${directories[0]}, not with the node the job sets up`);
  }
  return found;
}

/// A run step's script as the runner hands it to the shell, its one final newline removed (a `|`
/// scalar ends in one).
const runText = (run) => (run.endsWith("\n") ? run.slice(0, -1) : run);
/// A mapping's entries in one order, as text, so that two are equal whatever order each is written in.
const entries = (v) => JSON.stringify(isPlain(v) ? Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)) : ["no mapping", v]);
/// A problem for each key of `at` that `keys` does not hold.
const strange = (where, at, keys) => Object.keys(at).filter((k) => !keys.has(k)).map((k) => `${where} has the key ${k}, which is none a gate job may hold`);

/// The sets the rule reads, by their names, so that a plant can grow one.
const GATE_SETS = { workflowKeys: GATE_WORKFLOW_KEYS, jobKeys: GATE_JOB_KEYS, runKeys: GATE_RUN_KEYS, actionKeys: GATE_ACTION_KEYS, actions: GATE_ACTIONS, stepEnv: GATE_STEP_ENV };
/// Why the job `id` of the workflow `file` (`doc`) does not run each of its steps as its declared
/// `lines` ({ runner, line }) say, in the environment GATE_SHELL builds; `read(path)` gives a tracked
/// file's text, or null; `sets` are those above. The workflow, the job and each step hold only the keys
/// of the job's sets, the job's defaults are the gate shell of each leg's OS alone (runsGateShell), and
/// an action step uses an action of the job's with its inputs. Each step has a role (stepRoles), which
/// says on which runners it runs and holds its place, its `if:` and its `id:`. Each run step's script is
/// one line holding no `${{` (the runner substitutes it before bash reads it), and on each leg of the
/// job the scripts of the steps that run there are the lines declared for it exactly, in order, the
/// first of them GATE_ENV_LINE. A step's `env:` maps exactly the names declared for its line, each at
/// its value, which names the secrets context only to say whether a secret is set; every `$NAME` a line
/// expands is pinned in the job's file, declared for the line, or of a passed family and none a step
/// maps; and the job's file stands for each platform it runs on, as parseEnvFile reads it, each with
/// the same names and with what the job needs (pinProblems).
export function gateShellProblems(file, doc, id, job, lines, read, sets = GATE_SETS) {
  const key = `${file}#${id}`;
  const of = (set, k = key) => sets[set].get(k) ?? new Map();
  const found = [...strange("the workflow", doc, of("workflowKeys", file)), ...strange("the job", job, of("jobKeys"))];
  const files = jobEnvFiles(key, job);
  const alone = isPlain(job.defaults) && Object.keys(job.defaults).join() === "run" && isPlain(job.defaults.run) && Object.keys(job.defaults.run).join() === "shell";
  // A runner of no known platform has no shell to compare, and is refused below.
  if (!alone || (files !== null && !runsGateShell(job))) found.push(`the job's defaults are ${JSON.stringify(job.defaults)}, not GATE_SHELL alone`);
  const pinned = new Set();
  let names = null;
  if (files === null) found.push("a runner of the job is none whose platform the pinned files name");
  for (const f of files ?? []) {
    const text = read(f);
    if (text === null) {
      found.push(`no pinned environment ${f}`);
      continue;
    }
    const platform = f.slice(envFile(key, "", "").length - "-.env".length, -".env".length);
    try {
      const pairs = parseEnvFile(text, { platform, allowed: read(ALLOWED_FILE) ?? "" });
      found.push(...pinProblems(pairs, platform, key, job).map((p) => `${f}: ${p}`));
      for (const [name] of pairs) pinned.add(name);
      const own = pairs.map(([name]) => name).sort().join(", ");
      names ??= own;
      if (own !== names) found.push(`${f}: it pins ${own}, and another platform's file ${names}`);
    } catch (e) {
      found.push(`${f}: ${e.message}`);
    }
  }
  const runners = [...new Set(runnersOf(job) ?? [])];
  const runs = [];
  let unread = false;
  for (const { s, role, on, why } of stepRoles(key, job)) {
    const before = found.length;
    // Why a step has no role, unless its keys or its action already say what is wrong with it.
    const unplaced = (where) => {
      if (role === null && found.length === before) found.push(/^its first run step is /.test(why) ? why : `${where}: ${why}`);
    };
    if (!("run" in s)) {
      const where = `the step of ${s.uses}`;
      found.push(...strange(where, s, of("actionKeys")));
      const action = of("actions").get(s.uses);
      if (action === undefined) found.push(`${where}: it is none of the actions a gate job may use`);
      else if (entries(s.with) !== entries(action.with)) found.push(`${where}: its inputs are ${JSON.stringify(s.with)}, not ${JSON.stringify(action.with)}`);
      unplaced(where);
      continue;
    }
    const where = `the step ${s.name ?? s.run}`;
    found.push(...strange(where, s, of("runKeys")));
    if (typeof s.run !== "string") {
      found.push(`${where}: its run: is no string`);
      continue;
    }
    const text = runText(s.run);
    runs.push({ text, on });
    if (role === null) unread = true;
    unplaced(where);
    if (/[\r\n]/.test(text)) found.push(`${where}: its script is more than one line`);
    if (text.includes("${{")) found.push(`${where}: its script holds an expression the runner substitutes`);
    const declared = sets.stepEnv.get(`${key}: ${text}`) ?? new Map();
    for (const m of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (!pinned.has(m[1]) && !passes(m[1])) found.push(`${where}: expands $${m[1]}, which the job's file does not pin and no family passes`);
      else if (isStepOwn(m[1]) && !declared.has(m[1])) found.push(`${where}: expands $${m[1]}, which ${STEP_ENV_FILE} does not declare for its line`);
    }
    const env = s.env ?? {};
    for (const n of Object.keys(env)) if (!declared.has(n)) found.push(`${where}: its env: maps ${n}, which ${STEP_ENV_FILE} does not declare for its line`);
    for (const [n, { value }] of declared) {
      if (!isStepOwn(n)) found.push(`${where}: ${STEP_ENV_FILE} declares ${n}, no name a step may map`);
      if (/\bsecrets\b/i.test(value) && !SECRET_IS_SET.test(value)) found.push(`${where}: ${STEP_ENV_FILE} declares ${n} as a secret, not as whether one is set`);
      if (env[n] !== value) found.push(`${where}: its env: maps ${n} to ${JSON.stringify(env[n])}, not to its declared ${JSON.stringify(value)}`);
    }
  }
  for (const r of new Set(lines.map((l) => l.runner))) if (r !== null && !runners.includes(r)) found.push(`a line is declared for ${r}, which is no runner of the job`);
  for (const runner of unread ? [] : runners) {
    const leg = runners.length > 1 ? `on ${runner}, ` : "";
    const own = runs.filter((r) => r.on.includes(runner)).map((r) => r.text);
    const declared = legLines(lines, runner).map((l) => l.line);
    if (own[0] !== GATE_ENV_LINE) found.push(`${leg}its first run step is ${JSON.stringify(own[0])}, not ${JSON.stringify(GATE_ENV_LINE)}`);
    if (JSON.stringify(own) !== JSON.stringify(declared)) found.push(`${leg}its run steps are ${JSON.stringify(own)}, not its declared lines ${JSON.stringify(declared)}`);
  }
  return found;
}

/// Why the table of values (ALLOWED_FILE's `text`) is not exactly what the jobs' files pin, each once
/// with its reason: `used` holds each line of them, as `<platform> NAME=value`. On Windows a value that
/// starts with a / has the form node reads it in right below it, once; no other line has one.
export function allowedProblems(text, used) {
  const found = [];
  const lines = parseAllowed(text);
  for (const line of new Set(lines)) {
    if (lines.filter((l) => l === line).length > 1) found.push(`${line} stands twice`);
    if (!used.has(line)) found.push(`${line} is a value no gate job's file pins`);
  }
  const all = text.split("\n");
  for (const [n, line] of all.entries()) if (lines.includes(line) && !/^# \S/.test(all[n - 1] ?? "")) found.push(`${line} has no reason in the line above it`);
  // The value a line of node's form stands under: the same platform and name.
  const under = (line) => /^(\S+) node ([A-Z][A-Z0-9_]*=)/.exec(line)?.slice(1).join(" ");
  const rewritten = (line) => /^Windows-\S+ [A-Z][A-Z0-9_]*=\//.test(line);
  for (const [n, line] of all.entries()) {
    const above = all[n - 1] ?? "";
    if (NODE_LINE.test(line) && !(rewritten(above) && above.startsWith(under(line)))) found.push(`${line} stands under no value msys rewrites`);
    if (rewritten(line) && !NODE_LINE.test(all[n + 1] ?? "")) found.push(`${line} has no line below it of what node reads`);
  }
  return found;
}

/// A declared line of the job `key` as the lists name it.
const declaredAs = (key, { runner, line }) => `${key}${runner === null ? "" : `@${runner}`}: ${line}`;
/// Whether the leg of `runner` runs the change's code in the tests' sandbox: a Linux leg whose
/// lines (legLines) hold the sandbox's check. On Windows the script checks nothing.
export const isSandboxed = (runner, lines) => runnerPlatform(runner)?.[0] === "Linux" && lines.some((l) => l.line === CHECK);
/// Whether `line` runs the change's code as the sandbox takes it, and starts nothing else: one prefix,
/// which names the sandbox as cargo's runner, then a command runsCode knows, nextest's and
/// cargo-mutants' under the limits, with no list, pipe, background or substitution, which could start
/// what the runner never sees. The variables and the pipe of a form of TEST_FORMS are taken off first:
/// the line of the job `key` is that form whole.
export function runsInSandbox(line, key) {
  const { prefix, command } = gateCommand(line, key);
  if (prefix === null || !runsCode(command) || runsCodeUnread(command) || /[|&;`]|[$<>]\(/.test(command)) return false;
  return prefix === SANDBOX_SOURCES[0] || !/\bnextest\b|\bcargo mutants\b/.test(command);
}

/// The scripts of the run steps of the gate job `key` that run on the leg of `runner`, in order, each
/// without its final newline: the leg's lines, once gateShellProblems holds the steps to the declared
/// ones. A step with no role (stepRoles) is refused: whether it runs, no one can say.
export const legScripts = (key, job, runner) =>
  stepRoles(key, job).flatMap(({ s, role, on, why }) => {
    if (role === null) throw new Error(`${key}, the step ${s.name ?? s.uses ?? s.run}: ${why}`);
    return typeof s.run === "string" && on.includes(runner) ? [runText(s.run)] : [];
  });

const [LIMITS, SANDBOXED] = SANDBOX_SOURCES;
/// The first form of TEST_FORMS as its job's line: the generated programs, whose floor of work done is
/// a check of its own, on the counts they print.
const [GENERATED_PROGRAMS] = TEST_FORMS.get("generated.yml#paths").keys();
/// The step that installs nextest, the last before the tools are recorded.
export const INSTALL_NEXTEST = "bash .github/scripts/install-nextest.sh";
/// The lines whose output a checker reads next, each with that checker: nextest's list of the tests,
/// which runs every test executable, rustdoc's of the doctests, which runs none, and the counts of the
/// generated programs.
export const CHECKERS = new Map([
  [`${LIMITS}; cargo-nextest nextest list --locked --workspace --run-ignored all --message-format json > "$RUNNER_TEMP/tests.json"`, 'node .github/scripts/test-list.mjs nextest "$RUNNER_TEMP/tests.json"'],
  [`${LIMITS}; cargo test --locked --workspace --doc -- --list > "$RUNNER_TEMP/doctests.txt" 2>&1`, 'node .github/scripts/test-list.mjs doctests "$RUNNER_TEMP/doctests.txt"'],
  [`${SANDBOXED}; ${GENERATED_PROGRAMS}`, 'node .github/scripts/generated-floor.mjs "$RUNNER_TEMP/generated.txt"'],
]);

/// Why the `lines` of one leg of the sandboxed gate job `key` (legScripts) do not stand in the one order,
/// where each step is one line. The sandbox is set up and proven once, as SETUP and CHECK, before any
/// line that runs code of the change; in a job that records its tools (`records`), right after nextest's
/// install and RECORD, and VERIFY follows. Then each line that runs code has a prefix, nextest's and
/// cargo-mutants' the limits', and what belongs to it follows it with nothing between: its checker where
/// CHECKERS has one, RAN, and after the last of them BOUND. In a job that records its tools VERIFY
/// follows each such group and every other line, so that a line no one names here is refused without it.
/// The lines of an order (RECORD, SETUP, CHECK, a checker, RAN, BOUND, VERIFY) stand in it alone, and no
/// line names their scripts in another form.
export function legOrderProblems(lines, records, key) {
  const found = [];
  const checkers = [...CHECKERS.values()];
  const own = [RECORD, SETUP, CHECK, RAN, BOUND, VERIFY, ...checkers];
  const runs = (l) => runsCode(gateCommand(l, key).command);
  for (const l of lines) {
    if (/\b(tools|test-sandbox)\.sh\b|\b(test-list|generated-floor)\.mjs\b/.test(l) && !own.includes(l)) found.push(`${l} names a script of the order in a form of its own`);
    if (runsCodeUnread(gateCommand(l, key).command)) found.push(`${l} starts code of the change in a form the policy does not read`);
  }
  const start = records ? [INSTALL_NEXTEST, RECORD, SETUP, CHECK, VERIFY] : [SETUP, CHECK];
  const at = lines.indexOf(start[0]);
  if (at < 0 || !start.every((l, k) => lines[at + k] === l)) return [...found, `the sandbox is not set up and proven by the lines ${start.join(", ")} in a row`];
  for (const l of lines.slice(0, at)) if (own.includes(l) || runs(l)) found.push(`${l} stands before the sandbox is set up and proven`);
  let last = -1;
  for (const [k, l] of lines.entries()) if (runs(l)) last = k;
  if (last < at) return [...found, "no line runs code of the change, so the sandbox holds no bound"];
  for (let k = at + start.length; k < lines.length; ) {
    const l = lines[k];
    if (own.includes(l) || l === INSTALL_NEXTEST) {
      found.push(`${l} stands out of its order, after ${lines[k - 1]}`);
      k++;
      continue;
    }
    if (runs(l)) {
      const { prefix, command } = gateCommand(l, key);
      if (prefix === null || (prefix !== LIMITS && /\bnextest\b|\bcargo mutants\b/.test(command))) found.push(`${l} runs code of the change outside the sandbox or its limits`);
    }
    const rest = [...(CHECKERS.has(l) ? [CHECKERS.get(l)] : []), ...(runs(l) ? [RAN] : []), ...(k === last ? [BOUND] : []), ...(records ? [VERIFY] : [])];
    const next = lines.slice(k + 1, k + 1 + rest.length);
    let held = 0;
    while (held < rest.length && next[held] === rest[held]) held++;
    if (held < rest.length) found.push(`${l} is not followed by ${rest.join(", ")}`);
    k += 1 + held;
  }
  return found;
}

/// Why the `jobs` (each its key, its job and its declared lines) do not say which of their lines run
/// after the change's code. On each leg outside the sandbox, the first line NO_CHANGE_CODE does not
/// name for the job is where that code starts, and every line after it, of that list too, stands in
/// AFTER_CHANGE_CODE with its reason. On a sandboxed leg (isSandboxed) every line is one of
/// NO_CHANGE_CODE or, after the sandbox's check, one the sandbox takes (runsInSandbox), and none has an
/// entry of AFTER_CHANGE_CODE. An entry of either list that no job uses is refused.
export function afterCodeProblems(jobs, noChange = NO_CHANGE_CODE, after = AFTER_CHANGE_CODE) {
  const found = [];
  const clean = new Set(noChange.flatMap((e) => e.jobs.flatMap((key) => e.lines.map((line) => `${key}: ${line}`))));
  const declared = new Set(jobs.flatMap(({ key, lines }) => lines.map((l) => declaredAs(key, l))));
  for (const entry of clean) if (!declared.has(entry)) found.push(`NO_CHANGE_CODE names ${entry}, which is no line of the job`);
  const needed = new Set();
  for (const { key, job, lines } of jobs) {
    for (const runner of new Set(runnersOf(job) ?? [])) {
      const own = legLines(lines, runner);
      const isClean = (l) => clean.has(declaredAs(key, l));
      if (isSandboxed(runner, own)) {
        const check = own.findIndex((l) => l.line === CHECK);
        for (const [n, l] of own.entries()) {
          if (isClean(l) || (n > check && runsInSandbox(l.line, key))) continue;
          found.push(`${key}@${runner}: ${l.line} is ${n > check ? "no line the sandbox takes" : "before the sandbox's check"}, and NO_CHANGE_CODE does not name it`);
        }
        continue;
      }
      const first = own.findIndex((l) => !isClean(l));
      if (first >= 0) for (const l of own.slice(first + 1)) needed.add(`${key}@${runner}: ${l.line}`);
    }
  }
  for (const entry of needed) if (!after.has(entry)) found.push(`${entry} runs after the change's code, and AFTER_CHANGE_CODE gives no reason`);
  for (const entry of after.keys()) if (!needed.has(entry)) found.push(`AFTER_CHANGE_CODE names ${entry}, which is no line after the change's code`);
  return found;
}

/// Why the texts of gate-shell.sh and gate-stage.sh do not apply what this module and
/// lib/tool-env.mjs define: the patterns of a job's file and of the table, node's forms among it, the
/// names a job's file may pin, the passed families, the names the shell sets itself last on each OS, on
/// Windows with the one /usr/bin/env sets, what a step maps and what a step was given beside the job's
/// first line, the second stage it hands them to with an empty environment, the shell that runs the
/// script, and their own PATH, locale and directory of here-strings. What they refuse beside them, the
/// run test holds, by its tables of texts through them and parseEnvFile.
export function gateShellScriptProblems(text, stage) {
  const found = [];
  const pattern = GATE_LINE.source.replace(/[()]/g, "").replace(/\.\*\$$/, "");
  if (!text.includes(`[[ "$gate_line" =~ ${pattern} ]] || gate_fail "$gate_file: `)) found.push(`it does not hold the line pattern ${pattern}`);
  // The pattern as bash spells it: each space escaped, and its own backslashes left as they are.
  const table = ALLOWED_LINE.source.split(" ").join("\\ ");
  if (!text.includes(`[[ "$gate_line" =~ ${table} ]]`)) found.push(`it does not hold the table's pattern ${table}`);
  const node = NODE_LINE.source.split(" ").join("\\ ");
  if (!text.includes(`[[ "$gate_line" =~ ${node} ]] && continue`)) found.push(`it does not pass over exactly the lines of ${node}`);
  const names = [...ENV_NAMES.keys(), ...GATE_ENV_NAMES.keys()].join(" | ");
  if (!text.includes(`  case "$gate_pin" in\n    ${names}) ;;\n    *) gate_fail `)) found.push(`it does not take exactly the names ${names}`);
  const families = [...PASSED_FAMILIES.keys()];
  if (!text.includes(`for gate_name in ${families.map((f) => `"\${!${f}@}"`).join(" ")}; do`)) found.push(`it does not pass exactly the families ${families.join(", ")}`);
  // Each value as bash spells it: plain where it is one word, in single quotes otherwise.
  const word = (v) => (/^[\w:./-]+$/.test(v) ? v : `'${v}'`);
  const add = (pairs, indent) => [...pairs].map(([n, v]) => `${indent}gate_add ${n} ${word(v)}\n`).join("");
  // node's flag, the one name set on both, stands after the case; what is Windows' alone, in it.
  const linux = SHELL_SETS.get("Linux");
  const windows = [...SHELL_SETS.get("Windows")].filter(([n]) => !linux.has(n));
  const hop = [...HOP_SETS].map(([n, v]) => word(`${n}=${v}`)).join(" ");
  const cases = `gate_hop=()\ncase "$gate_os" in\n  Linux) ;;\n  Windows)\n${add(windows, "    ")}    gate_hop=(/usr/bin/env ${hop})\n    ;;\n  *) gate_fail "no values for the runner's OS '$gate_os'" ;;\nesac\n`;
  const last = `${add(linux, "")}exec -c "\${gate_hop[@]}" /usr/bin/bash --noprofile --norc -p ${GATE_STAGE_SCRIPT} "$gate_script" 3<<< "$gate_count"$'\\n'"$gate_text"\n`;
  if (text.split(cases).length !== 2) found.push("it does not set exactly what SHELL_SETS and HOP_SETS give Windows alone");
  if (!text.replace(/^#.*\n/gm, "").endsWith(`\nesac\n${last}`)) {
    found.push(`it does not set ${[...linux.keys()].join(", ")} last and exec ${GATE_STAGE_SCRIPT} with an empty environment, the values on its fd 3`);
  }
  const line = STEP_LINE.source.split(" ").join("\\ ");
  if (!text.includes(`[[ "$gate_line" =~ ${line} ]]`) || !text.includes(`[[ "$gate_line" =~ ${STEP_NAME.source} ]]; then`)) found.push(`it does not read ${STEP_ENV_FILE} by ${line} and ${STEP_NAME.source}`);
  if (!text.includes("\nmapfile -d '' -t gate_raw < /proc/self/environ\nPATH=")) found.push("it does not read what it was given whole, before it changes anything");
  const varies = `  case "$gate_name" in
    # Exactly STEP_VARIES of lib/tool-env.mjs: the name is held, its value is not.
    ${[...STEP_VARIES.keys()].join(" | ")}) gate_line=$gate_name= ;;
    ${[...STEP_OWN, `${STEP_OWN_FAMILY}*`].join(" | ")})
      [ -n "\${gate_mapped["k:$gate_name"]+x}" ] || gate_bad+=" $gate_word"
      continue
      ;;
  esac
  gate_given+=("$gate_line")
`;
  if (!text.includes(varies)) found.push(`it does not hold every name it was given but the values of ${[...STEP_VARIES.keys()].join(", ")} and what the step maps`);
  if (!text.includes(`\nif [ "$gate_step" = "${GATE_ENV_LINE}" ]; then\n`)) found.push(`it does not write what the job was given on ${GATE_ENV_LINE} alone`);
  if (!text.includes(`  umask 077\n  set -C\n  printf '%s\\0' "\${gate_given[@]}" > "$gate_first" || gate_fail `)) found.push("it does not write what the job was given once, for its owner alone");
  if (!/^PATH=\/usr\/bin:\/bin$/m.test(text)) found.push("it does not set its own PATH");
  if (!/^LC_ALL=C$/m.test(text)) found.push("it does not set its own locale");
  if (!/^unset TMPDIR$/m.test(text)) found.push("it does not choose where its here-string's file goes");
  if (!stage.endsWith('\nexec 3<&-\nexec /usr/bin/bash --noprofile --norc -euo pipefail "$1"\n')) found.push("its second stage does not close fd 3 and exec the script last");
  if (!/^LC_ALL=C$/m.test(stage)) found.push("its second stage does not set its own locale");
  return found;
}
