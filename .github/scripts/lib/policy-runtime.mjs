// The workflow policy's runtime (policy-runtime-judge in docs/design-review.md, page A of the gate
// classes): what the policy's tests may load and do, as data and pure functions, shared by the
// launcher (policy-judge.mjs, through policy-launch.mjs), the preload it starts each test file with
// (policy-preload.mjs), the hooks the preload registers on node's loader thread (policy-hooks.mjs)
// and the tests that plant each route the runtime refuses (policy-run.test.mjs). No side effect runs
// on import.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/// The builtins a module of the policy may load, by name after `node:`: what the policy and its
/// libraries import, and nothing that starts a process or a thread, loads code another way
/// (`module`, `vm`, `v8`, `wasi`), or opens a debugger, a socket or a database. Default-deny: a
/// builtin not listed is refused, whatever node adds later.
export const BUILTINS = new Set(["assert", "assert/strict", "crypto", "fs", "os", "path", "test", "url", "util"]);

/// Every builtin a configuration of the runtime may list, by name after `node:`, each with its
/// reason: the policy's (BUILTINS) and those the node steps of the secret jobs import. A closed set
/// of what is admitted, so `child_process` (loaded by a configuration's spawners alone), `module`,
/// `vm`, `worker_threads`, `inspector`, `wasi` and whatever node adds later are never in it.
export const RUNTIME_BUILTINS = new Map([
  ["assert", "the policy's tests assert"],
  ["assert/strict", "the policy's tests assert"],
  ["crypto", "digests: the policy's pins and the corpus checker's lock"],
  ["fs", "files read, and written where the permission model grants it"],
  ["net", "the benchmark's scripts reach the broker over its Unix socket"],
  ["os", "the policy's tests make their temporary directories"],
  ["path", "paths"],
  ["test", "the policy's tests are node:test's"],
  ["url", "file URLs"],
  ["util", "the policy's tests compare values"],
]);

/// The own members of `process` the preload keeps, by `String(key)`, each with its reason: what read
/// it in a run of the policy's tests or of a secret step (G2 of the design of step 3b). Every other
/// own member, whatever node adds later, becomes before any module runs a non-configurable accessor
/// with no setter whose getter throws and names it: an allowlist, so `binding`, `_linkedBinding`,
/// `getBuiltinModule`, `dlopen`, `execve`, `report`, `kill`, `_kill`, `_debugProcess`,
/// `_getActiveHandles`, `chdir`, `loadEnvFile`, `stdin`, `execPath` and the rest throw at the read
/// with no list of them. A deleted member would read as `undefined`, which a guard such as `typeof`
/// takes for "this platform lacks it", and a value planted on the prototype chain would answer for
/// it (F3 of the design review of step 3b-2). Each kept member is locked (non-configurable, and a
/// data member non-writable unless PROCESS_WRITABLE names it), and its value frozen unless
/// PROCESS_OPEN names it; a kept member that is absent, outside PROCESS_POSIX on Windows, refuses
/// the start, so that no guard in a reader takes its absent branch in a run that started. Then
/// `process` takes no new member and its own prototype object is frozen.
/// Measured with node 24.22.1 (the preload's reads replaced by accessors that record their first
/// reader), and held by the harness, which runs every secret step's line under the lock on every
/// change; `getuid` the measurement cannot see on Windows, where node has none, and the step's code
/// reads it.
export const PROCESS_KEPT = new Map([
  ["env", "the line's environment, the frozen snapshot (R3): every step's options and node's loader (node:internal/modules/esm/loader:529)"],
  ["argv", "the line's arguments, a frozen copy (R3): every step's options"],
  ["execArgv", "node's options, a frozen copy (R3): the start check"],
  ["platform", "locked (R3): RUSTC's host table, build.ts"],
  ["arch", "locked (R3): RUSTC's host table, build.ts"],
  ["exit", "wrapped so that an early end fails (EXITS)"],
  ["reallyExit", "wrapped so that an early end fails (EXITS); node's exit calls it"],
  ["exitCode", "non-configurable in node; the run's status, which node:test sets on a failure"],
  ["features", "non-configurable and read-only in node"],
  ["argv0", "non-configurable and read-only in node"],
  ["permission", "non-configurable and read-only in node; the start check's has(). Frozen: has() only answers, and drop() only narrows"],
  ["Symbol(Symbol.toStringTag)", "non-configurable in node"],
  ["stdout", "node's console (node:internal/console/constructor:222) and node:test's reporter (node:internal/test_runner/utils:130). It hands out a net.Socket over the pipe node opened, and its handle: a write reaches only that pipe, held by the step's namespaces (K1, row 8 of the inventory)"],
  ["stderr", "node:test's reporter (node:internal/util/colors:27) and node's warnings; as stdout"],
  ["nextTick", "node's streams (node:internal/streams/readable:1285)"],
  ["_exiting", "process.nextTick (node:internal/process/task_queues:116); node sets it as the process ends"],
  ["hrtime", "node:test (node:internal/test_runner/test:96), in the policy's tests"],
  ["cwd", "path.resolve (node:path:206): build.ts:280, and node:test's harness (node:internal/test_runner/harness:350)"],
  ["_events", "the listeners of process.on (node:events:552)"],
  ["_eventsCount", "the listeners of process.on (node:events:573), which writes it"],
  ["_maxListeners", "process.on (node:events:411)"],
  ["Symbol(kCapture)", "process.emit (node:events:357)"],
  ["Symbol(shapeMode)", "process.removeListener (node:events:694)"],
  ["domain", "a rejection unhandled (node:internal/process/promises:264)"],
  ["_fatalException", "an entry that throws (node:internal/modules/run_main:107)"],
  ["release", "the prefix of node's warnings (node:internal/process/warning:107); frozen names and URLs"],
  ["pid", "the prefix of node's warnings (node:internal/process/warning:107) and node's locks (node:internal/locks:223); a number"],
  ["emitWarning", "node's own warnings, read at 91 places in 53 of its modules (setTimeout's overflow, node:internal/timers:227; an eleventh listener, node:events:606), so that a warning never throws in the middle of an unrelated operation of a paid run (F4 of the design review of step 3b-2); it writes to stderr alone"],
  ["getuid", "step-fs.ts:75, the owner check of every directory a step adopts, which a deleted getuid would skip (POSIX only)"],
]);
/// The kept data members node itself writes after the preload, measured as PROCESS_KEPT is: each
/// stays writable, and the rest of the kept data members are not. Accessors keep their setters.
export const PROCESS_WRITABLE = ["_eventsCount"];
/// The kept members node holds only on some systems: absent on Windows, so not missing there.
export const PROCESS_POSIX = ["getuid"];
/// The kept members whose values node itself changes after the preload, so the preload leaves them
/// unfrozen: G5's inventory lists what each holds open.
export const PROCESS_OPEN = new Map([
  ["stdout", "a net.Socket or a tty stream, whose state node's streams write on every write (node:net:724)"],
  ["stderr", "as stdout"],
  ["_events", "the listeners of process.on, which node:events writes"],
]);

