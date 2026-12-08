// The runtime's preload (policy-runtime-judge in docs/design-review.md): node runs it with
// `--import` before any other module, under the permission model, in each test process of the
// workflow policy the launcher starts (policy-judge.mjs, lib/policy-launch.mjs) and in each node
// step of a job that holds a secret (benchmark/harness/permission.json, whose line the policy
// derives). It reads its configuration (MENTE_RUNTIME, and MENTE_RUNTIME_ENTRY for a step); then
// it checks the state node reports: no grant but workers and, exactly where the configuration
// names a spawner, a child process, and no NODE_OPTIONS. A secret step's options must equal its
// line's, which stepOptions builds from its configuration as the policy's line does; a test process
// of the policy's must load no code before or beside this one by the options of a list, which is a
// reading aid, not a boundary, since node takes spellings no list names. No check inside the process
// judges a start that earlier code controls: a module loaded before this one (`-r`, a loader, a
// config file's import) can rewrite execArgv to what this one expects, or keep it from running. So
// these checks hold only a start with no module before it, and what keeps such a module out is the
// launcher's refusal of its own options and of NODE_OPTIONS, and each secret step's exact line under
// env -i, which the policy holds equal to its derived line (nodeLineProblems). Then it
// removes the members of `process` that reach past the hooks, wraps those that end the process so
// that an early end always fails, and registers the hooks (policy-hooks.mjs) on node's loader
// thread, where nothing the run patches reaches them. node:module and node:worker_threads are never
// builtins a configuration may list (RUNTIME_BUILTINS), so no module after this one can register a
// hook or start a thread.

import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXITS, FROZEN_LISTS, LOCKED_VALUES, REFUSED_STATUS, REMOVED, START_REFUSED_STATUS, namespaceProblems, parseGrant, runtimeConfig, runtimeRules, startProblems, stepOptions } from "./lib/policy-runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// Every refusal to start, of whatever kind, ends the run here with START_REFUSED_STATUS and its
// reason, before the script or any hook: a configuration it cannot read, a state it refuses, or a
// missing anchor.
const config = (() => {
  try {
    const file = process.env.MENTE_RUNTIME;
    if (!file) throw new Error("policy-preload.mjs: MENTE_RUNTIME names no configuration");
    return runtimeConfig(JSON.parse(fs.readFileSync(path.resolve(ROOT, file), "utf8")), process.env.MENTE_RUNTIME_ENTRY || undefined);
  } catch (e) {
    process.stderr.write(`the runtime may not start: ${e.message}\n`);
    process.exit(START_REFUSED_STATUS);
  }
})();
const entry = process.env.MENTE_RUNTIME_ENTRY || undefined;
// A step's anchors, as its line's shell expanded them: the workspace, the repository root this file
// lies in; the home and the runner's temporary directory, from the environment env -i passed. One
// its grants name that the environment lacks refuses the start, never an empty value.
const anchor = (name) => {
  if (name === "GITHUB_WORKSPACE") return ROOT;
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`the step's grants name $${name}, which its environment does not hold`);
  return value;
};

// A secret step runs inside its root half's namespaces (Step 3b, K1 and K-b): what the kernel
// reports of this process, read through the reads every step's options grant (STEP_PROC_READS).
// Each write grant, and each of the children's writes, which node is granted no write of, is the
// directory the root half bound for it: `<dir>/*` or `<dir>`, never `*`.
// Each refusal names itself as one of this reading (OUTSIDE_ROOT_HALF), a /proc it cannot read
// among them, as on a system that has none.
const OUTSIDE_ROOT_HALF = "the step runs outside its root half";
const inNamespaces = () => {
  const writes = [...config.writes, ...(config.childWrites ?? [])].map((g) => {
    const parts = parseGrant(g);
    if (parts === null || parts.everywhere) throw new Error("the step writes everywhere, which no root half grants");
    const base = parts.anchor === null ? parts.root : anchor(parts.anchor);
    return path.posix.join(base, ...parts.names);
  });
  let readings;
  try {
    readings = {
      ownNs: Object.fromEntries(["pid", "mnt", "net", "ipc"].map((ns) => [ns, fs.readlinkSync(`/proc/self/ns/${ns}`)])),
      netDev: fs.readFileSync("/proc/self/net/dev", "utf8"),
      mountinfo: fs.readFileSync("/proc/self/mountinfo", "utf8"),
      limits: fs.readFileSync("/proc/self/limits", "utf8"),
      corePattern: fs.readFileSync("/proc/sys/kernel/core_pattern", "utf8"),
    };
  } catch (e) {
    return [`${OUTSIDE_ROOT_HALF}: what the kernel reports of it could not be read (${e.message})`];
  }
  return namespaceProblems({ hostNs: process.env.MENTE_HOST_NS, writes, ...readings }).map((p) => `${OUTSIDE_ROOT_HALF}: ${p}`);
};

