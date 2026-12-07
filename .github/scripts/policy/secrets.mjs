// The jobs that hold a secret, and their steps (README.md in this directory): the held-out set's
// and the broker's, and the shell they run in.

import { stepOptions } from "../lib/policy-runtime.mjs";

/// Every job that holds a secret, each with the job of its workflow that builds mn for it (or none)
/// and whether it runs agent code. Each names the environment `benchmark`, the one place the
/// secrets are, whose deployment branches are main alone: a dispatch on another ref, or the run of
/// a pull request, never reaches them, so what runs beside them is code the code owner has merged
/// (docs/design-review.md, trust-from-structure). Each is pinned whole, and every file it runs,
/// with every module those import, is the code owner's in CODEOWNERS; it builds nothing, since mn
/// comes from a job without the secret, which carries the build-time check first (the fourth
/// review of PR 137 found the build in the job that later held the key), and mn, which agents
/// write, runs only in the benchmark's own sandbox. The rules below are a reading aid for the code
/// owner, whose review holds what they do not list.
export const SECRET_JOBS = new Map([
  ["benchmark.yml#bench", { builtBy: "build", agents: true }],
  ["prelim.yml#prelim", { builtBy: "build", agents: true }],
  ["probe.yml#write", { builtBy: null, agents: false }],
]);
/// The shell of every step that holds a secret: bash, by its path, reads no profile, runs
/// privileged, and stops at the first failure. Privileged, bash runs no BASH_ENV or ENV, ignores
/// SHELLOPTS and BASHOPTS, which can turn tracing on, and imports no exported function, whatever an
/// earlier step wrote through $GITHUB_ENV (the re-check of c55cf8f: the runner's own bash ran a
/// BASH_ENV with the token present, and traced it; the final pass on 89c7691: an exported `printf`
/// printed the token, and the key); policy-run.test.mjs runs each attack against this shell. Every
/// bash a secret step starts is privileged too. An `env -u` of those four names before bash once
/// stood here; privileged mode already ignores each, so it went (C-5 of the gate classes' design).
///
/// What the shell cannot drop: LD_PRELOAD, LD_LIBRARY_PATH and LD_AUDIT load into bash itself,
/// before it runs. Those are held upstream, by what may write the environment of the secret steps
/// at all: the job's digest, the one write ENV_WRITES allows, and the pins of every file an earlier
/// step runs (secretPrefixFiles), which is why those pins matter.
export const SECRET_SHELL = "/usr/bin/bash --noprofile --norc -p -eo pipefail {0}";

/// The runtime's configuration of every node step of a secret job, by entry (benchmark/harness/
/// permission.json's `steps`), and the preload that reads it (policy-runtime-judge in
/// docs/design-review.md).
export const RUNTIME_CONFIG = "benchmark/harness/permission.json";
export const PRELOAD = ".github/scripts/policy-preload.mjs";