/// The members of `process` the preload fixes before any module runs (R3 of the design of step 3b,
/// the first part of G2): the lists it replaces with frozen copies, and the values it locks as they
/// are; `env` it replaces with a frozen copy of its string entries, with no prototype. Each then
/// stands non-writable and non-configurable, so no module changes what another reads after it.
export const FROZEN_LISTS = ["argv", "execArgv"];
export const LOCKED_VALUES = ["platform", "arch"];

/// The entry points of node's file system and of its sockets, which a step loads only from a file
/// of its `fsFiles` (benchmark/harness/step-fs.ts) and of its `netFiles`
/// (benchmark/harness/step-net.ts): judged by the importer, as node:child_process is by
/// `spawners` (Step 3b, S1, T1 and T4). Default-deny for the rest of node's builtins holds by
/// RUNTIME_BUILTINS, which lists no other way to a file or a socket.
export const FS_ENTRIES = ["fs", "fs/promises"];
export const NET_ENTRIES = ["net"];
/// The module a spawner gets for node:child_process, by its path under the repository root: its
/// namespace is exactly spawnSync and execFileSync, so no ChildProcess exists in a step (V1 (ii)
/// of the design of step 3b). The hooks resolve node:child_process to it for an importer among
/// the spawners, admit the builtin itself for this module alone, and refuse this module to every
/// importer outside the spawners (R2).
export const CHILD_PROCESS_SYNC = ".github/scripts/lib/child-process-sync.mjs";

/// The members that end the process, which the preload replaces with wrappers that always end it
/// with status 1: an early end is a failure, never a run that ended green with its checks unrun.
/// node's `exit` calls `reallyExit` when it is called, so both are wrapped over their originals,
/// never removed.
export const EXITS = ["exit", "reallyExit"];

/// The status a run ends with when the hooks refused a load, even where the script caught the
/// refusal: a report of the failure's kind for a code-owned step, which a script can undo by
/// removing the preload's listener, so never a boundary. The refusal itself throws.
export const REFUSED_STATUS = 97;

/// The status a run ends with when the preload refuses to start it: a configuration it cannot read,
/// a state node reports that its rules refuse, or an anchor its grants name that the environment
/// lacks. Its own status, so that a step's report names a refused start and never reads it as the
/// script's failure (the final pass on 253: the held-out check read status 1 as a mismatch). A
/// report, as REFUSED_STATUS is: no script of a secret step ends with 96 itself.
export const START_REFUSED_STATUS = 96;

