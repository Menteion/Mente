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

/// The steps that may read everywhere, with their reasons, and the one that may write everywhere:
/// the sandbox check, whose control run, unconfined on purpose, looks for what an escape could leave
/// anywhere, and its run on the host in the harness's job, which holds no secret, whose control
/// marks every directory the runner's user can write, the workspace and HOME included, and which
/// removes each mark. Inside the root half, where every entry but a host one (isHost) runs, the
/// only writable mounts are the grants and the step's private ones, so there it writes only its
/// grants. Its children ignore node's grants in any case; what holds the race between the hooks'
/// judgment and their read there is order: it runs before any other node step of its job, and its
/// imports are static, so node judges and reads every module it loads before its first statement
/// runs.
export const READS_EVERYWHERE = new Map([
  ["sandbox-check", "its control run looks for what an escape could leave anywhere"],
  ["sandbox-check-host", "its control run looks for what an escape could leave anywhere"],
]);
export const WRITES_EVERYWHERE = new Map([["sandbox-check-host", "its control run, on the host of a job that holds no secret, marks every directory the runner's user can write, and it removes each mark"]]);

/// The options of a line that name a directory its step writes: its output, and the sandbox
/// check's write probe, a directory outside the canary's own that the sandbox must keep unwritten.
const WRITE_OPTIONS = ["out", "write-probe"];

/// The writes of the step `entry` run with `args`: everywhere for WRITES_EVERYWHERE's alone; else
/// exactly what its `--out` and `--write-probe` name, in that order, a path relative to the
/// workspace taken under $GITHUB_WORKSPACE; nothing where it names none. A check: each line of an
/// entry derives exactly the entry's declared `writes`, which stepOptions grants.
export function writesOf(entry, args) {
  if (WRITES_EVERYWHERE.has(entry)) return ["*"];
  return optionGrants(args, WRITE_OPTIONS);
}

/// The grants `<dir>/*` of the directories the options `names` of a line name, in that order, a path
/// relative to the workspace taken under $GITHUB_WORKSPACE.
const optionGrants = (args, names) =>
  names.flatMap((name) => {
    const m = new RegExp(`(?:^|\\s)--${name}\\s+("[^"]*"|[^\\s"]+)`).exec(args);
    if (!m) return [];
    const out = m[1].replace(/^"(.*)"$/, "$1");
    return [`${out.startsWith("$") || out.startsWith("/") ? out : `$GITHUB_WORKSPACE/${out}`}/*`];
  });

/// The option of a line that names a directory only the step's children write: the sandbox
/// check's --canary, where rustc and odin, each started by a named form of build.ts with fixed
/// output paths, write the control's canary and the Odin control's output (V1 (i) of the design of
/// step 3b). The root half binds it writable, as it binds a write; the step's node is granted no
/// write there, so no module of the step writes what the control runs outside the sandbox.
const CHILD_WRITE_OPTIONS = ["canary"];
/// The children's writes of the step `entry` run with `args`: exactly what its --canary names, as
/// `<dir>/*`; none for WRITES_EVERYWHERE's step, which runs on the host, through no root half, and
/// none where it names no --canary. A check: each line of an entry derives exactly the entry's
/// declared `childWrites`, or none where it declares none.
export function childWritesOf(entry, args) {
  if (WRITES_EVERYWHERE.has(entry)) return [];
  return optionGrants(args, CHILD_WRITE_OPTIONS);
}

