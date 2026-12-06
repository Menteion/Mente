// The runtime's hooks (policy-runtime-judge in docs/design-review.md; page A's amendment
// from the review of 251 and 252): the preload (policy-preload.mjs) registers them with
// `module.register`, so they run on node's loader thread, in an isolate of their own, with its own
// intrinsics and its own instances of node:fs, node:path and node:url. No module of the run can
// reach an object of this isolate: what crosses is what node's internals send, the specifier, the
// parent's URL and the context. So no prototype, no member of a builtin's module object and no mock
// a test sets changes a verdict here, whatever it patches.
//
// A file is judged by its real path, and then read from that real path, never from the URL it was
// asked for: the run's own code may run while this thread judges, and could re-point a link between
// the judgment and the read, but no admitted file lies under a directory the run may write
// (lib/policy-launch.mjs for the policy, the workflow policy's check of permission.json for a secret
// step), so the path judged is the path read.

import { pathToFileURL } from "node:url";
import { realPath, refusal } from "./lib/policy-runtime.mjs";

let rules = { admitted: new Set(), builtins: new Set(), spawners: new Set() };
let flag = null;

/// The rules the preload derived from its configuration (runtimeRules), and the flag a refusal
/// sets, which the preload reads when the run ends (REFUSED_STATUS).
export function initialize(data) {
  rules = { admitted: new Set(data.admitted), builtins: new Set(data.builtins), spawners: new Set(data.spawners) };
  flag = new Int32Array(data.flag);
}

function refuse(why) {
  if (flag !== null) Atomics.store(flag, 0, 1);
  throw new Error(`the runtime refuses ${why}`);
}

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  // node:child_process is judged by its importer, by the importer's real path.
  const parent = context.parentURL?.startsWith("file:") ? realPath(context.parentURL) : null;
  const why = refusal(resolved.url, realPath, rules, parent);
  if (why !== null) refuse(why);
  return resolved;
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("node:")) {
    // node:child_process was judged with its importer when it resolved, which no load reaches
    // without; every other builtin is judged again here.
    const why = url === "node:child_process" ? null : refusal(url, realPath, rules);
    if (why !== null) refuse(why);
    return nextLoad(url, context);
  }
  // The real path, taken once: the judgment and the read are of the same path.
  let real = null;
  const why = refusal(url, (u) => (real = realPath(u)), rules);
  if (why !== null) refuse(why);
  const loaded = await nextLoad(pathToFileURL(real).href, context);
  // An ES module alone, in JavaScript or in the TypeScript node strips: CommonJS reaches `require`
  // and `module`, and JSON and WebAssembly are no modules of a run's.
  if (loaded.format !== "module" && loaded.format !== "module-typescript") refuse(`${url}, a module of format ${loaded.format}`);
  return loaded;
}