/// The options of node 24.22.1 that load code before the main module, in the spellings this list
/// names (`--x v`, `--x=v`): in a test process of the policy, the preload requires them to be
/// exactly one `--import` of itself. A reading aid, not a boundary: node takes spellings no list
/// names (`--experimental_loader`, `--experimental-default-config-file`, the final pass on 251 and
/// 252), and what holds those runs is the launcher's refusal of its own options and of NODE_OPTIONS,
/// which run() would pass to every test process. A secret step's options are judged otherwise: they
/// must equal its line's (stepOptionProblems).
const CODE_LOADING = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader"]);

/// Each code-loading option of `execArgv`, as [option, value].
export function codeLoadingOptions(execArgv) {
  const out = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (!CODE_LOADING.has(name)) continue;
    if (eq >= 0) out.push([name, arg.slice(eq + 1)]);
    else out.push([name, execArgv[++i] ?? ""]);
  }
  return out;
}

/// Whether `value`, the value of an `--import`, names the preload at `self` from `cwd`.
const importsSelf = (value, self, cwd) => (value.startsWith("file:") ? value : pathToFileURL(path.resolve(cwd, value)).href) === self;

/// The flags every run of the runtime starts with: no code from strings, and the permission model
/// with workers for node's loader thread, which the hooks run on, its warning silenced by its code.
/// The policy's test processes (runtimeExecArgv) and each secret step (stepOptions) take them from
/// here.
export const RUNTIME_FLAGS = ["--disallow-code-generation-from-strings", "--permission", "--allow-worker", "--disable-warning=PERM0006", "--frozen-intrinsics"];
/// A child process, where a step's configuration names a spawner, and its warning, which says no
/// more than that the grant is made, silenced by its code.
const CHILD_FLAGS = ["--allow-child-process", "--disable-warning=PERM0002"];
/// The preload as every step's line imports it, from the repository root, its working directory.
export const PRELOAD_IMPORT = "./.github/scripts/policy-preload.mjs";
/// The anchors a grant may start with, each a directory the runner gives: the workspace, the
/// runner's temporary directory and its home.
export const ANCHORS = ["GITHUB_WORKSPACE", "RUNNER_TEMP", "HOME"];
/// A name in a grant's path: letters, digits, `.`, `_` and `-`, an allowlist, so that no
/// character the line's shell reads (a quote, a space, `$`, a backtick, `!`, a glob) stands in a
/// grant; never `.` or `..` alone.
const GRANT_NAME = /^(?!\.+$)[A-Za-z0-9._-]+$/;

/// The parts of `grant`, a place a step may read or write, or null where it has none of the closed
/// forms a grant takes: everything (`*`); or an anchor of ANCHORS (`$NAME`), a posix root (`/`) or
/// a drive (`C:` and one separator throughout), then names of GRANT_NAME, each after a separator,
/// and at most one `*` last. An anchor may stand alone; a root or a drive needs a name or the `*`.
/// The one reader of a grant's form: runtimeConfig refuses what it gives null for, and the policy
/// judges the places of a step's entry by its parts.
export function parseGrant(grant) {
  if (typeof grant !== "string") return null;
  if (grant === "*") return { everywhere: true, anchor: null, root: null, names: [], wildcard: true };
  let anchor = null;
  let root = null;
  let rest;
  let sep = "/";
  const named = /^\$([A-Za-z0-9_]+)(.*)$/s.exec(grant);
  const drive = /^([A-Za-z]:)([\\/].*)$/s.exec(grant);
  if (named !== null) {
    if (!ANCHORS.includes(named[1])) return null;
    [, anchor, rest] = named;
  } else if (grant.startsWith("/")) {
    [root, rest] = ["/", grant];
  } else if (drive !== null) {
    [, root, rest] = drive;
    sep = rest[0];
  } else {
    return null;
  }
  if (rest === "") return { everywhere: false, anchor, root, names: [], wildcard: false };
  if (!rest.startsWith(sep)) return null;
  const names = rest.slice(1).split(sep);
  const wildcard = names.at(-1) === "*";
  if (wildcard) names.pop();
  if (!names.every((n) => GRANT_NAME.test(n))) return null;
  if (anchor === null && names.length === 0 && !wildcard) return null;
  return { everywhere: false, anchor, root, names, wildcard };
}

/// Whether `grant` has one of the closed forms a grant takes (parseGrant).
export const grantForm = (grant) => parseGrant(grant) !== null;

/// The anchors `grants` start with, each once, in ANCHORS' order.
export const grantAnchors = (grants) => ANCHORS.filter((a) => grants.some((g) => parseGrant(g)?.anchor === a));

/// The kernel's files a secret step's preload reads before anything else, to see that the step
/// runs inside its root half's namespaces (namespaceProblems; Step 3b, K-b): each granted to every
/// step's node as a read of exactly that path, which node checks as written, without resolving
/// `/proc/self`. They name the process's own namespaces, interfaces, mounts and limits, and the
/// kernel's core pattern, nothing a run writes.
export const STEP_PROC_READS = [
  "/proc/self/ns/pid",
  "/proc/self/ns/mnt",
  "/proc/self/ns/net",
  "/proc/self/ns/ipc",
  "/proc/self/net/dev",
  "/proc/self/mountinfo",
  "/proc/self/limits",
  "/proc/sys/kernel/core_pattern",
];