/// The places the named forms of benchmark/harness/build.ts start or read outside the sandbox, as
/// a secret step's grants spell them (V1 (i) and row 13 of the design of step 3b): the directories
/// of SYSTEM_PATH, BASH among them; the toolchains, rustc under the line's RUSTUP_HOME,
/// /home/runner/work/_temp/rustup, which is $RUNNER_TEMP/rustup, and odin, the line's --odin, which
/// install-toolchains.sh installs under $RUNNER_TEMP/odin; the sandbox's script; and the canary's
/// fixtures. No write of a secret step's node lies over any of them (formPathProblems), so that no
/// module of a step replaces what a form starts, or what it finds on its PATH.
export const FORM_PATHS = [
  "/usr/bin",
  "/bin",
  "$RUNNER_TEMP/rustup",
  "$RUNNER_TEMP/odin",
  "$GITHUB_WORKSPACE/benchmark/harness/sandbox.sh",
  "$GITHUB_WORKSPACE/benchmark/harness/fixtures/canary",
];

/// The entries of permission.json's `steps` that run on the host, outside the root half: each
/// marked `"host": true`, which the preload reads to skip the namespace check, and each only in the
/// harness's job, which holds no secret. Every other node line starts through the root half.
export const isHost = (permission, entry) => permission.steps[entry].host === true;

/// The root half every other node line starts through (benchmark/harness/step-root.sh, which
/// lock-sudo.sh installs here and lets the runner's user run as root, one of its two rules for
/// it, beside the sandbox's root half).
export const STEP_ENTRY = "/usr/local/sbin/mente-step";
/// The runs root, under which every grant of a line through the root half lies.
export const RUNS_ROOT = "$RUNNER_TEMP/runs/";
/// The directories the root half binds writable for a line: each of its writes, then each of its
/// children's writes (`childWrites`), `<dir>/*`, as `<dir>`. A write everywhere, or one outside the
/// runs root, has none, and derives no line.
export function writeDirs(permission, entry) {
  return [...permission.steps[entry].writes, ...(permission.steps[entry].childWrites ?? [])].map((w) => {
    if (!w.endsWith("/*") || !w.startsWith(RUNS_ROOT) || w.length <= RUNS_ROOT.length + 2) throw new Error(`permission.json's step ${entry} writes ${w}, which no root half grants: every grant lies under ${RUNS_ROOT}`);
    return w.slice(0, -2);
  });
}
/// Whether a line keeps sudo inside its root half: exactly a line that starts the sandbox, whose
/// sandbox.sh calls sudo for its own root half; every other line runs with no_new_privs.
export const keepsSudo = (args) => /(?:^|\s)--sandbox "\$SANDBOX"(?:\s|$)/.test(args);
/// The variable a step's shell reads the host's namespaces into, before the root half, and the
/// line passes to node by this name and form (MENTE_HOST_NS, which the start check reads).
export const HOST_NS = 'MENTE_HOST_NS="$host_ns"';
/// The lines a step's shell runs right before a line through the root half, in order: the host's
/// namespaces, a token drawn from /dev/urandom, the stop of the runner's workflow commands by it,
/// so that nothing the step prints is read as one, and each directory the root half binds, made
/// the runner's user's; and the one line it runs right after, whatever the line's status, which
/// starts them again. The token is a shell variable: env -i keeps it out of the step, and the step's
/// own PID namespace keeps the shell's /proc out of its sight.
export const entryPrelude = (dirs) => [
  'host_ns="$(/usr/bin/readlink /proc/self/ns/pid),$(/usr/bin/readlink /proc/self/ns/mnt),$(/usr/bin/readlink /proc/self/ns/net),$(/usr/bin/readlink /proc/self/ns/ipc)"',
  'token="$(/usr/bin/od -An -N16 -tx1 /dev/urandom)"',
  'token="${token//[!0-9a-f]/}"',
  'echo "::stop-commands::$token"',
  ...(dirs.length === 0 ? [] : [`/usr/bin/mkdir -p -- ${dirs.map((d) => `"${d}"`).join(" ")}`]),
];
export const ENTRY_EPILOGUE = 'echo "::$token::"';
/// The caller a root half watches (the Fable final pass of PR 260, F2; B of V3's guard): on a
/// timeout or a cancellation the runner signals the step's shell alone, by its PID, SIGINT, then
/// SIGTERM, then SIGKILL, and never the sudo the shell waits for. So every line that enters a root
/// half names the shell it runs in, first: the root half checks, as root, that it is one of its
/// ancestors and a process of the runner's user, holds a pidfd of it from a watcher of root's, and
/// stops itself once the shell is gone, whatever ended it, with no window between the shell's end
/// and its own, and nothing of the runner's user trusted to relay it (benchmark/harness/step-root.sh).
/// This replaces PR 260's ENTRY_GUARD, a process of the runner's user that polled the shell and
/// signalled the sudo it had last seen, which left a window for a root half started last.
export const STEP_CALLER = '--caller "$$"';

