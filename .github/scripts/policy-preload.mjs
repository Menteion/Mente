// The workflow policy's preload (policy-runtime-judge in docs/design-review.md): node runs it with
// `--import` before any test module, in each test process the launcher starts under the permission
// model (policy-judge.mjs, policy-launch.mjs). First it checks the state node reports: no grant but
// workers, no NODE_OPTIONS, and no option that loads code before or beside it. A module loaded before
// this one could hide itself from that state, so the check holds only a start with no module before
// it; the launcher's refusal of its own options and of NODE_OPTIONS keeps such a module out. Then it
// removes the members of `process` that reach past the hooks, wraps those that end the process so
// that an early end always fails, and registers the hooks (policy-hooks.mjs) on node's loader
// thread, where nothing the run patches reaches them. node:module and node:worker_threads are no
// builtins of BUILTINS, so no module after this one can register a hook or start a thread.

import fs from "node:fs";
import { register } from "node:module";
import { EXITS, REFUSED_STATUS, REMOVED, startProblems } from "./lib/policy-runtime.mjs";

const problems = startProblems({
  has: (scope) => process.permission?.has(scope),
  execArgv: process.execArgv,
  nodeOptions: process.env.NODE_OPTIONS,
  self: import.meta.url,
  cwd: process.cwd(),
});
if (problems.length > 0) throw new Error(`the workflow policy's runtime may not start: ${problems.join("; ")}`);

const list = process.env.MENTE_POLICY_ADMITTED;
if (!list) throw new Error("policy-preload.mjs: MENTE_POLICY_ADMITTED names no list of admitted files");
const admitted = JSON.parse(fs.readFileSync(list, "utf8"));

for (const name of REMOVED) {
  Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false, enumerable: false });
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

register("./policy-hooks.mjs", { parentURL: import.meta.url, data: { admitted, flag: flag.buffer } });