/// The namespaces whose identity the start check compares with the host's, in MENTE_HOST_NS's order.
const STEP_NAMESPACES = ["pid", "mnt", "net", "ipc"];
/// The mounts a step's root half makes private and writable, besides its grants.
const STEP_PRIVATE_MOUNTS = ["/tmp", "/run", "/dev/shm", "/dev/mqueue"];
/// The one shared mount a step's root half leaves writable, in a step that keeps sudo: the directory
/// of the sandbox's counter of run uids (RUN_UIDS_DIR in benchmark/harness/step-root.sh, which the
/// harness's tests hold to sandbox-root.sh's RUN_UIDS and to this). It is root's, 0755, its one file
/// 0600, which lock-sudo.sh --check holds, so the step's user writes nothing there.
export const STEP_COUNTER_MOUNT = "/var/lib/mente";

/// A mountinfo field's path, its octal escapes undone.
const mountPath = (field) => field.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

/// Why a secret step's node may not start, from what its preload reads of the kernel (Step 3b, K-b):
/// `hostNs`, MENTE_HOST_NS as the step's shell read it before the root half
/// (`pid:[N],mnt:[N],net:[N],ipc:[N]`), or undefined; `ownNs`, the process's own links of
/// STEP_NAMESPACES; `netDev`, `mountinfo` and `limits`, its /proc/self files; `corePattern`; and
/// `writes`, the directories its options grant. It must run in namespaces of its own (each link
/// differs from the host's; a forged MENTE_HOST_NS passes this reading alone, so the next ones are
/// what hold a start outside), with the loopback alone, every reachable mount read-only but its
/// grants, each rw and nosymfollow, and the root half's private mounts, its core size 0 and the core
/// pattern the lock sets. Each refusal names the reading, never a path an agent chose.
export function namespaceProblems({ hostNs, ownNs, netDev, mountinfo, limits, corePattern, writes }) {
  const problems = [];
  const host = /^pid:\[(\d+)\],mnt:\[(\d+)\],net:\[(\d+)\],ipc:\[(\d+)\]$/.exec(hostNs ?? "");
  if (host === null) {
    problems.push("MENTE_HOST_NS is missing or not pid:[N],mnt:[N],net:[N],ipc:[N]");
  } else {
    for (const [i, ns] of STEP_NAMESPACES.entries()) {
      if (ownNs[ns] === `${ns}:[${host[i + 1]}]`) problems.push(`the step runs in the host's ${ns} namespace`);
      else if (!new RegExp(`^${ns}:\\[\\d+\\]$`).test(ownNs[ns] ?? "")) problems.push(`the step's ${ns} namespace cannot be read`);
    }
  }
  const interfaces = netDev
    .split("\n")
    .slice(2)
    .map((l) => l.split(":")[0].trim())
    .filter((n) => n !== "");
  if (interfaces.length !== 1 || interfaces[0] !== "lo") problems.push(`the step's network holds ${interfaces.length} interfaces, not the loopback alone`);
  const mounts = mountinfo
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const f = l.split(" ");
      return { target: mountPath(f[4] ?? ""), options: (f[5] ?? "").split(",") };
    });
  const reachable = (i) => {
    const t = mounts[i].target;
    return !mounts.slice(i + 1).some(({ target: u }) => u === t || u === "/" || t.startsWith(`${u}/`));
  };
  const granted = new Set();
  for (const [i, { target, options }] of mounts.entries()) {
    if (!reachable(i)) continue;
    if (writes.includes(target)) {
      if (options[0] !== "rw" || !options.includes("nosymfollow")) problems.push(`a grant's mount is not writable with links unfollowed`);
      granted.add(target);
    } else if (!STEP_PRIVATE_MOUNTS.includes(target) && target !== STEP_COUNTER_MOUNT && options[0] !== "ro") {
      problems.push(`the step's mount table holds a writable mount outside its grants`);
    }
  }
  if (mounts.length < 2 || writes.some((w) => !granted.has(w))) problems.push("a grant is no reachable mount of its own, as the root half binds it");
  const core = /^Max core file size\s+(\S+)\s+(\S+)/m.exec(limits);
  if (core === null || core[1] !== "0" || core[2] !== "0") problems.push("the step may write a core file");
  if (corePattern.trim() !== "|/bin/false") problems.push("the kernel's core pattern is not the lock's");
  return [...new Set(problems)];
}