const problems = (() => {
  try {
    const start = startProblems({
      has: (scope) => process.permission?.has(scope),
      execArgv: process.execArgv,
      nodeOptions: process.env.NODE_OPTIONS,
      self: import.meta.url,
      cwd: process.cwd(),
      child: config.spawners.length > 0,
      step: entry === undefined ? null : stepOptions(config, anchor),
    });
    // A host step (`"host": true`), which the policy lets only the harness's job run, runs outside
    // the root half, so its namespaces are the host's.
    return entry === undefined || config.host === true || start.length > 0 ? start : inNamespaces();
  } catch (e) {
    return [e.message];
  }
})();
if (problems.length > 0) {
  process.stderr.write(`the runtime may not start: ${problems.join("; ")}\n`);
  process.exit(START_REFUSED_STATUS);
}

const rules = runtimeRules(config, fs.realpathSync.native(ROOT));

for (const name of REMOVED) {
  Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false, enumerable: false });
}

// The line's own environment, arguments and platform, fixed before any module of the step runs:
// the environment a frozen copy of its string entries with no prototype, the arguments frozen
// copies, the platform and the architecture as they are, each non-writable and non-configurable,
// so that no module that evaluates before another can change what that one reads, a tool's
// directory, an option or the host it chooses a binary for (R3 of the design of step 3b, the
// first part of G2).
const snapshot = Object.create(null);
for (const [name, value] of Object.entries(process.env)) if (typeof value === "string") snapshot[name] = value;
Object.defineProperty(process, "env", { value: Object.freeze(snapshot), writable: false, configurable: false, enumerable: true });
for (const name of FROZEN_LISTS) {
  Object.defineProperty(process, name, { value: Object.freeze([...process[name]]), writable: false, configurable: false, enumerable: true });
}
for (const name of LOCKED_VALUES) {
  Object.defineProperty(process, name, { value: process[name], writable: false, configurable: false, enumerable: true });
}

// The flag the hooks set when they refuse a load, read when the run ends, through a function taken
// now. The status it gives is a report (REFUSED_STATUS), not a boundary.
const flag = new Int32Array(new SharedArrayBuffer(4));
const atomicsLoad = Atomics.load;
const refused = () => atomicsLoad(flag, 0) === 1;

// Each over its original, taken now: node's exit calls reallyExit when it is called. Whatever the
// status asked for, the process ends with 1, or REFUSED_STATUS after a refusal.
const originals = Object.fromEntries(EXITS.map((name) => [name, process[name]]));
const call = Function.prototype.call.bind(Function.prototype.call);
for (const name of EXITS) {
  const value = () => call(originals[name], process, refused() ? REFUSED_STATUS : 1);
  Object.defineProperty(process, name, { value, writable: false, configurable: false, enumerable: false });
}

// The first listener of the exit event: a run whose load was refused ends with REFUSED_STATUS.
process.on("exit", () => {
  if (refused()) process.exitCode = REFUSED_STATUS;
});

register("./policy-hooks.mjs", { parentURL: import.meta.url, data: { ...rules, flag: flag.buffer } });