/// The environment's names a secret job pins, each with its reason: those whose value changes what
/// runs. Each job pins them literally in its file of JOB_ENV_DIR, one `NAME=value` a line, and its
/// node steps run with those lines alone and the passed names (PASSED_FILE) their scripts read. A
/// closed list: no other name stands in a job's file.
export const JOB_ENV_NAMES = new Map([
  ["PATH", "where rustc and the other programs a step starts by name are found"],
  ["HOME", "the runner's user's home, which rustup and the sandbox check read"],
  ["CARGO_HOME", "where rustup's proxies are"],
  ["RUSTUP_HOME", "the toolchain the job installed, under the runner's temp"],
  ["CI", "the sandbox check refuses to skip the sandbox in CI"],
]);
/// The directory of the pinned environment files, one per secret job.
export const JOB_ENV_DIR = ".github/tool-env";
/// The names a step may take from the job's environment as they are, each with its reason, one
/// `NAME: reason` a line; a step passes those of them its scripts read.
export const PASSED_FILE = `${JOB_ENV_DIR}/passed.txt`;
/// The pinned environment file of the job `key` (`workflow.yml#job`), on the runner the secret jobs
/// run on.
export const jobEnvFile = (key) => `${JOB_ENV_DIR}/${key.replace(/\.yml#/, ".")}.Linux-X64.env`;
/// A line of a pinned file: a name and a literal value no shell word splits or expands.
const JOB_ENV_LINE = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9_./:+-]*)$/;
/// The pinned file's text, as [name, value] pairs in its order, or an error naming what is wrong.
export function parseJobEnv(text) {
  const pairs = [];
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const m = JOB_ENV_LINE.exec(line);
    if (!m) throw new Error(`the line ${JSON.stringify(line)} is no NAME=value with a literal value`);
    if (!JOB_ENV_NAMES.has(m[1])) throw new Error(`${m[1]} is none of the names a job pins (JOB_ENV_NAMES)`);
    if (pairs.some(([n]) => n === m[1])) throw new Error(`${m[1]} stands twice`);
    pairs.push([m[1], m[2]]);
  }
  return pairs;
}
/// The passed names' file, as a Map from each name to its reason, or an error.
export function parsePassed(text) {
  const names = new Map();
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const m = /^([A-Z][A-Z0-9_]*): (\S.*)$/.exec(line);
    if (!m) throw new Error(`the line ${JSON.stringify(line)} is no NAME: reason`);
    if (names.has(m[1])) throw new Error(`${m[1]} stands twice`);
    names.set(m[1], m[2]);
  }
  return names;
}

/// The one step that may read everywhere, with its reason, and the one that may write everywhere:
/// the sandbox check, whose control run, unconfined on purpose, looks for and marks every directory
/// the runner's user can write, the workspace and HOME included, and removes each mark. Its children
/// ignore node's grants in any case; what holds the race between the hooks' judgment and their read
/// there is order: it runs before any other node step of its job, and its imports are static, so
/// node judges and reads every module it loads before its first statement runs.
export const READS_EVERYWHERE = new Map([["sandbox-check", "its control run looks for what an escape could leave anywhere"]]);
export const WRITES_EVERYWHERE = new Map([["sandbox-check", "its control run marks every directory the runner's user can write, and it removes each mark"]]);

/// The writes of the step `entry` run with `args`: everywhere for WRITES_EVERYWHERE's alone; else
/// exactly what its `--out` names, a path relative to the workspace taken under $GITHUB_WORKSPACE;
/// nothing where it names none. A check: each line of an entry derives exactly the entry's declared
/// `writes`, which stepOptions grants.
export function writesOf(entry, args) {
  if (WRITES_EVERYWHERE.has(entry)) return ["*"];
  const m = /(?:^|\s)--out\s+("[^"]*"|[^\s"]+)/.exec(args);
  if (!m) return [];
  const out = m[1].replace(/^"(.*)"$/, "$1");
  return [`${out.startsWith("$") || out.startsWith("/") ? out : `$GITHUB_WORKSPACE/${out}`}/*`];
}

/// A node option of stepOptions as a step's line writes it: a grant's value quoted, so that no shell
/// expands `*`, and an anchor in it expanded by the line's shell.
export const quoteOption = (option) => {
  const m = /^(--allow-fs-(?:read|write))=(.*)$/s.exec(option);
  return m ? `${m[1]}="${m[2]}"` : option;
};
/// The Node of permission.json's version that setup-node put in the runner's tool cache, by its
/// path, as a step's line names it.
export const nodePath = (permission) => `"$RUNNER_TOOL_CACHE/node/${permission.node}/x64/bin/node"`;

/// The words of the one line that starts the node step `entry` of permission.json's `steps` with
/// `args`, in the job whose pinned pairs are `pinned`, passing the names of `passed`: under env -i
/// with the job's pinned lines in their order, then each passed name as the job has it, and the
/// runtime's two, so that no NODE_OPTIONS or other variable of the job's environment reaches node;
/// the Node of nodePath; the options stepOptions (lib/policy-runtime.mjs) builds from the entry, as
/// quoteOption writes them, which the preload requires node's options to equal: no code from
/// strings, the permission model with workers for node's loader thread, the entry's reads and
/// writes, a child process exactly where it names a spawner, and the preload, which loads only the
/// entry's files, its builtins, and node:child_process only from its spawners; then the script and
/// its arguments.
export function nodeWords(permission, { pinned, passed }, [entry, args]) {
  const s = permission.steps[entry];
  return [
    "/usr/bin/env -i",
    ...pinned.map(([name, value]) => `${name}=${value}`),
    ...passed.map((name) => `${name}="$${name}"`),
    `MENTE_RUNTIME=${RUNTIME_CONFIG}`,
    `MENTE_RUNTIME_ENTRY=${entry}`,
    nodePath(permission),
    ...stepOptions(s, (name) => `$${name}`).map(quoteOption),
    s.script,
    ...(args === "" ? [] : [args]),
  ];
}

