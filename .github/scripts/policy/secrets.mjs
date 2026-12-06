// The jobs that hold a secret, and their steps (README.md in this directory): the held-out set's
// and the broker's, and the shell they run in.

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

/// The one line that starts the node step `entry` of permission.json's `steps`, before the script's
/// arguments: under env -i with the entry's names alone and the runtime's two, so that no
/// NODE_OPTIONS or other variable of the job's environment reaches node; the Node of
/// permission.json's version that setup-node put in the runner's tool cache, by its path; no code
/// from strings; the permission model with reads of the entry's `reads`, writes of its `writes`,
/// and a child process exactly when a module of its spawners is among the files it loads; then the
/// preload, which loads only those files, those builtins, and node:child_process only from those
/// spawners; then the script. Every value of a flag is quoted, so that no shell expands `*`.
export function stepLine(permission, entry) {
  const s = permission.steps[entry];
  return [
    "/usr/bin/env -i",
    ...s.env.map((name) => `${name}="$${name}"`),
    `MENTE_RUNTIME=${RUNTIME_CONFIG}`,
    `MENTE_RUNTIME_ENTRY=${entry}`,
    `"$RUNNER_TOOL_CACHE/node/${permission.node}/x64/bin/node"`,
    "--disallow-code-generation-from-strings",
    "--permission",
    ...s.reads.map((r) => `--allow-fs-read="${r}"`),
    ...s.writes.map((w) => `--allow-fs-write="${w}"`),
    ...(s.spawners.length > 0 ? ["--allow-child-process"] : []),
    "--import",
    `./${PRELOAD}`,
    s.script,
  ].join(" ");
}

const SANDBOX_CHECK_ARGS = '--odin "$ODIN" --sandbox "$SANDBOX" --out "$RUNNER_TEMP/runs/sandbox-check"';
const BENCH_ARGS = '--budget "$BUDGET" --models "$MODELS" --languages "$LANGUAGES" --milestone "$MILESTONE" --runs "$RUNS" --tasks "$TASKS" --mn "$RUNNER_TEMP/bin/mn" --odin "$ODIN" --sandbox "$SANDBOX" "${held_out[@]}" --out "$RUNNER_TEMP/runs/bench" --broker "$RUNNER_TEMP/broker/socket"';
const PRELIM_ARGS = '--sandbox "$SANDBOX" --mn "$RUNNER_TEMP/bin/mn" --tasks "$TASKS" --runs "$RUNS" --budget "$BUDGET" --out "$RUNNER_TEMP/runs/prelim" --broker "$RUNNER_TEMP/broker/socket"';
const PROBE_ARGS = '--runs "$RUNS" --budget "$BUDGET" --out probe-out --broker "$RUNNER_TEMP/broker/socket"';

/// Every node line of each secret job, as an entry of permission.json's `steps` and the script's
/// arguments: no other line of those jobs starts node.
export const SECRET_NODE_LINES = new Map([
  [
    "benchmark.yml#bench",
    [
      ["sandbox-check", SANDBOX_CHECK_ARGS],
      // The checker's messages could name held-out tasks, so only its verdict reaches the log.
      ["check", '--held-out held-out-set > /dev/null 2>&1 || { echo "the held-out set does not match corpus.lock"; exit 1; }'],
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
/// The same lines, run on every change by the harness's job, which holds no secret: the sandbox
/// check for real, each script that calls the API as a plan, with the arguments of its run, and the
/// corpus checker on the public corpus. So every grant, the preload and each derived configuration
/// load and plan on every pull request; what no pull request reaches is named in the register
/// (policy-runtime-judge).
export const HARNESS_NODE_LINES = new Map([
  [
    "harness.yml#fixtures",
    [
      ["sandbox-check", SANDBOX_CHECK_ARGS],
      ["bench", `${BENCH_ARGS} --plan`],
      ["prelim", `${PRELIM_ARGS} --plan`],
      ["probe", `${PROBE_ARGS} --plan`],
      ["check", ""],
    ],
  ],
]);
/// A line of SECRET_NODE_LINES or HARNESS_NODE_LINES, whole.
export const nodeLine = (permission, [entry, args]) => `${stepLine(permission, entry)}${args === "" ? "" : ` ${args}`}`;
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

/// Whether a step is `want` exactly, but for the watch's condition, which a watched job's steps
/// may carry.
export const isStep = (s, want) => {
  const { if: cond, ...rest } = s;
  const { if: wantCond, ...wantRest } = want;
  return JSON.stringify(rest) === JSON.stringify(wantRest) && (cond === wantCond || (wantCond === undefined && cond === "steps.watch.outputs.run != 'false'"));
};

/// Where a job's secret steps end: past its last step that is HELD_OUT_STEP or BROKER_STEP, or 0.
export const secretStepsEnd = (all) => all.reduce((end, s, i) => (isStep(s, HELD_OUT_STEP) || isStep(s, BROKER_STEP) ? i + 1 : end), 0);