/// A step's exact node options, in order, from its configuration (an entry of
/// benchmark/harness/permission.json's `steps`): RUNTIME_FLAGS, a read of each of STEP_PROC_READS
/// and of each of its `reads`, a
/// write of each of its `writes`, CHILD_FLAGS exactly where it names a spawner, and the import of
/// the preload. `anchor(name)` gives an anchor's text: `$NAME` in the line the policy derives
/// (nodeLine, .github/scripts/policy/secrets.mjs), the directory itself in the preload, which
/// requires node's options to equal these. The one place a step's options are spelled.
export function stepOptions(step, anchor) {
  const place = (g) => {
    const a = parseGrant(g)?.anchor ?? null;
    return a === null ? g : `${anchor(a)}${g.slice(a.length + 1)}`;
  };
  return [
    ...RUNTIME_FLAGS,
    ...STEP_PROC_READS.map((p) => `--allow-fs-read=${p}`),
    ...step.reads.map((g) => `--allow-fs-read=${place(g)}`),
    ...step.writes.map((g) => `--allow-fs-write=${place(g)}`),
    ...(step.spawners.length > 0 ? CHILD_FLAGS : []),
    "--import",
    PRELOAD_IMPORT,
  ];
}

/// Why a secret step may not start with `execArgv`: where it differs from `expected`, its
/// stepOptions, the first position and both values. Equality, so that an option added, dropped,
/// doubled, widened or moved is refused, whatever its spelling.
export function stepOptionProblems(execArgv, expected) {
  const n = Math.max(execArgv.length, expected.length);
  for (let i = 0; i < n; i++) {
    if (execArgv[i] !== expected[i]) return [`the step's options are not its line's: at ${i}, ${execArgv[i] ?? "nothing"} where its line gives ${expected[i] ?? "nothing"}`];
  }
  return [];
}

/// Why a runtime run may not start, checked by the preload before it registers anything, from the
/// state node reports: `has`, `process.permission.has`; `execArgv`; `nodeOptions`, NODE_OPTIONS or
/// undefined; `self`, the preload's own URL; `cwd`, against which a relative `--import` resolves;
/// `child`, whether the configuration names a spawner; `step`, a secret step's stepOptions, which
/// its options must equal (stepOptionProblems), or null for a test process of the policy's, whose
/// own options run() adds to. The run's flags grant workers, for node's
/// loader thread, and a child process exactly where a spawner may start one; `has` answers false
/// for a scope it does not know, so its true answer for `worker` is what shows the scopes are real.
export function startProblems({ has, execArgv, nodeOptions, self, cwd, child = false, step = null }) {
  const problems = [];
  for (const scope of ["addon", "wasi", "inspector"]) if (has(scope) !== false) problems.push(`the run may use ${scope}, which the runtime never grants`);
  if (has("child") !== child) problems.push(child ? "the run may not start a process, which its spawners do" : "the run may start a process, and its configuration names no spawner");
  if (has("worker") !== true) problems.push("the run may not start node's loader thread, which the runtime's hooks run on");
  if (nodeOptions !== undefined) problems.push("NODE_OPTIONS is set, which can grant what the run's flags withhold");
  if (step !== null) {
    if (!importsSelf(PRELOAD_IMPORT, self, cwd)) problems.push(`the step runs from ${cwd}, where ${PRELOAD_IMPORT} is not the preload`);
    return [...problems, ...stepOptionProblems(execArgv, step)];
  }
  const loading = codeLoadingOptions(execArgv);
  if (!(loading.length === 1 && loading[0][0] === "--import" && importsSelf(loading[0][1], self, cwd))) {
    problems.push(`the run loads code before or beside the preload: ${loading.map(([o, v]) => `${o} ${v}`).join(", ") || "none"}`);
  }
  return problems;
}

/// Why the launcher may not start the run: `run()` copies the launcher's own options, NODE_OPTIONS
/// included, into every test process, ahead of the runtime's, so the launcher has none.
export function launcherProblems(execArgv, env) {
  const problems = [];
  if (execArgv.length > 0) problems.push(`the launcher was started with options, which node would pass to every test process: ${execArgv.join(" ")}`);
  if (env.NODE_OPTIONS !== undefined) problems.push("the launcher was started with NODE_OPTIONS, which node would pass to every test process");
  return problems;
}

/// The tracked files the policy may load: those a pattern of GATE_FILES gives the code owner, as
/// paths relative to the repository root.
export function admittedFiles(tracked, gateFiles, owns) {
  return [...tracked].filter((f) => gateFiles.some((p) => owns(p, f))).sort();
}

/// The real path of a `file:` URL, links and junctions resolved, or null where it names no file.
export function realPath(url) {
  try {
    return fs.realpathSync.native(fileURLToPath(url));
  } catch {
    return null;
  }
}