/// The one line nodeWords gives, its words joined by a space.
export const nodeLine = (permission, env, line) => nodeWords(permission, env, line).join(" ");

/// A plan of a line: the same step with the same arguments and `--plan` appended, so that it
/// chooses its runs and stops before any call or build.
export const planOf = ([entry, args]) => [entry, `${args} --plan`];
/// The one suffix a node line of a step that reports its status may carry: it keeps the status for
/// the step's report (STATUS_REPORTS) and its last line, `exit "$status"`.
export const KEEP_STATUS = " || status=$?";

const SANDBOX_CHECK_ARGS = '--odin "$ODIN" --sandbox "$SANDBOX" --out "$RUNNER_TEMP/runs/sandbox-check"';
const BENCH_ARGS = '--budget "$BUDGET" --models "$MODELS" --languages "$LANGUAGES" --milestone "$MILESTONE" --runs "$RUNS" --tasks "$TASKS" --mn "$RUNNER_TEMP/bin/mn" --odin "$ODIN" --sandbox "$SANDBOX" "${held_out[@]}" --out "$RUNNER_TEMP/runs/bench" --broker "$RUNNER_TEMP/broker/socket"';
const PRELIM_ARGS = '--sandbox "$SANDBOX" --mn "$RUNNER_TEMP/bin/mn" --tasks "$TASKS" --runs "$RUNS" --budget "$BUDGET" --out "$RUNNER_TEMP/runs/prelim" --broker "$RUNNER_TEMP/broker/socket"';
const PROBE_ARGS = '--runs "$RUNS" --budget "$BUDGET" --out probe-out --broker "$RUNNER_TEMP/broker/socket"';
/// How a step that calls the API, or checks the held-out set, reads when it fails: its line ends
/// with `|| status=$?`, the one suffix a gate command may carry, then the step reports its status by
/// this line, by its entry, and ends with `exit "$status"`. A refusal of the runtime is named as one
/// (REFUSED_STATUS of lib/policy-runtime.mjs, a report, not a boundary: no script of a secret step
/// ends with 97 itself). The held-out check's own messages could name held-out tasks, so its line
/// sends them nowhere and only its verdict reaches the log.
export const STATUS_REPORTS = new Map([
  ["bench", 'case "$status" in 96) echo "the runtime refused to start the step" ;; 97) echo "the runtime refused a load" ;; esac'],
  ["prelim", 'case "$status" in 96) echo "the runtime refused to start the step" ;; 97) echo "the runtime refused a load" ;; esac'],
  ["probe", 'case "$status" in 96) echo "the runtime refused to start the step" ;; 97) echo "the runtime refused a load" ;; esac'],
  ["check", 'case "$status" in 0) ;; 1) echo "the held-out set does not match corpus.lock" ;; 96) echo "the runtime refused to start the held-out check" ;; 97) echo "the runtime refused a module or builtin of the held-out check (its names are kept out of this public log)" ;; *) echo "the held-out check ended with status $status" ;; esac'],
]);

