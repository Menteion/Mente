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
// env -i, which the policy holds equal to its derived line (nodeLineProblems). Then it fixes the
// line's environment, arguments and platform, wraps the members that end the process so that an
// early end always fails, registers the hooks (policy-hooks.mjs) on node's loader thread, where
// nothing the run patches reaches them, freezes the builtins it lists and locks globalThis, and
// last keeps of `process` only the members PROCESS_KEPT names, locked. node:module and node:worker_threads are never
// builtins a configuration may list (RUNTIME_BUILTINS), so no module after this one can register a
// hook or start a thread.

import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXITS, FROZEN_LISTS, LOCKED_VALUES, PROCESS_KEPT, PROCESS_WRITABLE, REFUSED_STATUS, START_REFUSED_STATUS, namespaceProblems, parseGrant, runtimeConfig, runtimeRules, startProblems, stepOptions } from "./lib/policy-runtime.mjs";

// The one way the preload reaches a builtin it does not import, taken before anything runs: the walk
// at its end deletes it, and the preload's own import of a builtin a step judges by its importer
// (node:net, through netFiles) would be refused by the hooks.
const builtin = process.getBuiltinModule;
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

// Defense in depth, never the boundary (G1 (c) of the design of step 3b): with --frozen-intrinsics,
// which every line carries, the default export of each builtin the configuration lists is frozen
// deeply over its own data properties, but never into a function's `prototype`, which node's own
// modules assign to after load (node:_http_server:674 assigns Server.prototype.close over net's);
// and each own property of globalThis is read once and stands as that value, non-writable and
// non-configurable, on a globalThis that takes no new one. What stays writable is pinned by the
// inventory of the run tests (G5), not assumed.
const frozen = new Set();
const freeze = (value) => {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || frozen.has(value)) return;
  frozen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof value === "function" && key === "prototype") continue;
    const d = Reflect.getOwnPropertyDescriptor(value, key);
    if ("value" in d) freeze(d.value);
  }
  Object.freeze(value);
};
for (const name of config.builtins) freeze(builtin(`node:${name}`));
// Reading a lazy global loads its module, which may add members to globalThis (undici, read for
// fetch, adds its dispatcher's symbols): the pass is repeated until none is left unlocked.
for (let open = true; open; ) {
  open = false;
  for (const key of Reflect.ownKeys(globalThis)) {
    const d = Reflect.getOwnPropertyDescriptor(globalThis, key);
    if (!d.configurable && !d.writable) continue;
    const value = globalThis[key];
    Object.defineProperty(globalThis, key, { value, writable: false, configurable: false });
    open = true;
  }
}
Object.preventExtensions(globalThis);
// A name defined on globalThis's prototype would resolve as a global: the chain is frozen too.
for (let o = Object.getPrototypeOf(globalThis); o !== null; o = Object.getPrototypeOf(o)) Object.freeze(o);

// `process` by an allowlist (G2 of the design of step 3b): every own member PROCESS_KEPT does not
// name is deleted, whatever node adds later; each kept one is locked, non-configurable, and a data
// member non-writable unless node itself writes it (PROCESS_WRITABLE); then `process` takes no new
// member. A member node holds that cannot be deleted, and is not kept, refuses the start: a node
// that differs from the one the list was measured on.
const unkept = [];
for (const key of Reflect.ownKeys(process)) {
  const name = String(key);
  const d = Reflect.getOwnPropertyDescriptor(process, key);
  if (!PROCESS_KEPT.has(name)) {
    if (!Reflect.deleteProperty(process, key)) unkept.push(name);
    continue;
  }
  // A data member node made non-configurable but writable still takes non-writable.
  if (!Reflect.defineProperty(process, key, "value" in d ? { writable: d.writable && PROCESS_WRITABLE.includes(name), configurable: false } : { configurable: false })) unkept.push(name);
}
Object.preventExtensions(process);
if (unkept.length > 0) {
  process.stderr.write(`the runtime may not start: process holds ${unkept.join(", ")}, which it can neither delete nor lock as PROCESS_KEPT says\n`);
  call(originals.reallyExit, process, START_REFUSED_STATUS);
}
