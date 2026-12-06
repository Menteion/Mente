// The runtime's preload (policy-runtime-judge in docs/design-review.md): node runs it with
// `--import` before any other module, under the permission model, for the workflow policy's tests
// (.github/scripts/policy-judge.mjs) and for each node step of a job that holds a secret
// (benchmark/harness/permission.json). It removes the members of `process` that reach past the
// hooks, and those that end the run early where it may not, and registers hooks that load only the
// builtins its configuration lists, `node:child_process` only from its spawners, and only the files
// it lists, by the real path of the URL node resolved, so that a link, `%2e%2e` or a `data:` URL
// loads nothing else. node:module is never a builtin a configuration may list, so no module after
// this one can register a hook before these.

import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXITS, REMOVED, refusal, runtimeConfig } from "./lib/policy-runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const file = process.env.MENTE_RUNTIME;
if (!file) throw new Error("policy-preload.mjs: MENTE_RUNTIME names no configuration");
const config = runtimeConfig(JSON.parse(fs.readFileSync(path.resolve(ROOT, file), "utf8")), process.env.MENTE_RUNTIME_ENTRY || undefined);

const realPath = (url) => {
  try {
    return fs.realpathSync.native(url.startsWith("file:") ? fileURLToPath(url) : url);
  } catch {
    return null;
  }
};
// Each file by its path under the root's real path, its own links unresolved: a URL is judged by its
// real path, so a link the configuration names admits nothing, not the file it leads to.
const REAL_ROOT = fs.realpathSync.native(ROOT);
const paths = (files) => new Set(files.map((f) => path.join(REAL_ROOT, f)));
const rules = { admitted: paths(config.files), builtins: new Set(config.builtins), spawners: paths(config.spawners) };

for (const name of config.exit ? REMOVED : [...REMOVED, ...EXITS]) {
  Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false, enumerable: false });
}

const check = (url, parentURL) => {
  const why = refusal(url, realPath, rules, parentURL?.startsWith("file:") ? realPath(parentURL) : null);
  if (why !== null) throw new Error(`the runtime refuses ${why}`);
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    check(resolved.url, context.parentURL);
    return resolved;
  },
  load(url, context, nextLoad) {
    // A builtin was judged with its importer when it resolved; a file is judged again here.
    if (!url.startsWith("node:")) check(url, null);
    const loaded = nextLoad(url, context);
    // An ES module alone, in JavaScript or in TypeScript node strips: CommonJS reaches `require`
    // and `module`, and WebAssembly is no module of a run's.
    if (url.startsWith("file:") && loaded.format !== "module" && loaded.format !== "module-typescript") throw new Error(`the runtime refuses ${url}, a module of format ${loaded.format}`);
    return loaded;
  },
});