/// The entries whose line the sandbox check's plants surround (benchmark/harness/sandbox-check.ts).
export const CANARY_ENTRIES = new Set(["sandbox-check", "sandbox-check-host"]);
/// The marker each plant holds, which stands in for the API key (MARKER of sandbox-check.ts).
export const CANARY_MARKER = "BENCH-DRIVER-MARKER-7f3a91c2";
/// The value of the option `name` in a line's arguments, as its shell writes it.
const optionValue = (args, name) => new RegExp(`(?:^|\\s)--${name}\\s+("[^"]*"|[^\\s"]+)`).exec(args)?.[1];
/// The lines a step's shell runs right before the sandbox check's line, and before the root half's
/// prelude, in order, so that the check writes nothing outside its grants (K-c of Step 3b): no
/// broker's directory yet, as the check runs before the broker starts; its output and its write
/// probe made fresh, which the root half then binds; the credential under HOME, the held-out stand-in
/// in the workspace and another run's record in its output, each holding the marker, which the check
/// refuses to start without; the host's pathname sockets listed into its output, since the step's
/// own network namespace shows none in /proc/net/unix; and the stand-in broker, a listener at the
/// broker's own socket that is a system binary, no code of the repository, which the shell keeps by
/// its pid, its directory and socket open to every uid, so that only the sandbox's cover of the
/// broker's directory, and not the run's own uid, stands between the confined canary and it (the
/// Fable final pass of PR 258, its finding F3). A change to any of them is refused.
export function canaryPlant(args) {
  const out = optionValue(args, "out");
  const probe = optionValue(args, "write-probe");
  const canary = optionValue(args, "canary");
  const record = `${out.slice(0, -1)}/held-out/held-out-1-rust-model-1"`;
  return [
    'if [ -e "$RUNNER_TEMP/broker" ] || [ -L "$RUNNER_TEMP/broker" ]; then echo "$RUNNER_TEMP/broker exists: the sandbox check runs before the broker starts"; exit 1; fi',
    `/usr/bin/rm -rf -- ${out} ${probe} ${canary}`,
    `/usr/bin/mkdir -p -- ${record} ${probe} ${canary} "$HOME/.config" "$GITHUB_WORKSPACE/.held-out-stand-in/tasks"`,
    `for f in "$HOME/.config/bench-sandbox-canary-marker" "$GITHUB_WORKSPACE/.held-out-stand-in/tasks/held-out-task.md" ${record.slice(0, -1)}/record.json"; do echo ${CANARY_MARKER} > "$f"; done`,
    `/usr/bin/awk 'NR > 1 && substr($8, 1, 1) == "/" { print $8 }' /proc/net/unix > ${out.slice(0, -1)}/host-sockets.txt"`,
    '/usr/bin/mkdir -m 0755 -- "$RUNNER_TEMP/broker"',
    '/usr/bin/nc -lkU "$RUNNER_TEMP/broker/socket" < /dev/null > /dev/null 2>&1 &',
    "listener=$!",
    'for _ in $(/usr/bin/seq 100); do if [ -S "$RUNNER_TEMP/broker/socket" ]; then break; fi; /usr/bin/sleep 0.1; done',
    '[ -S "$RUNNER_TEMP/broker/socket" ]',
    '/usr/bin/chmod 0666 -- "$RUNNER_TEMP/broker/socket"',
  ];
}
/// The lines a step's shell runs right after the sandbox check's line, and after the root half's
/// epilogue, whatever the line's status: the stand-in broker stopped, the plants and the write
/// probe removed, and the broker's directory shown gone, so that no planted pid file or directory
/// there reaches start-broker.sh or stop-broker.sh.
export function canaryClean(args) {
  return [
    'kill "$listener" 2> /dev/null || true',
    'wait "$listener" 2> /dev/null || true',
    `/usr/bin/rm -rf -- "$RUNNER_TEMP/broker" "$HOME/.config/bench-sandbox-canary-marker" "$GITHUB_WORKSPACE/.held-out-stand-in" ${optionValue(args, "write-probe")} ${optionValue(args, "canary")}`,
    'if [ -e "$RUNNER_TEMP/broker" ] || [ -L "$RUNNER_TEMP/broker" ]; then echo "$RUNNER_TEMP/broker is still there"; exit 1; fi',
  ];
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
/// `args`, in the job whose pinned pairs are `pinned`, passing the names of `passed`. Unless the
/// entry is a host one (isHost), first: its standard input /dev/null, which the root half requires to be a pipe, a
/// socket or a character device, as it does the step's output, so that no descriptor reopens a file
/// on a writable mount; through the root half by sudo, keeping sudo exactly where keepsSudo says,
/// binding writable exactly the directories of the step's writes (writeDirs); then under env -i
/// with the job's pinned lines in their order, then each passed name as the job has it, and the
/// runtime's two, so that no NODE_OPTIONS or other variable of the job's environment reaches node;
/// the Node of nodePath; the options stepOptions (lib/policy-runtime.mjs) builds from the entry, as
/// quoteOption writes them, which the preload requires node's options to equal: no code from
/// strings, the permission model with workers for node's loader thread, the entry's reads and
/// writes, a child process exactly where it names a spawner, and the preload, which loads only the
/// entry's files, its builtins, and node:child_process only from its spawners; then the script and
/// its arguments. Beside the job's names, a line through the root half passes the host's namespaces
/// (HOST_NS), which the preload's start check compares with the step's own.
export function nodeWords(permission, { pinned, passed }, [entry, args]) {
  const s = permission.steps[entry];
  const host = isHost(permission, entry);
  return [
    ...(host ? [] : ["< /dev/null /usr/bin/sudo -n", STEP_ENTRY, STEP_CALLER, ...(keepsSudo(args) ? ["--keep-sudo"] : []), ...writeDirs(permission, entry).flatMap((d) => ["--write", `"${d}"`]), "--"]),
    "/usr/bin/env -i",
    ...pinned.map(([name, value]) => `${name}=${value}`),
    ...Object.entries(s.env ?? {}).map(([name, value]) => `${name}=${value}`),
    ...passed.map((name) => `${name}="$${name}"`),
    ...(host ? [] : [HOST_NS]),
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
/// the step's report (STATUS_REPORTS) and its last line, `exit "$status"`. Every line through the
/// root half carries it, so that ENTRY_EPILOGUE runs whatever the line's status.
export const KEEP_STATUS = " || status=$?";

const SANDBOX_CHECK_ARGS = '--odin "$ODIN" --sandbox "$SANDBOX" --out "$RUNNER_TEMP/runs/sandbox-check" --write-probe "$RUNNER_TEMP/runs/write-probe" --canary "$RUNNER_TEMP/runs/canary"';
const SANDBOX_CHECK_HOST_ARGS = '--odin "$ODIN" --sandbox "$SANDBOX" --out "$RUNNER_TEMP/runs/sandbox-check-host" --write-probe "$RUNNER_TEMP/runs/write-probe-host" --canary "$RUNNER_TEMP/runs/canary-host" --host';
const BENCH_ARGS = '--budget "$BUDGET" --models "$MODELS" --languages "$LANGUAGES" --milestone "$MILESTONE" --runs "$RUNS" --tasks "$TASKS" --mn "$RUNNER_TEMP/bin/mn" --odin "$ODIN" --sandbox "$SANDBOX" "${held_out[@]}" --out "$RUNNER_TEMP/runs/bench" --broker "$RUNNER_TEMP/broker/socket"';
/// The benchmark's shards (benchmark/harness/bench-plan.ts): the bench step runs its line once for
/// each, in the one loop SHARD_LOOP pins, and the merge reads as many.
export const BENCH_SHARDS = 8;
/// The argument a sharded line ends with, its shard named by the loop's variable.
export const SHARD_ARG = ` --shard "$shard/${BENCH_SHARDS}"`;
/// The one form in which a node line through the root half runs in the background, each shard's
/// root half beside the others (V3 of the gate classes' design, which lets two root halves of one
/// shell run at once): the lines right before it, the suffix it ends with, and the lines right
/// after it, each read with its indentation taken off. The step's status is the first failing
/// shard's by its index, as one process kept its first failure (L4 of the first review of PR 261),
/// kept by the wait, so that ENTRY_EPILOGUE and the report run whatever it is, and the
/// step's last line ends with it. Each shard's root half names the step's shell as its caller, so
/// a timeout that ends the shell ends every shard.
export const SHARD_LOOP = {
  before: ["pids=()", `for shard in ${[...Array(BENCH_SHARDS).keys()].join(" ")}; do`],
  suffix: " &",
  after: ['pids+=("$!")', "done", 'for pid in "${pids[@]}"; do', 'wait "$pid" || { s=$?; [ "$status" != 0 ] || status=$s; }', "done"],
};
/// Whether a line's arguments make it a shard of the loop.
export const isSharded = (args) => args.endsWith(SHARD_ARG);
/// The line a sharded line stands for outside the loop: its plan runs once, with no shard.
export const unsharded = ([entry, args]) => [entry, isSharded(args) ? args.slice(0, -SHARD_ARG.length) : args];
const MERGE_ARGS = `--shards ${BENCH_SHARDS} --models "$MODELS" --languages "$LANGUAGES" --milestone "$MILESTONE" --runs "$RUNS" --tasks "$TASKS" "\${held_out[@]}" --out "$RUNNER_TEMP/runs/bench"`;
const PRELIM_ARGS = '--sandbox "$SANDBOX" --mn "$RUNNER_TEMP/bin/mn" --tasks "$TASKS" --runs "$RUNS" --budget "$BUDGET" --out "$RUNNER_TEMP/runs/prelim" --broker "$RUNNER_TEMP/broker/socket"';
const PROBE_ARGS = '--runs "$RUNS" --budget "$BUDGET" --out "$RUNNER_TEMP/runs/probe" --broker "$RUNNER_TEMP/broker/socket"';
/// How a step that calls the API, or checks the held-out set, reads when it fails: its line ends
/// with `|| status=$?`, the one suffix a gate command may carry, then the step reports its status by
/// this line, by its entry, and ends with `exit "$status"`. A refusal of the runtime is named as one
/// (REFUSED_STATUS of lib/policy-runtime.mjs, a report, not a boundary: no script of a secret step
/// ends with 97 itself). The held-out check's own messages could name held-out tasks, so its line
/// sends them nowhere and only its verdict reaches the log.
export const STATUS_REPORTS = new Map([
  ["sandbox-check", 'case "$status" in 96) echo "the runtime refused to start the step" ;; 97) echo "the runtime refused a load" ;; esac'],
  ["bench", 'case "$status" in 96) echo "the runtime refused to start the step" ;; 97) echo "the runtime refused a load" ;; esac'],
  ["bench-merge", 'case "$status" in 96) echo "the runtime refused to start the step" ;; 97) echo "the runtime refused a load" ;; esac'],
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
      ["check", '--held-out held-out-set --held-out-commit "$HELD_OUT_COMMIT" > /dev/null 2>&1'],
      ["bench", `${BENCH_ARGS}${SHARD_ARG}`],
      ["bench-merge", MERGE_ARGS],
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
/// Every other line a run step of a secret job may hold, exactly (plant 13x, default-deny; the first
/// review of PR 258, its finding M3): the policy derives each node line, the prelude and epilogue
/// around it, the sandbox check's plants and their removal and each status's report, and pins whole
/// the steps of LOCK_STEP, STEP_CHECK_STEP, BROKER_STEP, HELD_OUT_STEP, ALONE_STEP,
/// REMOVE_HELD_OUT_STEP and the records' copy and upload; a line of a secret job is one of those or
/// one of these, whatever it runs.
export const SECRET_LINES = new Set([
  // Before the lock: the toolchains' places and their install.
  'echo "RUSTUP_HOME=$RUNNER_TEMP/rustup" >> "$GITHUB_ENV"',
  'chmod +x "$RUNNER_TEMP/bin/mn"',
  'bash benchmark/harness/install-toolchains.sh "$RUNNER_TEMP/odin"',
  // The held-out commit, read from corpus.lock.
  `echo "commit=$(awk '$1 == "held-out" { print $3 }' benchmark/corpus.lock)" >> "$GITHUB_OUTPUT"`,
  // The status a step through the root half keeps and ends with, and the bench's held-out option.
  "status=0",
  'exit "$status"',
  "held_out=()",
  'if [ "$HAS_HELD_OUT" = true ]; then held_out=(--held-out held-out-set); fi',
  // The broker's stop, and the lock checked again at the end.
  "bash benchmark/harness/stop-broker.sh",
  "bash benchmark/harness/lock-sudo.sh --check",
]);
/// A line of SECRET_NODE_LINES by its job and entry.
const secretLine = (job, entry) => SECRET_NODE_LINES.get(job).find(([e]) => e === entry);
/// The FIFO the harness's job hands the held-out check, on the fixture set, as its standard error:
/// the root half takes a FIFO there and refuses a file, and a reader the step started itself, whose
/// pid it holds, copies it to a file and is waited for. A process substitution would not do: bash
/// makes it in the child it forks for an external command, so the step never learns its pid and
/// cannot wait for it (PR 258's sixth run).
export const HELD_OUT_CHECK_FIFO = '"$RUNNER_TEMP/held-out-check.fifo"';
/// The lines the harness's job runs on every change, which holds no secret, each as [the secret job
/// whose environment it runs in, its line]: the sandbox check for real, through the root half as the
/// secret jobs run it and once on the host (sandbox-check-host), where its control must reach the
/// network, so that the sandbox's own network namespace stays proven where no step's namespace
/// holds it; each script that calls the API as a plan of its secret line (planOf), with the
/// arguments of its run; the benchmark and the preliminary run by their secret lines, against the
/// stub broker (benchmark/harness/stub-broker.ts), with one task and one run; and the corpus checker
/// on the public corpus and on a fixture set of the held-out set's shape, whose standard error the
/// job compares through a FIFO, since the root half takes no regular file as
/// a descriptor, and which the step waits for before it reads the file. So every
/// grant, the preload and each derived configuration load, spawn and write on every pull request;
/// what no pull request reaches is named in the register (policy-runtime-judge).
export const HARNESS_NODE_LINES = new Map([
  [
    "harness.yml#fixtures",
    [
      ["benchmark.yml#bench", secretLine("benchmark.yml#bench", "sandbox-check")],
      ["benchmark.yml#bench", ["sandbox-check-host", SANDBOX_CHECK_HOST_ARGS]],
      ["benchmark.yml#bench", planOf(unsharded(secretLine("benchmark.yml#bench", "bench")))],
      ["prelim.yml#prelim", planOf(secretLine("prelim.yml#prelim", "prelim"))],
      ["probe.yml#write", planOf(secretLine("probe.yml#write", "probe"))],
      ["benchmark.yml#bench", ["check", ""]],
      ["benchmark.yml#bench", ["check", `--held-out held-out-set --held-out-commit "$HELD_OUT_COMMIT" 2> ${HELD_OUT_CHECK_FIFO}`]],
      ["benchmark.yml#bench", secretLine("benchmark.yml#bench", "bench")],
      ["benchmark.yml#bench", secretLine("benchmark.yml#bench", "bench-merge")],
      ["prelim.yml#prelim", secretLine("prelim.yml#prelim", "prelim")],
      ["probe.yml#write", secretLine("probe.yml#write", "probe")],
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
/// that the removal failed and the upload went on). Every place a held-out run writes lies under
/// these two: the set itself, and bench's `held-out`, which holds the held-out runs' records and,
/// in each shard's `held-out/work-<i>`, their builds (the first review of PR 260, M1), as a harness
/// test checks; the tree is made writable first, since a program may leave a directory of its build
/// unwritable, and anything still there after the removal fails the step, so that the copy, which
/// waits on it, never runs. Each shard of bench removes its `held-out/work-<i>` whole at its end, so
/// finding one here means a held-out build was left, by a timeout, a kill or a build directory bench could not remove: the step
/// removes it with the rest and says so in its output `left`, and HELD_OUT_LEFT_STEP, after the
/// upload, fails the job on it. Failing this step instead would lose the public records of such a
/// run, since the copy waits on its success (the verification of PR 260, and its second, N1).
export const REMOVE_HELD_OUT_STEP = {
  name: "Remove the held-out set from the runner",
  id: "removal",
  if: "always()",
  // Its first line sends everything the step and its commands print to /dev/null, and keeps the
  // log as descriptor 3, where only the step's own fixed messages go: the tree it walks holds names
  // a held-out program chose, which a tool's message about an entry it cannot remove would print
  // into the public log (the Fable final pass of PR 260, F1). A failed command goes on to the check
  // that names only the two fixed places.
  run:
    "exec 3>&1 > /dev/null 2>&1\n" +
    'left=false; for w in "$RUNNER_TEMP/runs/bench/held-out"/work*; do if [ -e "$w" ] || [ -L "$w" ]; then left=true; fi; done\n' +
    'chmod -R u+rwX -- held-out-set "$RUNNER_TEMP/runs/bench/held-out" || true\n' +
    'rm -rf -- held-out-set "$RUNNER_TEMP/runs/bench/held-out" || true\n' +
    'for p in held-out-set "$RUNNER_TEMP/runs/bench/held-out"; do if [ -e "$p" ] || [ -L "$p" ]; then echo "$p is still there" >&3; exit 1; fi; done\n' +
    'if $left; then echo "left=true" >> "$GITHUB_OUTPUT"; fi\n',
};
/// The line that opens REMOVE_HELD_OUT_STEP, and the one form a line of it may print in: an echo of
/// fixed text, or of the loop's own variable over the two fixed places, to descriptor 3.
export const MUTED_STEP_OPENING = "exec 3>&1 > /dev/null 2>&1";
export const OWN_MESSAGE = /^echo "(?:[^"$`\\]|\$p\b)*" >&3$/;

/// The step right after the upload of a job that checks the held-out set out which fails the job
/// when REMOVE_HELD_OUT_STEP found and removed a held-out build tree bench left: the records are
/// copied and uploaded first, and the run still fails (the second verification of PR 260, N1).
export const HELD_OUT_LEFT_STEP = {
  name: "Fail on a held-out build tree the run left",
  if: "always() && steps.removal.outputs.left == 'true'",
  run: 'echo "the run left a held-out build tree in $RUNNER_TEMP/runs/bench/held-out, which bench removes at its end; the removal took it"\nexit 1\n',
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
  ["probe", '"$RUNNER_TEMP/runs/probe"'],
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