/// Every node line of each secret job, as [entry of permission.json's `steps`, the script's
/// arguments]: no other line of those jobs starts node.
export const SECRET_NODE_LINES = new Map([
  [
    "benchmark.yml#bench",
    [
      ["sandbox-check", SANDBOX_CHECK_ARGS],
      ["check", "--held-out held-out-set > /dev/null 2>&1"],
      ["bench", BENCH_ARGS],
    ],
  ],
  [
    "prelim.yml#prelim",
    [
      ["sandbox-check", SANDBOX_CHECK_ARGS],
      ["prelim", PRELIM_ARGS],
    ],
  ],
  ["probe.yml#write", [["probe", PROBE_ARGS]]],
]);
/// A line of SECRET_NODE_LINES by its job and entry.
const secretLine = (job, entry) => SECRET_NODE_LINES.get(job).find(([e]) => e === entry);
/// Where the harness's job writes the held-out check's standard error and status on the fixture set.
export const HELD_OUT_CHECK_ERR = '"$RUNNER_TEMP/held-out-check.err"';
/// The lines the harness's job runs on every change, which holds no secret, each as [the secret job
/// whose environment it runs in, its line]: the sandbox check for real; each script that calls the
/// API as a plan of its secret line (planOf), with the arguments of its run; the benchmark and the
/// preliminary run by their secret lines, against the stub broker (benchmark/harness/stub-broker.ts),
/// with one task and one run; and the corpus checker on the public corpus and on a fixture set of the
/// held-out set's shape, whose standard error the job compares. So every grant, the preload and each
/// derived configuration load, spawn and write on every pull request; what no pull request reaches
/// is named in the register (policy-runtime-judge).
export const HARNESS_NODE_LINES = new Map([
  [
    "harness.yml#fixtures",
    [
      ["benchmark.yml#bench", secretLine("benchmark.yml#bench", "sandbox-check")],
      ["benchmark.yml#bench", planOf(secretLine("benchmark.yml#bench", "bench"))],
      ["prelim.yml#prelim", planOf(secretLine("prelim.yml#prelim", "prelim"))],
      ["probe.yml#write", planOf(secretLine("probe.yml#write", "probe"))],
      ["benchmark.yml#bench", ["check", ""]],
      ["benchmark.yml#bench", ["check", `--held-out held-out-set 2> ${HELD_OUT_CHECK_ERR}`]],
      ["benchmark.yml#bench", secretLine("benchmark.yml#bench", "bench")],
      ["prelim.yml#prelim", secretLine("prelim.yml#prelim", "prelim")],
    ],
  ],
]);
/// The one step of a secret job that holds the API key: it starts the broker in the background
/// and ends once the broker listens (benchmark/harness/start-broker.sh, whose node line
/// BROKER_LINE holds).
export const BROKER_STEP = {
  name: "The broker, the one process that holds the API key",
  env: { ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}", BUDGET: "${{ inputs.budget }}" },
  shell: SECRET_SHELL,
  run: "/usr/bin/bash -p benchmark/harness/start-broker.sh",
};
/// The one place each secret may stand in a secret job, everything else refused: the key in the
/// broker's step, the held-out set's token in the held-out step's.
export const HELD_OUT_TOKEN = "${{ secrets.MENTE_BENCH_HELDOUT_TOKEN }}";
/// The one step of a secret job that holds the held-out set's token: it fetches the commit
/// corpus.lock names and checks it out, printing nothing of the held-out repository into the
/// public log (benchmark/harness/fetch-held-out.sh; run 3 of the plan, 2026-11-16, found
/// actions/checkout printing the commit's subject there).
export const HELD_OUT_STEP = {
  name: "Check out the held-out set",
  if: "env.HAS_HELD_OUT == 'true'",
  env: { HELD_OUT_TOKEN, HELD_OUT_COMMIT: "${{ steps.lock.outputs.commit }}" },
  shell: SECRET_SHELL,
  // As BROKER_LINE starts the broker: the token on the script's standard input, never on env's
  // command line, readable in /proc; every command by its path; and the script under env -i, with
  // PATH, a fresh HOME and the commit alone, so that SHELLOPTS, BASH_ENV or git's settings in the
  // job's environment reach none of it (the review of aafe59b: tracing printed the token before its
  // mask; the re-check of c55cf8f: a shim first on PATH received it).
  run: "home=\"$(/usr/bin/mktemp -d)\"\nprintf '%s\\n' \"$HELD_OUT_TOKEN\" | /usr/bin/env -i PATH=/usr/bin:/bin HOME=\"$home\" HELD_OUT_COMMIT=\"$HELD_OUT_COMMIT\" /usr/bin/bash --noprofile --norc -p benchmark/harness/fetch-held-out.sh\n",
};