/// The keys a configuration of the runtime may hold: what the preload reads, and, in an entry of
/// benchmark/harness/permission.json's `steps`, the step's script and reads, which its line holds,
/// and `host`, true for a step that runs outside the root half, which the policy lets only the
/// harness's job, which holds no secret, run; and `childWrites`, the directories its root half binds
/// writable for its children alone, which its line grants node no write of (V1 (i) of the design
/// of step 3b: the sandbox check's --canary).
const CONFIG_KEYS = new Set(["files", "builtins", "spawners", "fsFiles", "netFiles", "script", "reads", "writes", "childWrites", "host", "env"]);

/// The names and values an entry's `env` may hold: literals its line passes to node as they stand,
/// so they need no quoting, and no name the runtime reads or a secret's name could take (S2 of the
/// design of step 3b: the canary's variable stands in sandbox-check's line, since the preload's
/// frozen environment refuses the step's own write of it).
export const STEP_ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
export const STEP_ENV_VALUE = /^[A-Za-z0-9._-]+$/;
const STEP_ENV_RESERVED = /^(?:MENTE_|NODE_)|key|token|secret|password|credential/i;

/// What a run of the runtime may load, as the preload reads it from MENTE_RUNTIME (a JSON file) and
/// MENTE_RUNTIME_ENTRY (a key of its `steps`, if given): `files`, paths relative to the repository
/// root with no `..`, the only files it loads; `builtins`, the only builtins, each of
/// RUNTIME_BUILTINS; `spawners`, the files among `files` that alone may load `node:child_process`;
/// and for a step, `fsFiles` and `netFiles`, the files among `files` that alone may load an entry
/// of FS_ENTRIES and of NET_ENTRIES, each required, and never read as "all" when absent, and
/// `reads` and `writes`, the places its line grants, each of a form grantForm takes.
/// The policy's run is written by its launcher; each secret step's is its entry of
/// benchmark/harness/permission.json, which the policy derives from the step's imports. Any other
/// shape is refused, so that a missing or misspelt field never reads as a grant.
export function runtimeConfig(json, entry) {
  const config = entry === undefined ? json : Object.hasOwn(json?.steps ?? {}, entry) ? json.steps[entry] : undefined;
  const name = entry === undefined ? "" : ` ${entry}`;
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (config === null || typeof config !== "object" || Array.isArray(config) || !strings(config.files) || !strings(config.builtins) || !strings(config.spawners)) {
    throw new Error(`the runtime's configuration${name} is not { files, builtins, spawners }`);
  }
  const extra = Object.keys(config).filter((k) => !CONFIG_KEYS.has(k));
  if (extra.length > 0) throw new Error(`the runtime's configuration${name} holds ${extra.join(", ")}, which it does not read`);
  const unlisted = config.builtins.filter((b) => !RUNTIME_BUILTINS.has(b));
  if (unlisted.length > 0) throw new Error(`the runtime's configuration${name} lists builtins RUNTIME_BUILTINS does not: ${unlisted.join(", ")}`);
  const stray = config.files.filter((f) => f === "" || path.isAbsolute(f) || /^[A-Za-z]:/.test(f) || f.split(/[\\/]/).includes(".."));
  if (stray.length > 0) throw new Error(`the runtime's configuration${name} names files outside the repository: ${stray.join(", ")}`);
  const outside = config.spawners.filter((f) => !config.files.includes(f));
  if (outside.length > 0) throw new Error(`the runtime's configuration${name} names spawners it does not load: ${outside.join(", ")}`);
  if (entry !== undefined) {
    if (!strings(config.fsFiles) || !strings(config.netFiles)) throw new Error(`the runtime's configuration${name} does not name its fsFiles and netFiles`);
    const unloaded = [...config.fsFiles, ...config.netFiles].filter((f) => !config.files.includes(f));
    if (unloaded.length > 0) throw new Error(`the runtime's configuration${name} names fsFiles or netFiles it does not load: ${unloaded.join(", ")}`);
    if (!strings(config.reads) || !strings(config.writes)) throw new Error(`the runtime's configuration${name} does not name its reads and writes`);
    if (Object.hasOwn(config, "childWrites") && !strings(config.childWrites)) throw new Error(`the runtime's configuration${name} does not name its childWrites as a list`);
    const bad = [...config.reads, ...config.writes, ...(config.childWrites ?? [])].filter((g) => !grantForm(g));
    if (bad.length > 0) throw new Error(`the runtime's configuration${name} grants places of no form a grant takes: ${bad.join(", ")}`);
  }
  if (entry === undefined && Object.hasOwn(config, "childWrites")) throw new Error(`the runtime's configuration holds childWrites, which only a step holds`);
  if (entry === undefined && (Object.hasOwn(config, "fsFiles") || Object.hasOwn(config, "netFiles"))) throw new Error(`the runtime's configuration holds fsFiles or netFiles, which only a step holds`);
  if (Object.hasOwn(config, "env")) {
    const env = config.env;
    if (entry === undefined || env === null || typeof env !== "object" || Array.isArray(env)) throw new Error(`the runtime's configuration${name} holds env, which only a step may hold, as an object`);
    const badEnv = Object.entries(env).filter(([n, v]) => !STEP_ENV_NAME.test(n) || STEP_ENV_RESERVED.test(n) || typeof v !== "string" || !STEP_ENV_VALUE.test(v));
    if (badEnv.length > 0) throw new Error(`the runtime's configuration${name} passes variables of no form its line takes: ${badEnv.map(([n]) => n).join(", ")}`);
  }
  if (Object.hasOwn(config, "host") && (entry === undefined || config.host !== true)) throw new Error(`the runtime's configuration${name} holds host, which only a step may hold, and only as true`);
  return config;
}

