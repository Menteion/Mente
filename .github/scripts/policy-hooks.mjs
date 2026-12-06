// The workflow policy's hooks (policy-runtime-judge in docs/design-review.md; page A's amendment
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
// (policy-launch.mjs), so the path judged is the path read.

import { pathToFileURL } from "node:url";
import { realPath, refusal } from "./lib/policy-runtime.mjs";

let admitted = new Set();
let flag = null;

/// The admitted files, by real path, and the flag a refusal sets, which the preload reads when the
/// run ends (REFUSED_STATUS).
export function initialize(data) {
  admitted = new Set(data.admitted);
  flag = new Int32Array(data.flag);
}

function refuse(why) {
  if (flag !== null) Atomics.store(flag, 0, 1);
  throw new Error(`the workflow policy's runtime refuses ${why}`);
}

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  const why = refusal(resolved.url, realPath, admitted);
  if (why !== null) refuse(why);
  return resolved;
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("node:")) {
    const why = refusal(url, realPath, admitted);
    if (why !== null) refuse(why);
    return nextLoad(url, context);
  }
  // The real path, taken once: the judgment and the read are of the same path.
  let real = null;
  const why = refusal(url, (u) => (real = realPath(u)), admitted);
  if (why !== null) refuse(why);
  const loaded = await nextLoad(pathToFileURL(real).href, context);
  // An ES module alone: CommonJS reaches `require` and `module`, and JSON and WebAssembly are no
  // modules of the policy's.
  if (loaded.format !== "module") refuse(`${url}, a module of format ${loaded.format}`);
  return loaded;
}