/// The step of a job that holds a secret and uploads which fails when any process of the sandbox
/// is left, after the harness's run and before anything is removed, copied or uploaded, and which
/// the copy waits on: no agent program is left to write, or to make a link, once the run is over
/// (the first review of PR 257: a program outlived its time limit and the step after it).
export const ALONE_STEP = {
  name: "No sandboxed process outlived the run",
  id: "alone",
  if: "always()",
  run: "/usr/bin/bash --noprofile --norc -p benchmark/harness/no-sandbox-left.sh",
};

/// The step of a job that checks the held-out set out which removes it, and every record of a
/// held-out run, from the runner, and then shows them gone: whatever came before, and before the
/// copy that is uploaded, which waits on it (the verification of step 3b's revision 3, 2026-12-07;
/// the first review of PR 257: a held-out program could leave its build directory unwritable, so
/// that the removal failed and the upload went on).
export const REMOVE_HELD_OUT_STEP = {
  name: "Remove the held-out set from the runner",
  id: "removal",
  if: "always()",
  run:
    'chmod -R u+rwX -- held-out-set "$RUNNER_TEMP/runs/bench/held-out" 2> /dev/null || true\n' +
    'rm -rf -- held-out-set "$RUNNER_TEMP/runs/bench/held-out"\n' +
    'for p in held-out-set "$RUNNER_TEMP/runs/bench/held-out"; do if [ -e "$p" ] || [ -L "$p" ]; then echo "$p is still there"; exit 1; fi; done\n',
};

/// The script that copies a harness script's own records, by their places alone, out of its
/// output directory into a new directory under $RUNNER_TEMP/upload, and the name of its step: an
/// upload of a job that holds a secret takes only that copy, never a tree agent code wrote into,
/// since upload-artifact follows links (the first review of PR 257, from the action's source).
export const COPY_RECORDS = "benchmark/harness/copy-records.sh";
export const COPY_RECORDS_STEP = "Copy the harness's own records out of every tree agent code wrote into";
/// The kinds of records it copies, each a harness script's, by the output directory each script
/// writes as its step's command line names it.
export const RECORD_SOURCES = new Map([
  ["bench", '"$RUNNER_TEMP/runs/bench"'],
  ["prelim", '"$RUNNER_TEMP/runs/prelim"'],
  ["probe", "probe-out"],
]);
/// The command line of the copy of a kind's records, and of the check of that copy.
export const copyRecordsRun = (kind) => `/usr/bin/bash --noprofile --norc -p ${COPY_RECORDS} ${kind} ${RECORD_SOURCES.get(kind)} "$RUNNER_TEMP/upload/${kind}"`;
export const regularFilesRun = (kind) => `/usr/bin/bash --noprofile --norc -p ${REGULAR_FILES} "$RUNNER_TEMP/upload/${kind}"`;

/// The script a job that holds a secret runs over exactly the path of each upload, the copy, in a
/// step of this name right before it, which the upload waits on: it refuses anything but regular
/// files and directories (benchmark/harness/regular-files.sh).
export const REGULAR_FILES = "benchmark/harness/regular-files.sh";
export const REGULAR_FILES_STEP = "Upload only regular files and directories";

/// Whether a step is `want` exactly, but for the watch's condition, which a watched job's steps
/// may carry.
export const isStep = (s, want) => {
  const { if: cond, ...rest } = s;
  const { if: wantCond, ...wantRest } = want;
  return JSON.stringify(rest) === JSON.stringify(wantRest) && (cond === wantCond || (wantCond === undefined && cond === "steps.watch.outputs.run != 'false'"));
};

/// Where a job's secret steps end: past its last step that is HELD_OUT_STEP or BROKER_STEP, or 0.
export const secretStepsEnd = (all) => all.reduce((end, s, i) => (isStep(s, HELD_OUT_STEP) || isStep(s, BROKER_STEP) ? i + 1 : end), 0);
