// The workflow policy's preload (policy-runtime-judge in docs/design-review.md): node runs it with
// `--import` before any test module, under the permission model (.github/scripts/policy-judge.mjs).
// It removes the members of `process` that reach past the hooks or end the run early, and registers
// hooks that load only the builtins of BUILTINS and the files the code owner holds, by the real path
// of the URL node resolved, so that a link, `%2e%2e` or a `data:` URL loads nothing else. node:module
// is no builtin of BUILTINS, so no module after this one can register a hook before these.

import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { REMOVED, refusal } from "./lib/policy-runtime.mjs";

const list = process.env.MENTE_POLICY_ADMITTED;
if (!list) throw new Error("policy-preload.mjs: MENTE_POLICY_ADMITTED names no list of admitted files");
const admitted = new Set(JSON.parse(fs.readFileSync(list, "utf8")));

for (const name of REMOVED) {
  Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false, enumerable: false });
}

const realPath = (url) => {
  try {
    return fs.realpathSync.native(fileURLToPath(url));
  } catch {
    return null;
  }
};

const check = (url) => {
  const why = refusal(url, realPath, admitted);
  if (why !== null) throw new Error(`the workflow policy's runtime refuses ${why}`);
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    check(resolved.url);
    return resolved;
  },
  load(url, context, nextLoad) {
    check(url);
    const loaded = nextLoad(url, context);
    // An ES module alone: CommonJS reaches `require` and `module`, and WebAssembly is no module of
    // the policy's.
    if (url.startsWith("file:") && loaded.format !== "module") throw new Error(`the workflow policy's runtime refuses ${url}, a module of format ${loaded.format}`);
    return loaded;
  },
});