/// The rules the hooks judge by, from a configuration and the real path of the repository root:
/// each file by its path under that real path, its own links unresolved, so that a link a
/// configuration names admits nothing, the hooks judging a URL by its real path. Arrays, so that
/// they cross to node's loader thread. `fsFiles` and `netFiles` are null for the policy's own run,
/// whose configuration names neither, and a step's always has both (runtimeConfig).
export function runtimeRules(config, realRoot) {
  const paths = (files) => files.map((f) => path.join(realRoot, f));
  const only = (files) => (files === undefined ? null : paths(files));
  // A run with spawners loads the substituted module too, which no configuration names: no
  // module imports it by its text, the hooks resolve to it.
  const substitute = config.spawners.length > 0 ? path.join(realRoot, CHILD_PROCESS_SYNC) : null;
  return { admitted: [...paths(config.files), ...(substitute === null ? [] : [substitute])], builtins: [...config.builtins], spawners: paths(config.spawners), substitute, fsFiles: only(config.fsFiles), netFiles: only(config.netFiles) };
}

/// The files that alone may load the builtin `name`, with the name of their list, or null for a
/// builtin judged by its name alone.
function importers(name, rules) {
  if (name === "child_process") return ["spawners", rules.spawners];
  if (FS_ENTRIES.includes(name) && rules.fsFiles !== null) return ["fsFiles", rules.fsFiles];
  if (NET_ENTRIES.includes(name) && rules.netFiles !== null) return ["netFiles", rules.netFiles];
  return null;
}

/// Whether a builtin's URL is judged with its importer, when it resolves, which no load reaches
/// without: its load is not judged again, since node gives a load no importer.
export function judgedByImporter(url, rules) {
  return url.startsWith("node:") && importers(url.slice("node:".length), rules) !== null;
}

/// The URL node:child_process resolves to for the module at `parent` (a real path, or null): the
/// substituted module's, for a module of `rules.spawners`, or null, where the URL resolves as it is
/// and `refusal` judges it.
export function substitution(url, rules, parent) {
  return url === "node:child_process" && parent !== null && rules.substitute !== null && rules.substitute !== undefined && rules.spawners.has(parent) ? pathToFileURL(rules.substitute).href : null;
}

/// Why a URL may not be loaded by the module at `parent` (a real path, or null where node gives
/// none; undefined at a load, where node gives no importer and the importer was judged when the URL
/// resolved), or null when it may, under `rules` (runtimeRules, as Sets): a builtin of `rules.builtins`;
/// `node:child_process` from the substituted module alone (CHILD_PROCESS_SYNC; a spawner's import
/// resolves to that module, `substitution`), and that module from a real path of `rules.spawners`
/// alone, when it resolves; an entry of FS_ENTRIES or
/// NET_ENTRIES, where the rules name `fsFiles` or `netFiles`, from a real path of those alone; or a
/// `file:` URL whose real path is of `rules.admitted`, with no query or fragment, and for a file of
/// `rules.fsFiles` or `rules.netFiles` by exactly the URL of its real path: node keeps one module
/// for each URL, so a query, a fragment or another path to the same file would load a door a second
/// time, with a registry of its own and its builtins granted (the Fable final pass of PR 260, L4).
/// Every other scheme (`data:`, `http:`, `blob:`) is refused.
export function refusal(url, realPathOf, rules, parent = undefined) {
  if (url.startsWith("node:")) {
    const name = url.slice("node:".length);
    if (name === "child_process") return parent !== null && parent !== undefined && parent === rules.substitute ? null : `node:child_process, loaded by ${parent ?? "no module"}, which is not the module a spawner gets in its place, ${CHILD_PROCESS_SYNC}`;
    const by = importers(name, rules);
    if (by !== null && (parent === null || !by[1].has(parent))) return `node:${name}, loaded by ${parent ?? "no module"}, which is none of the run's ${by[0]}`;
    return rules.builtins.has(name) ? null : `the builtin node:${name}, which the run may not load`;
  }
  if (!url.startsWith("file:")) return `${url.split(":")[0]}: URLs, which the run may not load`;
  if (/[?#]/.test(url)) return `${url}, whose query or fragment would load its file as a second module`;
  const real = realPathOf(url);
  if (real === null) return `${url}, which is no file`;
  if (parent !== undefined && real === rules.substitute && (parent === null || !rules.spawners.has(parent))) return `${real}, the module a spawner gets for node:child_process, loaded by ${parent ?? "no module"}, which is none of the run's spawners`;
  const door = [rules.fsFiles, rules.netFiles].some((d) => d !== null && d !== undefined && d.has(real));
  if (door && url !== pathToFileURL(real).href) return `${url}, which names ${real}, a door of the run, by another URL than its own, and would load it a second time`;
  return rules.admitted.has(real) ? null : `${real}, which is no file the run may load`;
}

/// Whether `file` lies in `dir` or is it.
export function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/// The node options each test process runs with: the permission model with no grant to start a
/// process, an addon, WASI or an inspector, and workers for node's loader thread alone, which the
/// hooks run on (no module of the policy may load node:worker_threads); its warning for that grant
/// silenced by its code alone; reads of the repository and of `reads`; writes of `temp` alone; no
/// code generated from strings; and the preload first.
export function runtimeExecArgv({ root, temp, reads, preload }) {
  const all = (dir) => `${dir}${path.sep}*`;
  return [
    ...RUNTIME_FLAGS,
    `--allow-fs-read=${all(root)}`,
    ...reads.map((d) => `--allow-fs-read=${all(d)}`),
    `--allow-fs-read=${all(temp)}`,
    `--allow-fs-write=${all(temp)}`,
    "--import",
    preload,
  ];
}

/// The environment each test process runs in, from `env`: default-deny, the names node needs and
/// the runtime's two, the file of its configuration and the one directory it may write, and so no
/// NODE_OPTIONS, which could grant what the flags withhold.
export function runtimeEnv(env, config, temp, platform) {
  const out = { PATH: env.PATH ?? "", MENTE_RUNTIME: config, MENTE_POLICY_TEMP: temp };
  if (platform === "win32") for (const name of ["SystemRoot", "windir"]) if (env[name]) out[name] = env[name];
  return out;
}

/// What the runner's events (`events`, as node:test's run() gives them, in order) lack to show that
/// every test of every file ran and passed, against `expected`, a Map from each file's absolute path
/// to its exact number of tests: no failure and no output on standard output anywhere; one summary
/// per expected file and none for another, its count equal to the expected one and to the passes
/// counted for it, with nothing failed, cancelled, skipped or todo; and one root summary, the last
/// event, whose counts are the sums.
export function eventProblems(events, expected) {
  const problems = [];
  const passes = new Map();
  const summaries = new Map();
  const roots = [];
  for (const e of events) {
    const data = e.data ?? {};
    if (e.type === "test:stdout") problems.push(`${data.file ?? "a test file"} wrote to standard output: ${JSON.stringify(String(data.message ?? "")).slice(0, 200)}`);
    else if (e.type === "test:fail") problems.push(`${data.name} failed in ${data.file ?? "the run"}: ${data.details?.error?.message ?? "no message"}`);
    else if (e.type === "test:pass") passes.set(data.file, (passes.get(data.file) ?? 0) + 1);
    else if (e.type === "test:summary") {
      if (data.file === undefined) roots.push(e);
      else summaries.set(data.file, [...(summaries.get(data.file) ?? []), data]);
    }
  }
  const clean = (counts) => ["failed", "cancelled", "skipped", "todo"].every((k) => counts?.[k] === 0);
  let total = 0;
  for (const [file, want] of expected) {
    total += want;
    const got = summaries.get(file) ?? [];
    if (got.length !== 1) {
      problems.push(`${file} has ${got.length} summaries, not one: it did not run to its end`);
      continue;
    }
    const { counts, success } = got[0];
    if (counts?.tests !== want) problems.push(`${file} ran ${counts?.tests} tests, not the ${want} the policy's list pins for it`);
    if ((passes.get(file) ?? 0) !== want) problems.push(`${file} passed ${passes.get(file) ?? 0} tests, not the ${want} the policy's list pins for it`);
    if (success !== true || !clean(counts)) problems.push(`${file}'s summary is not clean: ${JSON.stringify(counts)}`);
  }
  for (const file of summaries.keys()) if (!expected.has(file)) problems.push(`${file} ran, but the policy's list pins no count for it`);
  for (const file of passes.keys()) if (!expected.has(file)) problems.push(`tests of ${file ?? "no file"} passed, but the policy's list pins no count for it`);
  if (roots.length !== 1) problems.push(`the run has ${roots.length} root summaries, not one`);
  else {
    if (events.at(-1) !== roots[0]) problems.push("the root summary is not the run's last event");
    const { counts, success } = roots[0].data;
    if (counts?.tests !== total || counts?.passed !== total || success !== true || !clean(counts)) problems.push(`the run's root summary is ${JSON.stringify(counts)}, not ${total} tests all passed`);
  }
  return problems;
}
