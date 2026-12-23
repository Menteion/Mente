// The workflow policy: secrets and the broker (README.md in this directory). The jobs that hold the
// API key or the held-out token, how they start, and what they run.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { CJK_RANGES, badSubject, baseChangedSincePush, cjkLines, problems, pullRequestOf } from "../lib/commits.mjs";
import { JS_MODULE, isReference, jsImports, nodes, readModule } from "./js.mjs";
import { GATE_FILES, PINNED_FILES, PINNED_JOBS, owns } from "./pins.mjs";
import { digest, moduleSource, read, tracked } from "./repo.mjs";
import { PROCESS_KEPT, grantAnchors, parseGrant, runtimeConfig, stepOptions } from "../lib/policy-runtime.mjs";
import { ALONE_STEP, BROKER_STEP, COPY_RECORDS, COPY_RECORDS_STEP, ENTRY_EPILOGUE, HARNESS_NODE_LINES, HELD_OUT_LEFT_STEP, HELD_OUT_STEP, HELD_OUT_TOKEN, KEEP_STATUS, PRELOAD, READS_EVERYWHERE, RECORD_SOURCES, REGULAR_FILES, REGULAR_FILES_STEP, REMOVE_HELD_OUT_STEP, MUTED_STEP_OPENING, OWN_MESSAGE, RUNTIME_CONFIG, SECRET_JOBS, SECRET_NODE_LINES, SECRET_SHELL, STATUS_REPORTS, WRITES_EVERYWHERE, copyRecordsRun, isStep, jobEnvFile, nodeLine, nodePath, nodeWords, planOf, quoteOption, regularFilesRun, secretStepsEnd, writeDirs, writesOf, childWritesOf, FORM_PATHS, entryPrelude, isHost, STEP_ENTRY, STEP_CALLER, HOST_NS, SHARD_LOOP, isSharded, unsharded, keepsSudo, CANARY_ENTRIES, canaryPlant, canaryClean, SECRET_LINES } from "./secrets.mjs";
import { PERMISSION, beforeToolchainProblems } from "./toolchain.mjs";
import { GIT_ISOLATION, gitEnv } from "../lib/git-isolation.mjs";
import { GATE_SHELL_JOBS, jobEnvFiles } from "./gate-shell.mjs";
import { ALLOWED_FILE, ENV_DIR as JOB_ENV_DIR, PASSED_FILE, STEP_ENV_FILE, parseEnvFile as parseJobEnv, parsePassed } from "../lib/tool-env.mjs";
import { PAGES_DEPLOY_JOB, allJobs, isPlain, logicalLines, needsOf, repoPaths, requiredJobs, scriptTexts, stepKey, steps, triggers, workflows } from "./workflows.mjs";

/// Every check of this module counts itself when it runs, and the module fails when fewer ran than
/// FLOOR, the number of checks below: a skip or a filter of the test runner cannot leave the
/// policy passing with less of it checked. test_the_documentation_job_runs_the_workflow_policy keeps
/// each module's FLOOR equal to the checks it declares.
const FLOOR = 11;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of secrets-and-broker.test.mjs ran: a skip or a filter left the rest out`);
});
/// Whether a value hands a secret over: an expression naming `secrets.` other than a test of
/// whether one is set.
/// Whether a value, a string or anything in a step or a job, holds a secret: an expression that
/// names `secrets` in any form (`secrets.X`, `secrets['X']`, `toJSON(secrets)`), but the test
/// whether one is empty, which yields no secret. The final review of PR 137 found a secret named
/// without a dot read as none.
/// Every string of a value, keys and values, as written: a JSON string of it would turn a tab or a
/// line break inside an expression into `\t` or `\n`, past `\b` (the review of 35bbe0f).
const stringsOf = (v) => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(stringsOf) : v !== null && typeof v === "object" ? [...Object.keys(v), ...Object.values(v).flatMap(stringsOf)] : []);
/// GitHub reads a context's name in any case: `SECRETS.X` is a secret too.
/// It reads from a string's first `${{` to its end, not to the first `}}`, which GitHub skips
/// inside a quoted string of the expression (the review of b2be87b: `'}}'` ended it early); the
/// one exception is a string that is the emptiness test and nothing more.
const holdsSecret = (value) =>
  stringsOf(value).some((s) => {
    const k = s.indexOf("${{");
    if (k < 0) return false;
    const rest = s.slice(k);
    return /\bsecrets\b/i.test(rest) && !/^\$\{\{\s*secrets\.\w+\s*[!=]=\s*''\s*\}\}\s*$/i.test(rest);
  });

/// The one computed load a module of a secret job may make, by its exact line, once, with the files
/// it loads, which must be owned: the corpus checker's, which loads reference.mjs from the corpus
/// and from the held-out set, whose own the private repository holds at the commit corpus.lock
/// names (the review of 35bbe0f: check.mjs loaded an unowned reference.mjs beside the held-out set
/// by a computed path).
const COMPUTED_LOADS = new Map([
  // held: what the same line loads from the held-out set, which the policy never reads: its
  // reference.mjs, and the own.mjs a reference.mjs shaped like the corpus's imports beside it. The
  // runtime admits each only where it is there, in the one step that checks the set out; a load
  // of anything else there is refused, and the check stops the run before the key is in reach.
  ["benchmark/check.mjs", { line: '  const reference = (await import(pathToFileURL(path.join(dir, "reference.mjs")).href)).tasks;', loads: ["benchmark/reference.mjs"], held: ["held-out-set/own.mjs", "held-out-set/reference.mjs"] }],
]);
/// The modules of node a module of a secret job may import, each by `node:`; child_process only in
/// SPAWNERS. None of them loads or runs code: no module, vm, worker_threads or child_process here.
const NODE_MODULES = new Set(["node:fs", "node:path", "node:url", "node:crypto", "node:net"]);
/// The modules of a secret job that may start a process: each by its exact import of
/// child_process, and every use of what it imports a call on a line named or counted, so that what
/// they start is read where they start it: the harness's runProcess and the preliminary run's
/// mnSync, one call each. No other module of those jobs imports child_process (the review of
/// 35bbe0f: `execSync as sh` in tasks.ts ran mn beside the key); the corpus checker, which loads
/// the held-out set's code, starts no process at all, and takes the set's commit from
/// benchmark/held-out-commit.sh, which the step's shell runs (G1 (a) of the gate classes' design).
/// Each one call stands inside the module's top-level function `within`, which copies its inputs
/// once and starts only the copy, and every export of a spawner is a constant (G3).
const SPAWNERS = new Map([
  ["benchmark/harness/build.ts", { line: 'import { spawnSync } from "node:child_process";', word: "spawnSync", calls: 1, within: "runProcess" }],
  ["benchmark/harness/prelim.ts", { line: 'import { spawnSync } from "node:child_process";', word: "spawnSync", calls: 1, within: "mnSync" }],
]);

/// The script that reads the held-out set's commit, and the one line of it that calls git: the
/// shell function isolated_git, which passes git exactly GIT_ISOLATION's arguments, in order, then
/// the set's directory (G1 (a)). GIT_ISOLATION has two spellings, the module and this line, and
/// heldOutCommitProblems holds them equal.
export const HELD_OUT_COMMIT_SCRIPT = "benchmark/held-out-commit.sh";
/// The one line of git's variables, gitEnv's fixed entries, spelled from gitEnv itself so that the
/// two cannot drift (the verification of 274, T1: the line lacked GIT_GRAFT_FILE).
export const GIT_ENV_LINE = `export ${Object.entries(gitEnv({})).map(([name, value]) => `${name}=${value}`).join(" ")}`;
export const ISOLATED_GIT_LINE = `isolated_git() { git ${GIT_ISOLATION.join(" ")} -C "$dir" "$@"; }`;
/// What is wrong with held-out-commit.sh's text, its comments aside: its one line that names git is
/// ISOLATED_GIT_LINE, whole, every other call of git going through isolated_git; it exports the one
/// line of git's variables that keeps out every system and global configuration, every graft and
/// every fetch of a missing object, and sets no other variable of git's.
export function heldOutCommitProblems(text) {
  const lines = text.split("\n").filter((l) => !/^\s*#/.test(l));
  const naming = lines.filter((l) => /\bgit\b/.test(l.replaceAll("isolated_git", "")));
  const found = [];
  if (naming.length !== 1 || naming[0] !== ISOLATED_GIT_LINE) found.push(`${HELD_OUT_COMMIT_SCRIPT} calls git otherwise than by its one line ${ISOLATED_GIT_LINE}: ${naming.join(" | ")}`);
  if (!lines.includes(GIT_ENV_LINE)) found.push(`${HELD_OUT_COMMIT_SCRIPT} lets git read a system or global configuration or a graft, or fetch a missing object`);
  if (lines.some((l) => l !== GIT_ENV_LINE && /\bGIT_/.test(l))) found.push(`${HELD_OUT_COMMIT_SCRIPT} sets a variable of git's beside ${GIT_ENV_LINE}`);
  return found;
}
/// The modules a secret job may run or import: ES modules alone, which the root package.json's
/// `"type": "module"` makes of `.js` and `.ts` as of `.mjs`.
const SECRET_MODULE = /\.(mjs|js|ts)$/;
/// The members of `process` a module of a secret job may name, each only as `process.<member>`:
/// its arguments, its environment, its end and its platform. The rest of `process` reaches past
/// the runtime each secret step starts under: `_getActiveHandles` hands any module the child
/// process a spawner started, whose class starts another (the design review of step 3, its finding
/// 1), `_debugProcess` opens another process's inspector, and `execPath` can be rewritten. So
/// `process` stands only as the object of one of these members, by name: no alias, no
/// destructuring, no computed key, no `process` passed as a value; and `globalThis` and `global`,
/// which reach it by another name, not at all.
/// This is a reading aid, and it does not hold `process`: a module reaches the object without
/// naming it, as the receiver of a getter it defines on Object.prototype, which node's own
/// internals also hand `process` (the first review of PR 254, its finding 1). The guard of that
/// route is the runtime's: `--frozen-intrinsics`, which refuses the getter's definition, and the
/// preload's allowlist over `process`'s members (G2 of step 3b), which leaves none of them to
/// reach; the lead plant of policy-run.test.mjs, in both spellings, holds it under each step.
const PROCESS_MEMBERS = new Set(["argv", "env", "exit", "getuid", "platform", "arch"]);
/// The names by which a module reaches the global object, and through it `process`.
const GLOBAL_NAMES = new Set(["globalThis", "global"]);
/// The names a module of a secret job may not use, as a name or a string, each a way to run or
/// load code that a reading of its imports does not see, or a way to reach one: eval and Function,
/// the loaders and their hooks, the native loaders, workers, WebAssembly, and the objects that
/// reach any global by a computed name. Like PROCESS_MEMBERS, these narrow what a module can spell
/// and hold nothing at run time; they stay so that this reading refuses every route main's refused,
/// until the runtime holds each route (step 3b).
const REFUSED_NAMES = new Set([
  "eval",
  "Function",
  "AsyncFunction",
  "require",
  "createRequire",
  "register",
  "_load",
  "getBuiltinModule",
  "binding",
  "_linkedBinding",
  "dlopen",
  "Worker",
  "WebAssembly",
  "globalThis",
  "global",
  "Reflect",
  "Proxy",
  "getPrototypeOf",
  "setPrototypeOf",
  "prototype",
  "defineProperty",
  "defineProperties",
  "__proto__",
  "arguments",
  "module",
  "exports",
]);
/// The one module through which the modules of a secret job read or write a member by a computed
/// key, by its text: it reads only an object's own property and defines only an own property, so
/// that no key, however it is made, reaches what a prototype holds (`constructor`, and through it
/// Function). Every other computed member access in those modules is refused.
const OWN_FILE = "benchmark/own.mjs";
const OWN_TEXT = [
  "// The one way a module of a job that holds a secret reads or writes a member by a computed key",
  "// (docs/design-review.md, untrusted-test-isolation). It reads only an object's own property and",
  "// defines only an own property, so that no key, however it is made, reaches what a prototype",
  "// holds: `constructor`, and through it Function, above all. The key becomes a property key once,",
  "// and that one is both checked and used: a key whose `toString` answers otherwise the second time",
  "// would otherwise pass the check as one name and read another. The workflow policy refuses every",
  "// other computed member access in those modules, and holds this file's text.",
  "",
  "/** A key as the property key it names, made once. */",
  "const keyOf = (key) => (typeof key === \"symbol\" ? key : String(key));",
  "",
  "/** The own property `key` of `object`, or undefined: never one its prototypes hold. */",
  "export function own(object, key) {",
  "  const k = keyOf(key);",
  "  return object !== null && object !== undefined && Object.hasOwn(Object(object), k) ? object[k] : undefined;",
  "}",
  "",
  "/** Defines `key` as an own property of `object`, whatever its prototypes hold, and returns `value`. */",
  "export function setOwn(object, key, value) {",
  "  Object.defineProperty(object, keyOf(key), { value, writable: true, enumerable: true, configurable: true });",
  "  return value;",
  "}",
  "",
].join("\n");
/// The nodes that read or name a member by a computed key: `o[k]`, `o?.[k]`, `{ [k]: v }`,
/// `const { [k]: f } = o`, and a class's `[k]() {}` or `[k] = v`.
const COMPUTED = new Set(["MemberExpression", "Property", "MethodDefinition", "PropertyDefinition"]);

/// A module of a secret job, read on its syntax tree (js.mjs, acorn): an ES module whose imports
/// are static, each of a relative literal that is a file of the repository or of NODE_MODULES
/// (child_process only in SPAWNERS, used as named there), and which names `process` only as
/// `process.<member>` of PROCESS_MEMBERS, and neither `globalThis` nor `global`; it uses none of
/// REFUSED_NAMES, as a name or a string, `constructor` only to define a class's, no escaped name,
/// and no computed member access, which only OWN_FILE makes; and it holds nothing outside printable
/// ASCII, tab and LF. The one computed load allowed is COMPUTED_LOADS's line. Returns the problems,
/// the files its relative imports name, and the builtins it imports but child_process, by name
/// after `node:`.
/// These rules are a reading aid: they narrow what a module can spell, and cannot decide what
/// arbitrary code does. They do not hold `process`, which a module reaches without naming it (see
/// PROCESS_MEMBERS). What the module loads and runs past its imports is the runtime's to hold: each
/// secret step starts under the policy's preload, whose hooks load only the step's closure and
/// builtins, with code generation from strings disallowed and five members of `process` removed
/// (lib/policy-runtime.mjs), a denylist that step 3b replaces with an allowlist. The code owner's
/// review holds the rest (docs/design-review.md, trust-from-structure).
export function readSecretModule(file, text) {
  // OWN_FILE is held by its whole text, which no rule below need read.
  if (file === OWN_FILE) return { problems: text === OWN_TEXT ? [] : [`${file}: its text is not the one the policy holds (OWN_TEXT)`], imports: [], builtins: [] };
  const problems = [];
  if (/[^\t\n -~]/.test(text)) problems.push(`${file}: a character outside printable ASCII, tab and LF`);
  // An ES module alone: `.cjs` and `.cts` are CommonJS, whose `arguments`, `require` and
  // `module` load any module by a computed name (the re-check of da58409).
  if (!SECRET_MODULE.test(file)) problems.push(`${file}: no .mjs, .js or .ts module, which the package's "type": "module" makes ES modules`);
  const imports = [];
  const builtins = [];
  const lines = text.split("\n");
  const named = COMPUTED_LOADS.get(file);
  if (named && lines.filter((l) => l === named.line).length !== 1) problems.push(`${file}: its named load is not the one line \`${named.line.trim()}\`, once`);
  // The named load's line is read as blank, keeping every other line's number.
  let read;
  try {
    read = readModule(file, named ? lines.map((l) => (l === named.line ? "" : l)).join("\n") : text);
  } catch (e) {
    return { problems: [...problems, e.message], imports, builtins };
  }
  const { ast, toks } = read;
  const refs = [...nodes(ast)].filter((n) => n.node.type === "Identifier" && isReference(n));
  for (const n of refs) {
    const at = `${file}:${n.node.loc.start.line}`;
    if (GLOBAL_NAMES.has(n.node.name)) problems.push(`${at}: ${n.node.name}, which reaches process and every global by another name`);
    if (n.node.name !== "process") continue;
    const p = n.parent;
    const member = p?.type === "MemberExpression" && n.key === "object" && !p.computed && !p.optional && p.property.type === "Identifier" ? p.property.name : null;
    if (member === null || !PROCESS_MEMBERS.has(member)) problems.push(`${at}: process other than as process.${[...PROCESS_MEMBERS].join(", process.")}`);
  }
  // Main's rules over the tokens, kept beside the tree's: each refused name as a name or a
  // string, `constructor` but as the name of a class's constructor, and a name written with an
  // escape, whose token is its source text and so would be no refused name.
  const definitions = new Map();
  for (const { node } of nodes(ast)) {
    if (node.type === "MethodDefinition" && node.kind === "constructor" && !node.computed && node.key.type === "Identifier") definitions.set(node.key.loc.start.line, (definitions.get(node.key.loc.start.line) ?? 0) + 1);
    if (COMPUTED.has(node.type) && node.computed) {
      problems.push(`${file}:${node.loc.start.line}: a member read or named by a computed key, which only ${OWN_FILE}'s own() and setOwn() do`);
    }
  }
  for (const t of toks) {
    const at = `${file}:${t.line}`;
    if ((t.t === "id" || t.t === "str" || t.t === "tpl") && REFUSED_NAMES.has(t.v)) problems.push(`${at}: ${t.v}, a way to run or load code that a reading of its imports does not see`);
    if ((t.t === "str" || t.t === "tpl") && t.v === "constructor") problems.push(`${at}: "constructor", the way to Function`);
    if (t.t === "id" && t.v.includes("\\")) problems.push(`${at}: a name written with an escape, ${t.v}`);
    if (t.t === "id" && t.v === "constructor") {
      const left = definitions.get(t.line) ?? 0;
      if (left > 0) definitions.set(t.line, left - 1);
      else problems.push(`${at}: constructor, other than defining a class's, the way to Function`);
    }
  }
  const found = jsImports(ast);
  for (const line of found.unreadable) problems.push(`${file}:${line}: an import the policy cannot read as a static import of a literal`);
  for (const s of found.specifiers) {
    if (s.dynamic) problems.push(`${file}:${s.line}: import("${s.v}"), a load at run time, not a static import`);
    else if (/^\.{1,2}\//.test(s.v)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), s.v));
      imports.push(target);
      if (!tracked().has(target)) problems.push(`${file}:${s.line}: imports ${s.v}, which is no file of the repository`);
      if (!SECRET_MODULE.test(target)) problems.push(`${file}:${s.line}: imports ${s.v}, which is no .mjs, .js or .ts module`);
    } else if (s.v === "node:child_process") {
      if (!SPAWNERS.has(file)) problems.push(`${file}:${s.line}: imports child_process, which only the modules of SPAWNERS may`);
    } else if (!NODE_MODULES.has(s.v)) problems.push(`${file}:${s.line}: imports ${s.v}, which is neither a relative file nor one of NODE_MODULES`);
    else builtins.push(s.v.slice("node:".length));
  }
  const spawner = SPAWNERS.get(file);
  // No module but SPAWNERS names child_process at all: in its text, comments included, or in the
  // value of any string or template, its escapes decoded (the review of 75e5eeb: a second import of
  // `"node:child_process"` counted as none in the text).
  const naming = toks.filter((x) => (x.t === "str" || x.t === "tpl") && x.v.includes("child_process"));
  if (!spawner && (text.includes("child_process") || naming.length > 0)) problems.push(`${file}: names child_process, which only the modules of SPAWNERS may`);
  if (spawner) {
    const lineNo = (line) => lines.flatMap((l, k) => (l === line ? [k + 1] : []));
    const importAt = lineNo(spawner.line);
    const imported = found.specifiers.filter((s) => s.v === "node:child_process");
    const alone = importAt.length === 1 && imported.length === 1 && imported[0].line === importAt[0] && naming.length === 1 && (text.match(/child_process/g) ?? []).length === 1;
    if (!alone) problems.push(`${file}: its import of child_process is not \`${spawner.line}\` alone, once, decoded`);
    // Every reference to a name is the import (or the function's definition), and each other one a
    // call, on a line named or as many as counted.
    const uses = (word, definedAt, calls) => {
      const all = refs.filter((n) => n.node.name === word);
      const rest = all.filter((n) => !definedAt.includes(n.node.loc.start.line));
      const callAt = typeof calls === "number" ? null : calls.map(lineNo);
      const isCall = (n) => n.parent?.type === "CallExpression" && n.key === "callee";
      const ok =
        all.length - rest.length === definedAt.length &&
        rest.every(isCall) &&
        (callAt === null ? rest.length === calls : callAt.every((at) => at.length === 1) && rest.length === callAt.length && rest.every((n) => callAt.some((at) => at[0] === n.node.loc.start.line)));
      if (!ok) problems.push(`${file}: its uses of ${word} are not ${typeof calls === "number" ? `its import and ${calls} call` : `its import and the named calls: ${calls.map((l) => l.trim()).join(" ")}`}`);
    };
    uses(spawner.word, importAt, spawner.calls);
    if (spawner.through) uses(spawner.through.word, lineNo(spawner.calls[0]), spawner.through.calls);
    // The call stands inside the one top-level function `within` (G3).
    const home = ast.body.map((x) => (x.type === "ExportNamedDeclaration" ? x.declaration : x)).filter((x) => x?.type === "FunctionDeclaration" && x.id?.name === spawner.within);
    const outside = refs.filter((n) => n.node.name === spawner.word && !importAt.includes(n.node.loc.start.line) && !(home.length === 1 && n.node.start > home[0].start && n.node.end < home[0].end));
    if (home.length !== 1 || outside.length > 0) problems.push(`${file}: its call of ${spawner.word} is not inside its one function ${spawner.within}`);
    problems.push(...spawnEnvProblems(file, ast, refs, spawner.word));
    problems.push(...spawnerExportProblems(file, ast));
  }
  return { problems, imports, builtins: [...new Set(builtins)].sort() };
}
/// The module that defines spawnEnv, the one builder of a child's environment; every other spawner
/// imports it from there by its own name.
const SPAWN_ENV_HOME = "benchmark/harness/build.ts";
/// What is wrong with how a spawner's calls of `word` take their environment (M1 of the first review
/// of PR 261): each call's third argument is an object literal with no spread and no computed key,
/// whose one `env` is a direct call of spawnEnv; and spawnEnv is SPAWN_ENV_HOME's top-level
/// function, or imported from it under its own name, and bound nowhere else in the module. So no
/// call hands node an environment with a prototype, whose enumerable names node's spawn would read.
/// Under the runtime, the substituted child_process refuses one of any other shape as well.
export function spawnEnvProblems(file, ast, refs, word) {
  const problems = [];
  const calls = refs.filter((n) => n.node.name === word && n.parent?.type === "CallExpression" && n.key === "callee").map((n) => n.parent);
  const keyOf = (p) => (p.computed ? null : p.key.type === "Identifier" ? p.key.name : p.key.type === "Literal" ? String(p.key.value) : null);
  for (const c of calls) {
    const o = c.arguments[2];
    const props = o?.type === "ObjectExpression" ? o.properties : null;
    const envs = props?.filter((p) => p.type === "Property" && keyOf(p) === "env") ?? [];
    const ok =
      c.arguments.length === 3 &&
      props !== null &&
      props.every((p) => p.type === "Property" && !p.computed && keyOf(p) !== null && p.kind === "init") &&
      envs.length === 1 &&
      envs[0].value.type === "CallExpression" &&
      envs[0].value.callee.type === "Identifier" &&
      envs[0].value.callee.name === "spawnEnv";
    if (!ok) problems.push(`${file}:${c.loc.start.line}: its call of ${word} takes its environment otherwise than as \`env: spawnEnv(...)\` in an options literal with no spread or computed key`);
  }
  const top = ast.body.map((x) => (x.type === "ExportNamedDeclaration" ? x.declaration : x));
  const defined = top.filter((x) => x?.type === "FunctionDeclaration" && x.id?.name === "spawnEnv").length;
  const imported = ast.body.filter((x) => x.type === "ImportDeclaration" && x.source.value === "./build.ts").flatMap((x) => x.specifiers).filter((s) => s.local.name === "spawnEnv");
  const importedOwn = imported.length === 1 && imported[0].type === "ImportSpecifier" && imported[0].imported.type === "Identifier" && imported[0].imported.name === "spawnEnv";
  // Every other binding of the name: a declaration, a parameter, a pattern or an assignment.
  const bindings = refs.filter((n) => n.node.name === "spawnEnv" && !(n.parent?.type === "CallExpression" && n.key === "callee") && !(n.parent?.type === "FunctionDeclaration" && n.key === "id" && top.includes(n.parent)) && !(n.parent?.type === "ImportSpecifier"));
  const home = file === SPAWN_ENV_HOME ? defined === 1 && imported.length === 0 : defined === 0 && importedOwn;
  if (!home || bindings.length > 0) problems.push(`${file}: spawnEnv is not ${file === SPAWN_ENV_HOME ? "its one top-level function" : `imported from ${SPAWN_ENV_HOME} under its own name`}, bound nowhere else`);
  return problems;
}

/// What is wrong with a spawner's exports, on acorn's tree of its text stripped of types (G3 of the
/// gate classes' design): an export is a function declaration, or a `const` whose value is a
/// constant no importer can change. A type-only export erases with its types. The `const` forms,
/// each named by its own test: a string, number or boolean literal; a template literal whose
/// every expression is `<frozen array constant>.join(<string literal>)`; a call of node:path's
/// join, resolve or dirname whose arguments are string literals, `fileURLToPath(import.meta.url)`,
/// such calls or the module's own constants of those forms; and `Object.freeze` of an array or
/// object literal whose elements and values are literals or such templates. Everything else is
/// refused: `let` or `var`, a class, a default export, an unfrozen array or object, a re-export,
/// and `export { name }` of any binding that is not such a constant. An allowlist, so that a
/// form no rule names is refused, never read as admitted.
export function spawnerExportProblems(file, ast) {
  const problems = [];
  const importedFrom = new Map();
  for (const s of ast.body) {
    if (s.type !== "ImportDeclaration") continue;
    for (const sp of s.specifiers) if (sp.type === "ImportSpecifier" && sp.imported.type === "Identifier" && sp.imported.name === sp.local.name) importedFrom.set(sp.local.name, s.source.value);
  }
  const PATH_CALLS = new Set(["join", "resolve", "dirname"]);
  const strings = new Set();
  const frozenArrays = new Set();
  const constants = new Set();
  const primitive = (n) => n.type === "Literal" && n.regex === undefined && n.bigint === undefined && ["string", "number", "boolean"].includes(typeof n.value);
  const stringLiteral = (n) => n.type === "Literal" && typeof n.value === "string";
  const joined = (n) =>
    n.type === "CallExpression" &&
    !n.optional &&
    n.callee.type === "MemberExpression" &&
    !n.callee.computed &&
    !n.callee.optional &&
    n.callee.property.type === "Identifier" &&
    n.callee.property.name === "join" &&
    n.callee.object.type === "Identifier" &&
    frozenArrays.has(n.callee.object.name) &&
    n.arguments.length === 1 &&
    stringLiteral(n.arguments[0]);
  const template = (n) => n.type === "TemplateLiteral" && n.expressions.every(joined);
  const ownUrl = (n) =>
    n.type === "CallExpression" &&
    !n.optional &&
    n.callee.type === "Identifier" &&
    n.callee.name === "fileURLToPath" &&
    importedFrom.get("fileURLToPath") === "node:url" &&
    n.arguments.length === 1 &&
    n.arguments[0].type === "MemberExpression" &&
    !n.arguments[0].computed &&
    n.arguments[0].object.type === "MetaProperty" &&
    n.arguments[0].object.meta.name === "import" &&
    n.arguments[0].property.type === "Identifier" &&
    n.arguments[0].property.name === "url";
  const pathCall = (n) =>
    n.type === "CallExpression" &&
    !n.optional &&
    n.callee.type === "Identifier" &&
    PATH_CALLS.has(n.callee.name) &&
    importedFrom.get(n.callee.name) === "node:path" &&
    n.arguments.every((a) => stringLiteral(a) || ownUrl(a) || pathCall(a) || (a.type === "Identifier" && strings.has(a.name)));
  const frozen = (n) => {
    if (n.type !== "CallExpression" || n.optional || n.arguments.length !== 1) return null;
    const c = n.callee;
    if (c.type !== "MemberExpression" || c.computed || c.optional || c.object.type !== "Identifier" || c.object.name !== "Object" || c.property.type !== "Identifier" || c.property.name !== "freeze") return null;
    const value = (v) => primitive(v) || template(v);
    const [x] = n.arguments;
    if (x.type === "ArrayExpression" && x.elements.every((e) => e !== null && value(e))) return "array";
    if (x.type === "ObjectExpression" && x.properties.every((p) => p.type === "Property" && p.kind === "init" && !p.method && !p.shorthand && !p.computed && (p.key.type === "Identifier" || stringLiteral(p.key)) && value(p.value))) return "object";
    return null;
  };
  // The module's constants, in their order: each later form may name only an earlier constant.
  for (const s of ast.body) {
    const d = s.type === "ExportNamedDeclaration" ? s.declaration : s;
    if (d?.type !== "VariableDeclaration" || d.kind !== "const") continue;
    for (const v of d.declarations) {
      if (v.id.type !== "Identifier" || v.init === null) continue;
      const name = v.id.name;
      if (primitive(v.init) || template(v.init) || pathCall(v.init)) {
        constants.add(name);
        if (typeof v.init.value !== "number" && typeof v.init.value !== "boolean") strings.add(name);
      } else {
        const kind = frozen(v.init);
        if (kind !== null) constants.add(name);
        if (kind === "array") frozenArrays.add(name);
      }
    }
  }
  // No binding or assignment of the module may name Object, or the names the forms read as
  // node's, but their one import: else `Object.freeze` could be the module's own function.
  const SHADOWED = new Set(["Object", "fileURLToPath", ...PATH_CALLS]);
  const parents = new Map();
  for (const { node, parent } of nodes(ast)) parents.set(node, parent);
  const binds = (node, parent, key) => {
    switch (parent.type) {
      case "VariableDeclarator":
      case "ClassDeclaration":
      case "ClassExpression":
        return key === "id";
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return key === "id" || key === "params";
      case "CatchClause":
        return key === "param";
      case "ImportSpecifier":
        return key === "local" && importedFrom.get(node.name) !== (node.name === "fileURLToPath" ? "node:url" : "node:path");
      case "ImportDefaultSpecifier":
      case "ImportNamespaceSpecifier":
        return key === "local";
      case "AssignmentPattern":
      case "AssignmentExpression":
        return key === "left";
      case "RestElement":
        return key === "argument";
      case "ArrayPattern":
        return key === "elements";
      case "Property":
        return key === "value" && parents.get(parent)?.type === "ObjectPattern";
      default:
        return false;
    }
  };
  for (const { node, parent, key } of nodes(ast)) {
    if (node.type === "Identifier" && SHADOWED.has(node.name) && parent !== null && binds(node, parent, key)) problems.push(`${file}:${node.loc.start.line}: binds or assigns ${node.name}, a name the forms of its exports read as node's`);
  }
  for (const s of ast.body) {
    const at = `${file}:${s.loc.start.line}`;
    if (s.type === "ExportAllDeclaration") problems.push(`${at}: export * re-exports another module, which no export of a spawner may`);
    else if (s.type === "ExportDefaultDeclaration") problems.push(`${at}: a default export, which no export of a spawner may be`);
    else if (s.type === "ExportNamedDeclaration") {
      if (s.source !== null) problems.push(`${at}: re-exports another module, which no export of a spawner may`);
      const d = s.declaration;
      if (d === null) {
        for (const sp of s.specifiers) {
          const local = sp.local.type === "Identifier" ? sp.local.name : null;
          if (s.source !== null || local === null || !constants.has(local)) problems.push(`${at}: export { ${local ?? String(sp.local.value)} } of a binding that is no constant of the forms G3 admits`);
        }
      } else if (d.type === "FunctionDeclaration") continue;
      else if (d.type === "VariableDeclaration" && d.kind === "const") {
        for (const v of d.declarations) if (v.id.type !== "Identifier" || !constants.has(v.id.name)) problems.push(`${at}: export const ${v.id.type === "Identifier" ? v.id.name : "(a pattern)"} is no constant of the forms G3 admits: a literal, a template of frozen joins, a path call of constants, or a frozen literal`);
      } else problems.push(`${at}: exports a ${d.type === "VariableDeclaration" ? d.kind : d.type}, which no export of a spawner may be`);
    }
  }
  return problems;
}

export const secretModuleProblems = (file, text) => readSecretModule(file, text).problems;
/// The environment that holds the secrets.
const SECRET_ENVIRONMENT = "benchmark";
/// A flag as start-broker.sh writes it: the value of a flag that names the workspace, quoted.
const quoteFlag = (f) => (f.includes("=$") ? f.replace(/=(.*)$/, '="$1"') : f);
/// The step that takes root from the runner's user for the rest of a job, but for the two
/// root-owned halves, the sandbox's and a secret step's, before the sandbox runs anything and
/// before the key is in reach: so that no process of that user, outside the root halves, reads the
/// key out of the broker's memory or the runner's (benchmark/harness/lock-sudo.sh; docs/design-review.md, untrusted-test-isolation).
export const LOCK_STEP = { name: "Take root from the runner's user, but for the two root halves", run: "bash benchmark/harness/lock-sudo.sh" };
/// The step right after LOCK_STEP in each job that starts a line through the root half: it proves
/// that the root half refuses each route out of a step, as the kernel holds it (writes outside the
/// grant and through links, socket binds, /proc roots, inherited descriptors, core dumps, re-entry
/// and the descriptor rule; plants 13o to 13u of benchmark/harness/step-check.sh), before any line
/// runs through it.
export const STEP_CHECK_STEP = { name: "The root half refuses each route out of a step", run: "/usr/bin/bash --noprofile --norc -p benchmark/harness/step-check.sh" };
/// The last step of a secret job: it stops the broker, whatever came before, and checks that root
/// is still out of the runner's user's reach.
export const STOP_STEP = { name: "Stop the broker", if: "always()", run: "bash benchmark/harness/stop-broker.sh\nbash benchmark/harness/lock-sudo.sh --check\n" };
/// The last step of a job that runs the sandbox and holds no secret: the same check.
export const LOCKED_STEP = { name: "Root is still out of the runner's user's reach", if: "!cancelled() && steps.watch.outputs.run != 'false'", run: "bash benchmark/harness/lock-sudo.sh --check" };
/// The line of start-broker.sh that starts the broker: the key on its standard input and in no
/// environment (`env -i`, which also drops NODE_OPTIONS, whose --allow-child-process would undo
/// the permission model), under permission.json's flags, each command by its path: env, and the
/// Node of permission.json's version that setup-node put in the runner's tool cache.
export const BROKER_LINE = `printf '%s\\n' "$ANTHROPIC_API_KEY" | /usr/bin/env -i PATH="$PATH" "$RUNNER_TOOL_CACHE/node/${PERMISSION.node}/x64/bin/node" ${PERMISSION.broker.flags.map(quoteFlag).join(" ")} "$GITHUB_WORKSPACE/${PERMISSION.broker.script}" --socket "$dir/socket" --budget "$BUDGET" > "$dir/log" 2>&1 &`;
/// The lines start-broker.sh holds before BROKER_LINE: no core file at any size, a limit the
/// runner's user cannot raise again, and a mask and a directory that keep the socket, the log and
/// the pid file the runner's user's alone.
const BROKER_SETUP = ['dir="$RUNNER_TEMP/broker"', "ulimit -c 0", "umask 0177", '/usr/bin/mkdir -m 0700 "$dir"'];
/// The one write to the environment of later steps a secret job may make before its held-out step
/// and its broker's: a path of its own, which holds no secret and turns nothing on. Any other could
/// set what the shells of those steps run with (SHELLOPTS, BASH_ENV) or put a program first on PATH.
const ENV_WRITES = new Set(['echo "RUSTUP_HOME=$RUNNER_TEMP/rustup" >> "$GITHUB_ENV"']);
/// Whether a step writes the environment or the PATH of later steps other than by ENV_WRITES.
const writesEnv = (s) => /GITHUB_ENV|GITHUB_PATH/.test(String(s.run ?? "")) && !ENV_WRITES.has(String(s.run ?? "").trim());
/// What is wrong with the repository's paths for the held-out step: held-out-set, where it checks the
/// set out, tracked as a file, a link or a directory.
export const heldOutPathProblems = (paths) => [...paths].filter((f) => f === "held-out-set" || f.startsWith("held-out-set/")).map((f) => `${f}: a path of the repository where the held-out step checks the set out`);
/// The held-out repository, which no step checks out but HELD_OUT_STEP.
const HELD_OUT_REPOSITORY = "Menteion/mente-bench-heldout";

/// What is wrong with start-broker.sh: BROKER_SETUP, then BROKER_LINE, each once, and no other node.
export function startBrokerProblems(text) {
  const found = [];
  const lines = text.split("\n");
  const at = (line) => lines.indexOf(line);
  for (const line of [...BROKER_SETUP, BROKER_LINE]) {
    if (lines.filter((l) => l === line).length !== 1) found.push(`start-broker.sh does not hold, once: ${line}`);
  }
  if (!BROKER_SETUP.every((line, k) => at(line) >= 0 && at(line) < at(BROKER_LINE) && (k === 0 || at(line) > at(BROKER_SETUP[k - 1])))) found.push("start-broker.sh does not set the core limit, the mask and the directory up, in that order, before it starts the broker");
  const nodes = lines.filter((l) => /(^|[\s;&|(\/])node"?(\s|$)/.test(l.replace(/#.*$/, "")));
  if (nodes.length !== 1) found.push(`start-broker.sh starts node ${nodes.length} times, not once`);
  // The key is named twice, in the check that it is set and in the line that hands it to the
  // broker, and the shell never traces what it runs.
  const named = lines.filter((l) => l.includes("ANTHROPIC_API_KEY") && !l.trimStart().startsWith("#"));
  if (named.length !== 2 || !named.includes(BROKER_LINE) || !named.some((l) => l.startsWith(': "${ANTHROPIC_API_KEY:?'))) found.push("start-broker.sh names the key beyond its check and the line that hands it to the broker");
  if (lines.some((l) => /^\s*set\s+(-\w*x|-o\s+xtrace)|BASH_XTRACEFD|\bxtrace\b/.test(l.replace(/#.*$/, "")))) found.push("start-broker.sh traces what it runs, the key among it");
  return found;
}

/// What is wrong with how a secret job holds its key: root taken from the runner's user before the
/// key is in reach (LOCK_STEP); one step holding the key, BROKER_STEP exactly; the one other step
/// that may hold a secret, the held-out checkout, holding its token as its one input secret and
/// keeping it out of .git/config; no secret wider than a step; the harness talking to the broker
/// after it starts, holding none; STOP_STEP last; and permission.json's Node, set up once.
export function brokerProblems(key, job, doc = {}) {
  const found = [];
  const all = steps(job);
  if (holdsSecret(doc.env) || holdsSecret({ ...job, steps: null }) || "secrets" in job) found.push(`${key} holds a secret wider than a step, which would reach every step beside the broker`);
  const locks = all.filter((s) => isStep(s, LOCK_STEP) && s.if === undefined);
  const brokers = all.filter((s) => isStep(s, BROKER_STEP) && s.if === undefined);
  if (brokers.length !== 1) found.push(`${key} does not start the broker once, as BROKER_STEP`);
  if (locks.length !== 1 || all.indexOf(locks[0]) > all.findIndex((s) => holdsSecret(s))) found.push(`${key} does not take root from the runner's user once, as LOCK_STEP, before any secret is in reach`);
  const heldOut = all.filter((s) => isStep(s, HELD_OUT_STEP));
  for (const s of all.filter((x) => holdsSecret(x) && !brokers.includes(x))) {
    if (!heldOut.includes(s)) found.push(`${key}, step "${s.name ?? s.uses}": holds a secret where none belongs (the key belongs in BROKER_STEP alone, ${HELD_OUT_TOKEN} in HELD_OUT_STEP alone)`);
  }
  if (heldOut.length > 1) found.push(`${key} checks the held-out set out more than once`);
  // Nothing before the held-out step or the broker's writes the environment of later steps but
  // ENV_WRITES (the review of aafe59b: SHELLOPTS=xtrace through $GITHUB_ENV traced the token); the
  // scripts those steps run are pinned (secretPrefixFiles).
  const lastHeld = secretStepsEnd(all);
  for (const s of all.slice(0, lastHeld)) if (writesEnv(s)) found.push(`${key}, step "${s.name ?? s.uses}": writes the environment or the PATH of later steps before the secrets are in reach`);
  // No step checks the held-out repository out but HELD_OUT_STEP: actions/checkout prints the
  // commit's subject into the log, and a token as its input reaches .git/config unless told not to.
  for (const s of all) if (/^actions\/checkout@/.test(String(s.uses ?? "")) && String(s.with?.repository ?? "").toLowerCase() === HELD_OUT_REPOSITORY.toLowerCase()) found.push(`${key}, step "${s.name ?? s.uses}": checks the held-out repository out through actions/checkout, which prints its commit's subject into the log`);
  const stops = all.filter((s) => isStep(s, STOP_STEP) && s.if === "always()");
  if (stops.length !== 1 || all.at(-1) !== stops[0]) found.push(`${key} does not stop the broker in its last step, as STOP_STEP`);
  const harness = all.filter((s) => /benchmark\/harness\/(bench|prelim|probe)\.ts/.test(String(s.run ?? "")));
  // The harness's line as logicalLines reads it: each fold of the one form bash also reads as a
  // word break, a lone backslash after a blank, joined by a space wherever it falls; any other line
  // ending in a backslash refused (the final pass on 253).
  const logical = harness.length === 1 ? logicalLines(harness[0].run).join("\n") : "";
  const talks = logical.includes('--broker "$RUNNER_TEMP/broker/socket"') && all.indexOf(harness[0]) > all.indexOf(brokers[0]);
  if (!talks) found.push(`${key} does not run the harness once, after the broker starts, talking to it`);
  const node = all.filter((s) => /^actions\/setup-node@/.test(String(s.uses ?? "")));
  if (node.length !== 1 || String(node[0].with?.["node-version"]) !== PERMISSION.node) found.push(`${key} does not set up Node ${PERMISSION.node} once, whose permission model the broker's flags rely on`);
  return found;
}

/// What is wrong with a job that runs the benchmark's sandbox: root taken from the runner's user
/// (LOCK_STEP) before the first step that runs it, and checked out of reach in the job's last step
/// (STOP_STEP in a secret job, LOCKED_STEP in another); and, in a job that starts a line through
/// the root half, STEP_CHECK_STEP right after the lock.
export function sudoLockProblems(key, job) {
  const all = steps(job);
  const first = all.findIndex((s) => /"\$SANDBOX"|benchmark\/harness\/sandbox(-check)?\.(sh|ts)/.test(String(s.run ?? "")));
  const found = [];
  const locks = all.filter((s) => isStep(s, LOCK_STEP));
  // A job that starts a line through the root half, whether or not it runs the sandbox, proves the
  // root half's refusals first, in the step right after the lock, before anything else runs
  // (STEP_CHECK_STEP, plants 13o to 13u).
  if (all.some((s) => String(s.run ?? "").includes(STEP_ENTRY))) {
    const checks = all.filter((s) => isStep(s, STEP_CHECK_STEP));
    if (checks.length !== 1 || locks.length !== 1 || all.indexOf(checks[0]) !== all.indexOf(locks[0]) + 1) found.push(`${key} starts a line through the root half, but does not run STEP_CHECK_STEP once, right after LOCK_STEP`);
  }
  if (first < 0) return found;
  if (locks.length !== 1 || all.indexOf(locks[0]) > first) found.push(`${key} runs the sandbox, but does not take root from the runner's user once, as LOCK_STEP, before it`);
  const last = all.at(-1);
  if (!last || !(isStep(last, STOP_STEP) || isStep(last, LOCKED_STEP))) found.push(`${key} runs the sandbox, but does not check in its last step that root is still out of reach`);
  return found;
}

/// What is wrong with the Node the jobs set up: each sets up permission.json's, one Node for the
/// broker, for the tests of its permission model and for every other job, read in one place.
export function nodeProblems(jobs) {
  const found = [];
  for (const { file, id, job } of jobs) {
    for (const s of steps(job).filter((x) => /^actions\/setup-node@/.test(String(x.uses ?? "")))) {
      if (String(s.with?.["node-version"]) !== PERMISSION.node) found.push(`${file}#${id} sets up Node ${s.with?.["node-version"]}, not ${PERMISSION.node}, whose permission model the broker's flags rely on`);
    }
  }
  return found;
}

/// An upload's path as REGULAR_FILES takes it on its step's command line: the runner's temporary
/// directory by its variable, quoted, or a plain relative path as it is; null for any other form,
/// which no upload of a secret job may take.
const regularArg = (p) => {
  const temp = "${{ runner.temp }}";
  if (p.startsWith(`${temp}/`) && /^[\w./-]+$/.test(p.slice(temp.length))) return `"$RUNNER_TEMP${p.slice(temp.length)}"`;
  return /^[\w-][\w./-]*$/.test(p) && !p.split("/").includes("..") ? p : null;
};

/// One line of an upload's path as @actions/glob reads it, held to the one reading both share: a
/// form regularArg takes, or that form after a single `!`, which excludes it; null for any other
/// line, `!!x` and `! x` among them, which the action reads otherwise (the first review of PR 257:
/// the policy dropped every line that started with `!`, and the action reads `!!x` as `x`).
const uploadLine = (line) => {
  const negated = line.startsWith("!");
  const form = regularArg(negated ? line.slice(1) : line);
  return form === null ? null : { negated, form };
};

/// What is wrong with how a secret job uploads what its steps wrote (the verification of step 3b's
/// revision 3, 2026-12-07; the first review of PR 257: upload-artifact follows links, and an agent
/// program could outlive its run and make one after the check). An upload takes only a copy of the
/// harness's own records, made by COPY_RECORDS into a new directory under $RUNNER_TEMP/upload, which
/// no sandbox's mount can write; the three steps stand together, the copy, REGULAR_FILES over
/// exactly that copy, and the upload, each waiting on the one before it; the copy waits on
/// ALONE_STEP, which runs once before it, and in a job that checks the held-out set out, on the
/// set's removal, REMOVE_HELD_OUT_STEP, which runs once, after ALONE_STEP and before the copy; and
/// in such a job, HELD_OUT_LEFT_STEP stands once, right after the upload, and fails the job on a
/// held-out build tree the removal took (the second verification of PR 260, N1).
export function uploadProblems(key, job) {
  const found = [];
  const all = steps(job);
  const holdsSet = all.some((s) => isStep(s, HELD_OUT_STEP));
  const removals = all.flatMap((s, i) => (isStep(s, REMOVE_HELD_OUT_STEP) ? [i] : []));
  if (holdsSet && removals.length !== 1) found.push(`${key} checks the held-out set out, but does not remove it once, as REMOVE_HELD_OUT_STEP`);
  const removal = removals.length === 1 ? removals[0] : -1;
  const lefts = all.flatMap((s, i) => (isStep(s, HELD_OUT_LEFT_STEP) ? [i] : []));
  if (holdsSet && lefts.length !== 1) found.push(`${key} checks the held-out set out, but does not fail once, as HELD_OUT_LEFT_STEP, on a held-out build tree its removal took`);
  if (!holdsSet && lefts.length > 0) found.push(`${key} holds no held-out set, but waits on a removal of one`);
  if (holdsSet && lefts.length === 1 && lefts[0] < removal) found.push(`${key} fails on a held-out build tree the removal took before the removal`);
  const uploads = all.flatMap((s, i) => (/^actions\/upload-artifact@/.test(String(s.uses ?? "")) ? [i] : []));
  const alones = all.flatMap((s, i) => (isStep(s, ALONE_STEP) ? [i] : []));
  if (uploads.length > 0 && alones.length !== 1) found.push(`${key} uploads, but does not check once, as ALONE_STEP, that no process of the sandbox is left`);
  const alone = alones.length === 1 ? alones[0] : -1;
  if (holdsSet && removal >= 0 && alone >= 0 && removal < alone) found.push(`${key} removes the held-out set before it checks that no process of the sandbox is left`);
  for (const i of uploads) {
    const s = all[i];
    const at = `${key}, the upload ${JSON.stringify(String(s.with?.name ?? ""))}`;
    const lines = String(s.with?.path ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .map(uploadLine);
    if (lines.length === 0 || lines.includes(null)) {
      found.push(`${at} takes a path in a form REGULAR_FILES's step cannot name`);
      continue;
    }
    const taken = lines.filter((l) => !l.negated).map((l) => l.form);
    const kind = [...RECORD_SOURCES.keys()].find((k) => taken.length === 1 && taken[0] === `"$RUNNER_TEMP/upload/${k}"`);
    if (kind === undefined) {
      found.push(`${at} takes something other than one copy of a harness script's records under $RUNNER_TEMP/upload`);
      continue;
    }
    const copy = all[i - 2];
    const check = all[i - 1];
    const copyWaits = `always() && steps.alone.outcome == 'success'${holdsSet ? " && steps.removal.outcome == 'success'" : ""}`;
    const wantCopy = { name: COPY_RECORDS_STEP, id: copy?.id, if: copyWaits, run: copyRecordsRun(kind) };
    const wantCheck = { name: REGULAR_FILES_STEP, id: check?.id, if: `always() && steps.${copy?.id}.outcome == 'success'`, run: regularFilesRun(kind) };
    if (typeof copy?.id !== "string" || JSON.stringify(copy) !== JSON.stringify(wantCopy)) found.push(`${at} does not take its path from the step two before it, which copies the harness's records as COPY_RECORDS does, once no process of the sandbox is left${holdsSet ? " and the held-out set is removed" : ""}`);
    if (typeof check?.id !== "string" || JSON.stringify(check) !== JSON.stringify(wantCheck)) found.push(`${at} does not come right after a step that runs ${REGULAR_FILES} over exactly its path, once the copy has passed`);
    if (s.if !== `always() && steps.${check?.id}.outcome == 'success'`) found.push(`${at} does not wait on the check right before it`);
    // The steps before the upload stand contiguous, each at its one offset from it: the check that no
    // process is left, the removal where the job holds the set, the copy and its check. Order alone
    // would let a step in between start a process, or make a link, once the check has passed.
    const aloneAt = i - (holdsSet ? 4 : 3);
    if (alone !== aloneAt) found.push(`${at} is not copied right after the check that no process of the sandbox is left${holdsSet ? " and the held-out set's removal" : ""}, with no step in between`);
    if (holdsSet && removal !== i - 3) found.push(`${at} is not copied right after the held-out set's removal, which comes right after the check that no process is left`);
    // The records of a run that left a held-out build tree are uploaded, and then the job fails.
    if (holdsSet && !(lefts.length === 1 && lefts[0] === i + 1)) found.push(`${at} is not followed right away by the step that fails the job on a held-out build tree the removal took`);
  }
  return found;
}

/// What is wrong with how a step over a tree agent code wrote speaks to the public log (the Fable
/// final pass of PR 260, F1: rm named each entry of the held-out tree it could not remove, names a
/// held-out program chose): its first line is MUTED_STEP_OPENING, which sends everything the step
/// and its commands print to /dev/null and keeps the log as descriptor 3; descriptor 3 is named
/// nowhere else but in an echo of OWN_MESSAGE's form, fixed text or the loop's own variable over
/// fixed places; and no later line opens a descriptor again, so nothing else reaches the log.
export function ownMessageProblems(run) {
  const lines = run.split("\n").filter((l) => l !== "");
  const found = [];
  if (lines[0] !== MUTED_STEP_OPENING) found.push(`the step does not open with ${JSON.stringify(MUTED_STEP_OPENING)}`);
  for (const l of lines.slice(1)) {
    if (/\bexec\b|\/dev\/(?:tty|stdout|stderr|fd)|\/proc\/|&[0-24-9]|[0-24-9]>&|\btee\b|\blogger\b/.test(l)) found.push(`the step's line ${JSON.stringify(l)} opens a way to the log`);
    const uses = l.match(/[^;&|]*>&3/g) ?? [];
    for (const u of uses) if (!OWN_MESSAGE.test(u.replace(/^.*?\b(?=echo )/, "").trim())) found.push(`the step prints ${JSON.stringify(u.trim())}, which is not an echo of fixed text`);
  }
  return found;
}

/// The redirections a shell function of a root half closes with, which mute it as
/// MUTED_STEP_OPENING mutes a step: its own messages reach the log through descriptor 3 alone.
export const MUTED_FUNCTION_CLOSE = "} 3>&2 > /dev/null 2>&1";

/// What keeps the function `name` of the shell script `source` from printing only its own fixed
/// messages: it is defined once, at the start of a line, closes with MUTED_FUNCTION_CLOSE, and its
/// body passes ownMessageProblems as a muted step's would (the verification of the final pass of
/// PR 260, V2: the root half's take-back walks and gives back what agents wrote, and find and chown
/// name what they cannot handle).
export function mutedFunctionProblems(source, name) {
  const lines = source.split("\n");
  const starts = lines.flatMap((l, i) => (l === `${name}() {` ? [i] : []));
  if (starts.length !== 1) return [`the script defines ${name} ${starts.length} times, not once, as ${name}() {`];
  const end = lines.findIndex((l, i) => i > starts[0] && l.startsWith("}"));
  if (end < 0 || lines[end] !== MUTED_FUNCTION_CLOSE) return [`${name} does not close with ${JSON.stringify(MUTED_FUNCTION_CLOSE)}`];
  return ownMessageProblems([MUTED_STEP_OPENING, ...lines.slice(starts[0] + 1, end)].join("\n")).map((p) => `${name}: ${p}`);
}

/// Which of the steps `all` from `from` on run, and the job's status at the end, when the job's
/// status as step `from` comes is `start` (`success`, `failure` after a step that failed, timed
/// out or was killed, or `cancelled`) and each step that runs ends as `end` says (its outcome,
/// success by default, and its outputs): the conditions as GitHub reads them, for the terms the
/// secret jobs' last steps use, `always()`, a step's outcome and a step's output compared with a
/// literal, joined by `&&`; a condition without `always()` waits on `success()`, which holds only
/// while the status is `success`; a step whose outcome is `failure` fails a job that has not been
/// cancelled, one whose outcome is `cancelled` cancels it; any other term throws (the third
/// verification of PR 260, S1: N1 exists for the timeout, the kill and the cancellation).
export function stepsRun(all, from, end, start = "success") {
  if (!["success", "failure", "cancelled"].includes(start)) throw new Error(`a job status stepsRun does not know: ${start}`);
  const done = new Map();
  const ran = [];
  let status = start;
  for (let i = from; i < all.length; i++) {
    const s = all[i];
    const terms = s.if === undefined ? [] : String(s.if).split(" && ");
    let runs = terms.includes("always()") || status === "success";
    for (const t of terms.filter((x) => x !== "always()")) {
      const m = /^steps\.([a-z]+)\.(outcome|outputs\.[a-z]+) (==|!=) '([a-z]*)'$/.exec(t);
      if (m === null) throw new Error(`a condition stepsRun cannot read: ${t}`);
      const [, id, what, op, value] = m;
      const d = done.get(id) ?? { outcome: "skipped", outputs: {} };
      const got = what === "outcome" ? d.outcome : (Object.entries(d.outputs).find(([k]) => `outputs.${k}` === what)?.[1] ?? "");
      runs = runs && (op === "==" ? got === value : got !== value);
    }
    const e = runs ? { outcome: "success", outputs: {}, ...end(s) } : { outcome: "skipped", outputs: {} };
    if (typeof s.id === "string") done.set(s.id, e);
    if (runs) ran.push(i);
    if (e.outcome === "cancelled") status = "cancelled";
    else if (e.outcome === "failure" && status !== "cancelled") status = "failure";
  }
  return { ran, status, failed: status !== "success" };
}

check("every upload of a job that holds a secret takes only a copy of the harness's own records, made once no process of the sandbox is left and the held-out set is gone, and the harness's own run passes the same steps", () => {
  const jobs = new Map(allJobs().map(({ file, id, job }) => [`${file}#${id}`, job]));
  for (const key of SECRET_JOBS.keys()) {
    assert.ok(jobs.has(key), `${key} is no job`);
    assert.deepEqual(uploadProblems(key, jobs.get(key)), []);
  }
  // The harness's fixtures job runs the benchmark and the preliminary run against the stub broker,
  // as their secret steps do: it runs the same check that no process is left, then the same copy
  // and check of each, so that a normal run is shown to pass them.
  const fixtures = steps(jobs.get("harness.yml#fixtures"));
  const runAt = (run) => fixtures.findIndex((s) => s.run === run);
  const aloneAt = runAt(ALONE_STEP.run);
  assert.ok(aloneAt >= 0, "harness.yml#fixtures does not check that no process of the sandbox is left");
  for (const kind of ["bench", "prelim"]) {
    const copyAt = runAt(copyRecordsRun(kind));
    assert.ok(copyAt > aloneAt, `harness.yml#fixtures does not copy the ${kind} records as its job does, after the check that no process is left`);
    assert.equal(fixtures[copyAt + 1]?.run, regularFilesRun(kind), `harness.yml#fixtures does not check the ${kind} copy right after it`);
  }
  // The bench job, the one that checks the held-out set out, planted each way it could go wrong.
  const key = "benchmark.yml#bench";
  const all = steps(jobs.get(key));
  const upload = all.findIndex((s) => /^actions\/upload-artifact@/.test(String(s.uses ?? "")));
  const regular = all.findIndex((s) => s.id === "regular");
  const records = all.findIndex((s) => s.id === "records");
  const removal = all.findIndex((s) => isStep(s, REMOVE_HELD_OUT_STEP));
  const alone = all.findIndex((s) => isStep(s, ALONE_STEP));
  const left = all.findIndex((s) => isStep(s, HELD_OUT_LEFT_STEP));
  assert.ok(left === upload + 1, "the bench job does not fail right after its upload on a held-out build tree the removal took");
  assert.ok(upload === regular + 1 && regular === records + 1 && records === removal + 1 && removal === alone + 1 && alone > 0, "the bench job's check that no process is left, removal, copy, check and upload do not stand in that order, one after another");
  const without = (...at) => all.filter((_, i) => !at.includes(i));
  const swap = (a, b) => all.map((s, i) => (i === a ? all[b] : i === b ? all[a] : s));
  const at = (i, step) => all.map((s, j) => (j === i ? step : s));
  const before = (i, step) => [...all.slice(0, i), step, ...all.slice(i)];
  const path = (p) => at(upload, { ...all[upload], with: { ...all[upload].with, path: p } });
  for (const [what, planted] of [
    ["the removal after the copy", [...without(removal).slice(0, records), all[removal], ...without(removal).slice(records)]],
    ["the removal after the upload", [...without(removal), all[removal]]],
    ["no removal", without(removal)],
    ["neither a removal nor an upload, in a job that holds the set", without(removal, records, regular, upload)],
    ["the removal twice", before(upload, all[removal])],
    ["the removal only on success", at(removal, { ...all[removal], if: undefined })],
    ["a removal that does not show the set gone", at(removal, { ...all[removal], run: all[removal].run.split("\n").slice(0, 2).join("\n") + "\n" })],
    ["the copy whatever the removal says", at(records, { ...all[records], if: "always() && steps.alone.outcome == 'success'" })],
    ["no failure on a held-out build tree the removal took", without(left)],
    ["that failure only on success", at(left, { ...all[left], if: "steps.removal.outputs.left == 'true'" })],
    ["that failure on another output", at(left, { ...all[left], if: "always() && steps.removal.outputs.held == 'true'" })],
    ["that failure by another script", at(left, { ...all[left], run: "echo left\n" })],
    ["that failure before the upload", swap(left, upload)],
    ["that failure after another step", before(left, { name: "Plant", if: "always()", run: "true" })],
    ["that failure twice", before(left, all[left])],
    ["a removal that fails on a build tree it took", at(removal, { ...all[removal], run: all[removal].run.replace('echo "left=true" >> "$GITHUB_OUTPUT"', "exit 1") })],
    ["a removal that does not report a build tree it took", at(removal, { ...all[removal], run: all[removal].run.replace('echo "left=true" >> "$GITHUB_OUTPUT"', "true") })],
    ["no check that no process is left", without(alone)],
    ["the check that no process is left twice", before(records, all[alone])],
    ["the check that no process is left after the removal", swap(alone, removal)],
    ["the copy whatever that check says", at(records, { ...all[records], if: "always() && steps.removal.outcome == 'success'" })],
    ["the copy of another kind of records", at(records, { ...all[records], run: all[records].run.replace(" bench ", " prelim ") })],
    ["the copy from another tree", at(records, { ...all[records], run: all[records].run.replace("/runs/bench", "/runs") })],
    ["the copy by another script", at(records, { ...all[records], run: all[records].run.replace(COPY_RECORDS, REGULAR_FILES) })],
    ["no copy", without(records)],
    ["the upload whatever the check says", at(upload, { ...all[upload], if: "always()" })],
    ["the upload on the check's failure too", at(upload, { ...all[upload], if: "always() && steps.regular.outcome != 'skipped'" })],
    ["no check", without(regular)],
    ["the check after the upload", swap(regular, upload)],
    ["a step between the check and the upload", before(upload, { name: "Plant", if: "always()", run: 'ln -s / "$RUNNER_TEMP/upload/bench/root"' })],
    ["a step between the check that no process is left and the removal", before(removal, { name: "Plant", if: "always()", run: "bash $SANDBOX runs/x sh -c 'sleep 30; ln -s / root' &" })],
    ["a step between the removal and the copy", before(records, { name: "Plant", if: "always()", run: "bash $SANDBOX runs/x sh -c 'sleep 30; ln -s / root' &" })],
    ["the check over another path", at(regular, { ...all[regular], run: all[regular].run.replace("/upload/bench", "/upload") })],
    ["the check in a bash that is not privileged", at(regular, { ...all[regular], run: all[regular].run.replace(" -p ", " ") })],
    ["the check whatever the copy says", at(regular, { ...all[regular], if: "always()" })],
    ["the check of another script", at(regular, { ...all[regular], run: all[regular].run.replace(REGULAR_FILES, "benchmark/harness/stop-broker.sh") })],
    ["an upload of the run's own tree", path("${{ runner.temp }}/runs/bench")],
    ["an upload of the copy and another path", path("${{ runner.temp }}/upload/bench\n${{ runner.temp }}/broker")],
    ["a line the action reads as a path, `!!`", path("${{ runner.temp }}/upload/bench\n!!${{ runner.temp }}/broker")],
    ["a line the action reads as a path, `! !`", path("${{ runner.temp }}/upload/bench\n! !${{ runner.temp }}/broker")],
    ["an upload of a path the check cannot name", path("${{ env.OUT }}")],
    ["an upload of a path above the workspace", path("../runs")],
    ["a second upload of another path, waiting on the same check", before(upload + 1, { ...all[upload], with: { name: "x", path: "${{ runner.temp }}/runs" } })],
  ]) {
    assert.ok(uploadProblems(key, { steps: planted }).length > 0, `a secret job with ${what} passes`);
  }
  // The bench job's last steps, run as GitHub reads their conditions. A held-out build tree the
  // removal took: the records are copied, checked and uploaded, and the job fails after them. Any
  // of the held-out material still there: the removal fails, and nothing is copied or uploaded.
  // The control, a normal end: everything runs but the failure, and the job ends as it came. Each
  // case is run with the job as the run left it: passed, failed by a timeout or a kill, or
  // cancelled, the cases N1 exists for (the third verification of PR 260, S1).
  const runOf = (removalEnd, start, job = all) => stepsRun(job, alone, (s) => (s === job[removal] ? removalEnd : s === job[left] ? { outcome: "failure" } : {}), start);
  for (const start of ["success", "failure", "cancelled"]) {
    const tookTree = runOf({ outputs: { left: "true" } }, start);
    for (const i of [records, regular, upload, left]) assert.ok(tookTree.ran.includes(i), `with a held-out build tree the removal took, in a job of status ${start}, the bench job's step ${i} does not run`);
    assert.ok(tookTree.failed, `with a held-out build tree the removal took, in a job of status ${start}, the bench job passes`);
    const stillThere = runOf({ outcome: "failure" }, start);
    for (const i of [records, regular, upload, left]) assert.ok(!stillThere.ran.includes(i), `with held-out material still there, in a job of status ${start}, the bench job's step ${i} runs`);
    assert.ok(stillThere.failed, `with held-out material still there, in a job of status ${start}, the bench job passes`);
    const normalEnd = runOf({}, start);
    for (const i of [records, regular, upload]) assert.ok(normalEnd.ran.includes(i), `at a normal end, in a job of status ${start}, the bench job's step ${i} does not run`);
    assert.ok(!normalEnd.ran.includes(left), `at a normal end, in a job of status ${start}, the bench job fails on a build tree left`);
    assert.equal(normalEnd.status, start, `at a normal end, the bench job of status ${start} ends otherwise`);
    // The design the second verification of PR 260 refused, planted: a removal that fails on a
    // build tree it took keeps the records from being copied.
    assert.ok(!runOf({ outcome: "failure", outputs: { left: "true" } }, start).ran.includes(records), `a failed removal, in a job of status ${start}, lets the copy run`);
  }
  // A copy without always(), planted: it runs in a job that passed, and the model skips it in one
  // a timeout, a kill or a cancellation ended, as GitHub does, so the records would be lost.
  const noAlways = all.map((s, i) => (i === records ? { ...s, if: "steps.alone.outcome == 'success' && steps.removal.outcome == 'success'" } : s));
  assert.ok(runOf({}, "success", noAlways).ran.includes(records), "a copy without always() does not run in a job that passed");
  for (const start of ["failure", "cancelled"]) assert.ok(!runOf({ outputs: { left: "true" } }, start, noAlways).ran.includes(records), `a copy without always() runs in a job of status ${start}`);
  // A step that waits on success, after one cancelled, is skipped and the job ends cancelled; after
  // one that failed, it is skipped and the job ends failed; the control, after one that passed, runs.
  const pair = [{ id: "a", if: "always()", run: "true" }, { id: "b", run: "true" }];
  for (const [outcome, status] of [["cancelled", "cancelled"], ["failure", "failure"]]) assert.deepEqual(stepsRun(pair, 0, (s) => (s.id === "a" ? { outcome } : {})), { ran: [0], status, failed: true }, `a step after one ${outcome}`);
  assert.deepEqual(stepsRun(pair, 0, () => ({})), { ran: [0, 1], status: "success", failed: false });
  assert.deepEqual(stepsRun(pair, 0, (s) => (s.id === "b" ? { outcome: "failure" } : {}), "cancelled"), { ran: [0], status: "cancelled", failed: true });
  assert.throws(() => stepsRun(pair, 0, () => ({}), "timed_out"), /does not know/);
  assert.throws(() => stepsRun([{ id: "x", if: "success() || always()", run: "true" }], 0, () => ({})), /cannot read/);
  // The removal prints only its own fixed messages, never a name from the tree it walks; each way
  // another could reach the log is planted.
  assert.deepEqual(ownMessageProblems(REMOVE_HELD_OUT_STEP.run), []);
  const removalLines = REMOVE_HELD_OUT_STEP.run.split("\n");
  const withLine = (l) => [...removalLines.slice(0, 2), l, ...removalLines.slice(2)].join("\n");
  for (const [what, run] of [
    ["no muting", removalLines.slice(1).join("\n")],
    ["a muting that keeps standard error", ["exec 3>&1 > /dev/null", ...removalLines.slice(1)].join("\n")],
    ["a tool's message to the log", withLine('rm -rf -- held-out-set 2>&3')],
    ["a listing to the log", withLine('ls -R "$RUNNER_TEMP/runs/bench/held-out" >&3')],
    ["an echo of a name from the tree", withLine('for f in "$RUNNER_TEMP"/runs/bench/held-out/*; do echo "$f" >&3; done')],
    ["an echo of a command's output", withLine('echo "$(ls held-out-set)" >&3')],
    ["the log opened again", withLine("exec 1>&3")],
    ["the terminal", withLine('ls held-out-set > /dev/tty')],
    ["another descriptor", withLine('ls held-out-set >&4')],
  ]) {
    assert.ok(ownMessageProblems(run).length > 0, `a removal with ${what} passes`);
  }
  // So does the root half's take-back, which finds and gives back what the run's uids own in the
  // grants, each way out of its muting planted.
  const stepRoot = read("benchmark/harness/step-root.sh");
  assert.deepEqual(mutedFunctionProblems(stepRoot, "take_back"), []);
  const close = stepRoot.indexOf(`\n${MUTED_FUNCTION_CLOSE}\n`);
  assert.ok(close > 0, "step-root.sh's take_back does not close muted");
  const beforeClose = (l) => `${stepRoot.slice(0, close)}\n${l}${stepRoot.slice(close)}`;
  for (const [what, source] of [
    ["no muting", stepRoot.replace(`\n${MUTED_FUNCTION_CLOSE}\n`, "\n}\n")],
    ["a muting that keeps standard error", stepRoot.replace(`\n${MUTED_FUNCTION_CLOSE}\n`, "\n} 3>&2 > /dev/null\n")],
    ["a tool's message to the log", beforeClose('  find -P "$g" 2>&3')],
    ["an echo of a name from a grant", beforeClose('  echo "$g" >&3')],
    ["the log opened again", beforeClose("  exec 2>&3")],
    ["a second definition", `${stepRoot}\ntake_back() {\n  true\n}\n`],
  ]) {
    assert.ok(mutedFunctionProblems(source, "take_back").length > 0, `a take-back with ${what} passes`);
  }
  // An exclusion in the one form both readings share stays an exclusion.
  assert.deepEqual(uploadProblems(key, { steps: path("${{ runner.temp }}/upload/bench\n!${{ runner.temp }}/upload/bench/x") }), []);
  // The prelim job, which holds no held-out set: its check that no process is left stands right
  // before its copy, and nothing may come between them.
  const pkey = "prelim.yml#prelim";
  const p = steps(jobs.get(pkey));
  const pAlone = p.findIndex((s) => isStep(s, ALONE_STEP));
  const pRecords = p.findIndex((s) => s.id === "records");
  assert.ok(pAlone > 0 && pRecords === pAlone + 1, "the prelim job's check that no process is left does not stand right before its copy");
  const pBefore = (i, step) => [...p.slice(0, i), step, ...p.slice(i)];
  const pWithout = (i) => p.filter((_, j) => j !== i);
  for (const [what, planted] of [
    ["a step between the check that no process is left and the copy", pBefore(pRecords, { name: "Plant", if: "always()", run: "bash $SANDBOX runs/x sh -c 'sleep 30; ln -s / root' &" })],
    ["the check that no process is left one step earlier", [...pWithout(pAlone).slice(0, pAlone - 1), p[pAlone], ...pWithout(pAlone).slice(pAlone - 1)]],
    ["no check that no process is left", pWithout(pAlone)],
  ]) {
    assert.ok(uploadProblems(pkey, { steps: planted }).length > 0, `the prelim job with ${what} passes`);
  }
});

check("the broker, the one process that holds the key, starts under permission.json's flags, root out of every reach, and every job runs its Node", () => {
  // The flags: Node's permission model, no code from strings and no node:sqlite, reads of the
  // broker, its pure rules and its limits alone, and none of the flags that would let it start, load or write
  // anything. What the broker's own code imports or calls guarantees nothing, since
  // process.getBuiltinModule reaches any built-in; the flags do, and the shape of what it sends.
  const flags = PERMISSION.broker.flags;
  for (const f of ["--permission", "--disallow-code-generation-from-strings", "--no-experimental-sqlite"]) assert.ok(flags.includes(f), `the broker's flags lose ${f}`);
  assert.deepEqual(flags.filter((f) => f.startsWith("--allow-")).sort(), ["--allow-fs-read=$GITHUB_WORKSPACE/benchmark/harness/broker-limits.json", "--allow-fs-read=$GITHUB_WORKSPACE/benchmark/harness/broker-rules.ts", "--allow-fs-read=$GITHUB_WORKSPACE/benchmark/harness/broker.ts"]);
  for (const r of PERMISSION.refused) assert.ok(!flags.some((f) => f.startsWith(r)), `the broker's flags hold ${r}`);
  assert.match(PERMISSION.node, /^\d+\.\d+\.\d+$/);
  // Any other relative import would fail as the broker ran, since its flags let it read no other
  // file: it imports its pure rules alone (benchmark/harness/broker-rules.ts), which import nothing.
  const RULES = "benchmark/harness/broker-rules.ts";
  assert.deepEqual([...new Set(readSecretModule(PERMISSION.broker.script, moduleSource(PERMISSION.broker.script)).imports)], [RULES], "the broker imports a file beyond its rules, which its flags do not let it read");
  const rules = readSecretModule(RULES, moduleSource(RULES));
  assert.deepEqual([rules.imports, rules.builtins], [[], []], "the broker's rules import a file or a builtin");
  // start-broker.sh starts it so, and nothing else.
  const script = read("benchmark/harness/start-broker.sh");
  assert.deepEqual(startBrokerProblems(script), []);
  for (const [what, text] of [
    ["--allow-child-process among the flags", script.replace("--permission", "--permission --allow-child-process")],
    ["no env -i", script.replace('/usr/bin/env -i PATH="$PATH" ', "")],
    ["Node found through PATH", script.replace('"$RUNNER_TOOL_CACHE/node/' + "24.22.1" + '/x64/bin/node"', "node")],
    ["env found through PATH", script.replace('/usr/bin/env -i PATH="$PATH" ', 'env -i PATH="$PATH" ')],
    ["no core limit", script.replace("ulimit -c 0\n", "")],
    ["no mask", script.replace("umask 0177\n", "")],
    ["a mask after the broker starts", script.replace("umask 0177\n", "").replace(/(> "\$dir\/log" 2>&1 &\n)/, "$1umask 0177\n")],
    ["a second node", `${script}node -e 1\n`],
    // The re-check of 4ab15da: lines added before the key's line, each a way to leak the key.
    ["a trace", script.replace("ulimit -c 0\n", "set -x\nulimit -c 0\n")],
    ["the key written to a file", script.replace("ulimit -c 0\n", 'printf %s "$ANTHROPIC_API_KEY" > "$RUNNER_TEMP/k"\nulimit -c 0\n')],
    ["the key handed to another program", script.replace("ulimit -c 0\n", '/usr/bin/printf %s "$ANTHROPIC_API_KEY" | sha256sum\nulimit -c 0\n')],
  ]) {
    assert.ok(startBrokerProblems(text).length > 0, `a start-broker.sh with ${what} passes`);
    // And the pin, which holds the file whole, fails on it whatever the rules above read.
    assert.notEqual(digest(text), PINNED_FILES.get("benchmark/harness/start-broker.sh"), `a start-broker.sh with ${what} keeps its pin`);
  }
  for (const file of ["start-broker.sh", "stop-broker.sh", "lock-sudo.sh", "sandbox-root.sh", "fetch-held-out.sh"]) assert.ok(PINNED_FILES.has(`benchmark/harness/${file}`), `${file}, on the key's path, the held-out token's or the lock's, is not pinned whole`);
  assert.ok(PINNED_FILES.has(HELD_OUT_COMMIT_SCRIPT), `${HELD_OUT_COMMIT_SCRIPT}, which reads the held-out set beside the checker, is not pinned whole`);
  // The held-out step's script is held by its pin, whose digest is its exact text: no rule over its
  // lines stands for that (the review of aafe59b found a denylist of them easy to pass).
  // held-out-set, where it checks the set out, is no path of the repository in any form: a link
  // tracked there would take the checkout wherever it pointed (the review of aafe59b).
  assert.deepEqual(heldOutPathProblems(tracked()), []);
  assert.ok(heldOutPathProblems(new Set(["held-out-set"])).length > 0 && heldOutPathProblems(new Set(["held-out-set/x.md"])).length > 0, "a tracked held-out-set passed");
  // Every job sets up that Node: the secret jobs, the jobs that run the harness's tests and the
  // planted escapes among them, and the rest.
  assert.deepEqual(nodeProblems(allJobs()), []);
  for (const v of [24, "24", "24.x", "lts/*", undefined]) {
    const planted = [{ file: "x.yml", id: "y", job: { steps: [{ uses: "actions/setup-node@0", with: v === undefined ? {} : { "node-version": v } }] } }];
    assert.ok(nodeProblems(planted).length > 0, `a job that sets up Node ${v} passes`);
  }
  // Every job that runs the sandbox takes root from the runner's user before it, and checks at its
  // end that it is still out of reach.
  for (const { file, id, job } of allJobs()) assert.deepEqual(sudoLockProblems(`${file}#${id}`, job), []);
  // Planted, in each job that starts a line through the root half: no step-check, one that runs
  // after another step, one changed, and two.
  for (const { file, id, job } of allJobs().filter(({ job }) => steps(job).some((s) => String(s.run ?? "").includes(STEP_ENTRY)))) {
    const all = steps(job);
    const at = all.findIndex((s) => isStep(s, STEP_CHECK_STEP));
    assert.ok(at > 0, `${file}#${id} runs no step-check`);
    const moved = [...all.slice(0, at), all[at + 1], all[at], ...all.slice(at + 2)];
    for (const [what, planted] of [
      ["no step-check", all.filter((_, i) => i !== at)],
      ["step-check after another step", moved],
      ["step-check changed", all.map((s, i) => (i === at ? { ...s, run: `${s.run} || true` } : s))],
      ["step-check twice", [...all.slice(0, at + 1), all[at], ...all.slice(at + 1)]],
    ]) {
      assert.ok(sudoLockProblems(`${file}#${id}`, { ...job, steps: planted }).some((p) => p.includes("STEP_CHECK_STEP")), `${file}#${id} with ${what} passes`);
    }
  }
  assert.ok(allJobs().some(({ file, id, job }) => !SECRET_JOBS.has(`${file}#${id}`) && sudoLockProblems(`${file}#${id}`, { steps: steps(job).filter((s) => !isStep(s, LOCK_STEP)) }).length > 0), "no job that runs the sandbox outside the secret jobs proves the lock on every change");
  // Planted: each way a secret job's broker could go wrong.
  const job = {
    steps: [
      { uses: "actions/checkout@0", with: { "persist-credentials": false } },
      { uses: "actions/setup-node@0", with: { "node-version": PERMISSION.node, "package-manager-cache": false } },
      LOCK_STEP,
      HELD_OUT_STEP,
      BROKER_STEP,
      { name: "Run", run: 'node --disallow-code-generation-from-strings benchmark/harness/bench.ts --sandbox "$SANDBOX" --broker "$RUNNER_TEMP/broker/socket"' },
      STOP_STEP,
    ],
  };
  assert.deepEqual(brokerProblems("x.yml#y", job), []);
  assert.deepEqual(sudoLockProblems("x.yml#y", job), []);
  const at = (k, step) => ({ steps: job.steps.map((s, i) => (i === k ? step : s)) });
  const without = (k) => ({ steps: job.steps.filter((_, i) => i !== k) });
  for (const [what, planted] of [
    ["the broker's step changed", at(4, { ...BROKER_STEP, run: "bash benchmark/harness/start-broker.sh --allow-child-process" })],
    ["the key in the harness's step", at(5, { ...job.steps[5], env: { ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}" } })],
    ["a harness that does not talk to the broker", at(5, { name: "Run", run: 'node benchmark/harness/bench.ts --sandbox "$SANDBOX"' })],
    ["the held-out checkout keeping its token", at(3, { uses: "actions/checkout@0", with: { token: HELD_OUT_TOKEN } })],
    // Run 3 of the plan: actions/checkout of the held-out repository printed its commit's subject.
    ["the held-out set checked out by actions/checkout", at(3, { uses: "actions/checkout@0", with: { repository: "Menteion/mente-bench-heldout", token: HELD_OUT_TOKEN, "persist-credentials": false } })],
    ["the held-out repository checked out by actions/checkout with no secret", { steps: [...job.steps.slice(0, 3), { uses: "actions/checkout@0", with: { repository: "menteion/MENTE-BENCH-HELDOUT" } }, ...job.steps.slice(3)] }],
    ["the held-out step changed", at(3, { ...HELD_OUT_STEP, run: "bash benchmark/harness/fetch-held-out.sh; git -C held-out-set log -1" })],
    ["the key in the held-out step", at(3, { ...HELD_OUT_STEP, env: { ...HELD_OUT_STEP.env, ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}" } })],
    ["the held-out set checked out twice", { steps: [...job.steps.slice(0, 4), HELD_OUT_STEP, ...job.steps.slice(4)] }],
    ["the held-out step run in the job's environment", at(3, { ...HELD_OUT_STEP, run: "bash benchmark/harness/fetch-held-out.sh" })],
    ["a trace set for later steps before the secrets", { steps: [...job.steps.slice(0, 2), { run: 'echo "SHELLOPTS=xtrace" >> "$GITHUB_ENV"' }, ...job.steps.slice(2)] }],
    ["a program put first on PATH before the secrets", { steps: [...job.steps.slice(0, 2), { run: 'echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"' }, ...job.steps.slice(2)] }],
    // The re-check of c55cf8f: the runner's bash read BASH_ENV and SHELLOPTS before the step's
    // first line, the token already in its environment; env, mktemp and bash came from PATH; and
    // the token stood on env's command line.
    ["BASH_ENV set for later steps before the held-out step", { steps: [...job.steps.slice(0, 3), { run: 'echo "BASH_ENV=$RUNNER_TEMP/x.sh" >> "$GITHUB_ENV"' }, ...job.steps.slice(3)] }],
    ["SHELLOPTS=xtrace set for later steps before the broker's step", { steps: [...job.steps.slice(0, 4), { run: 'echo "SHELLOPTS=xtrace" >> "$GITHUB_ENV"' }, ...job.steps.slice(4)] }],
    ["the held-out step in the runner's shell", at(3, { name: HELD_OUT_STEP.name, if: HELD_OUT_STEP.if, env: HELD_OUT_STEP.env, run: HELD_OUT_STEP.run })],
    ["the broker's step in the runner's shell", at(4, { name: BROKER_STEP.name, env: BROKER_STEP.env, run: BROKER_STEP.run })],
    ["a shell found through PATH", at(3, { ...HELD_OUT_STEP, shell: SECRET_SHELL.replace("/usr/bin/bash ", "bash ") })],
    // The final pass on 89c7691: an exported function in place of printf printed the secret.
    ["a shell whose bash is not privileged", at(3, { ...HELD_OUT_STEP, shell: SECRET_SHELL.replace(" -p ", " ") })],
    ["fetch-held-out.sh in a bash that is not privileged", at(3, { ...HELD_OUT_STEP, run: HELD_OUT_STEP.run.replace(" -p ", " ") })],
    ["start-broker.sh in a bash that is not privileged", at(4, { ...BROKER_STEP, run: BROKER_STEP.run.replace(" -p ", " ") })],
    ["env found through PATH in the held-out step", at(3, { ...HELD_OUT_STEP, run: HELD_OUT_STEP.run.replace("/usr/bin/env ", "env ") })],
    ["mktemp found through PATH", at(3, { ...HELD_OUT_STEP, run: HELD_OUT_STEP.run.replace("/usr/bin/mktemp", "mktemp") })],
    ["the held-out token on env's command line", at(3, { ...HELD_OUT_STEP, run: 'home="$(/usr/bin/mktemp -d)"\n/usr/bin/env -i PATH=/usr/bin:/bin HOME="$home" HELD_OUT_TOKEN="$HELD_OUT_TOKEN" HELD_OUT_COMMIT="$HELD_OUT_COMMIT" /usr/bin/bash --noprofile --norc -p benchmark/harness/fetch-held-out.sh\n' })],
    ["bash found through PATH in the broker's step", at(4, { ...BROKER_STEP, run: "bash benchmark/harness/start-broker.sh" })],
    ["the key as the checkout's token", at(3, { uses: "actions/checkout@0", with: { token: "${{ secrets.ANTHROPIC_API_KEY }}", "persist-credentials": false } })],
    ["another secret as the checkout's token", at(3, { uses: "actions/checkout@0", with: { token: "${{ secrets.OTHER }}", "persist-credentials": false } })],
    ["the held-out token in a step's env", at(5, { ...job.steps[5], env: { HELD_OUT: HELD_OUT_TOKEN } })],
    ["the held-out token in the checkout's env", at(3, { ...job.steps[3], env: { TOKEN: HELD_OUT_TOKEN } })],
    ["the key in the job's env", { ...job, env: { ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}" } }],
    ["no stop", { steps: job.steps.slice(0, 6) }],
    ["a stop that is not last", { steps: [...job.steps.slice(0, 5), STOP_STEP, job.steps[5]] }],
    ["a stop without the lock's check", at(6, { ...STOP_STEP, run: "bash benchmark/harness/stop-broker.sh\n" })],
    ["the broker started twice", { steps: [...job.steps.slice(0, 5), BROKER_STEP, ...job.steps.slice(5)] }],
    ["no lock", without(2)],
    ["the lock after the key is in reach", { steps: [job.steps[0], job.steps[1], job.steps[3], LOCK_STEP, ...job.steps.slice(4)] }],
    ["the lock under a condition", at(2, { ...LOCK_STEP, if: "false" })],
    ["no setup-node", without(1)],
    ["another Node", at(1, { uses: "actions/setup-node@0", with: { "node-version": "24" } })],
  ]) {
    assert.ok(brokerProblems("x.yml#y", planted).length > 0, `a secret job with ${what} passes`);
  }
  assert.ok(brokerProblems("x.yml#y", job, { env: { K: "${{ secrets.ANTHROPIC_API_KEY }}" } }).length > 0, "a secret job whose workflow's env holds the key passes");
  // Planted: a job that runs the sandbox and holds no secret.
  const watched = (s) => ({ ...s, if: "steps.watch.outputs.run != 'false'" });
  const fixtures = { steps: [watched(LOCK_STEP), watched({ name: "Prove", run: 'node benchmark/harness/sandbox-check.ts --sandbox "$SANDBOX"' }), LOCKED_STEP] };
  assert.deepEqual(sudoLockProblems("x.yml#f", fixtures), []);
  for (const [what, planted] of [
    ["no lock", { steps: fixtures.steps.slice(1) }],
    ["the lock after the sandbox", { steps: [fixtures.steps[1], fixtures.steps[0], fixtures.steps[2]] }],
    ["no check at the end", { steps: fixtures.steps.slice(0, 2) }],
    ["a check that is not last", { steps: [fixtures.steps[0], fixtures.steps[2], fixtures.steps[1]] }],
  ]) {
    assert.ok(sudoLockProblems("x.yml#f", planted).length > 0, `a job that runs the sandbox with ${what} passes`);
  }
});
/// A node a job of SECRET_JOBS starts without disallowing code generation from strings.
const NODE_WITHOUT_GUARD = /(^|[\s;&|(])node\s+(?!--disallow-code-generation-from-strings\s)/;

check("a node line without the flag that refuses code from strings is read as one", () => {
  for (const line of ["node benchmark/harness/bench.ts", "x && node -e 1", "(node x.mjs)"]) assert.match(line, NODE_WITHOUT_GUARD, line);
  assert.doesNotMatch("node --disallow-code-generation-from-strings benchmark/harness/bench.ts --budget 1", NODE_WITHOUT_GUARD);
});

/// The keys of an entry of permission.json's `steps`: what the step declares (its script and what
/// it reads) and what the policy derives from the script's imports (the files it loads, their
/// builtins and the spawners among them), and what it writes, which each of its lines' `--out`
/// derives (writesOf). Its environment is no key: the job's pinned file, the passed names its scripts
/// read and the anchors its grants start with give it. A step that runs on the host, outside the
/// root half, also holds `"host": true` (isHost), which only the harness's job may run.
const STEP_KEYS = ["builtins", "files", "fsFiles", "netFiles", "reads", "script", "spawners", "writes"];
/// The one module of a secret step that may load node:fs, and the one that may load node:net, as
/// each step's `fsFiles` and `netFiles` name them (S1, T1 and T4, in the gate classes' design); and
/// the broker, which no secret step loads, since its pure rules moved to broker-rules.ts.
const STEP_FS = "benchmark/harness/step-fs.ts";
const STEP_NET = "benchmark/harness/step-net.ts";
const BROKER_MODULE = "benchmark/harness/broker.ts";

/// The write grants each step through a root half may hold, and no other (R1 in the gate classes'
/// design): its `--out` subtree under the runs root, and for sandbox-check its write probe, the
/// directory outside the canary's own that the sandbox must keep unwritten. Default-deny: a step
/// this map does not name may write nothing.
export const WRITE_ALLOWLIST = new Map([
  ["sandbox-check", ["$RUNNER_TEMP/runs/sandbox-check/*", "$RUNNER_TEMP/runs/write-probe/*"]],
  ["check", []],
  ["bench", ["$RUNNER_TEMP/runs/bench/*"]],
  ["bench-merge", ["$RUNNER_TEMP/runs/bench/*"]],
  ["prelim", ["$RUNNER_TEMP/runs/prelim/*"]],
  ["probe", ["$RUNNER_TEMP/runs/probe/*"]],
]);

/// The places a later process of a secret job runs from, or reads as configuration, which no write
/// grant of a step through a root half may cover or lie inside (R1, row 13), each with its reason;
/// and every directory on the PATH of a secret job's pinned environment (noWritePlaces).
const NO_WRITE_PLACES = new Map([
  ["$GITHUB_WORKSPACE", "the repository, whose start-broker.sh, broker.ts, sandbox.sh and canary source later steps run"],
  ["$RUNNER_TOOL_CACHE", "the tool cache, whose node the broker runs on"],
  ["$HOME", "the runner's home, CARGO_HOME and its bin, first on the steps' PATH, among it"],
  ["/home/runner", "the runner's home, as a path"],
  ["$RUNNER_TEMP/_runner_file_commands", "GITHUB_ENV and GITHUB_PATH, which set the environment of every later step"],
  ["$RUNNER_TEMP/rustup", "RUSTUP_HOME, whose toolchain rustc runs from"],
  ["$RUNNER_TEMP/odin", "the --odin binary's directory"],
  ["$RUNNER_TEMP/canary", "the --canary directory"],
  ["$RUNNER_TEMP/broker", "the broker's directory, whose pid file stop-broker.sh reads"],
  ["/usr/bin", "a directory on an unconfined form's PATH"],
  ["/bin", "a directory on an unconfined form's PATH"],
]);

/// NO_WRITE_PLACES, and each directory on the PATH of each pinned environment of a secret job
/// (.github/tool-env), which a later step's command is looked up in.
export function noWritePlaces() {
  const places = new Map(NO_WRITE_PLACES);
  for (const file of [...tracked()].filter((t) => /^\.github\/tool-env\/.+\.env$/.test(t)).sort()) {
    const line = read(file).split("\n").find((l) => l.startsWith("PATH="));
    for (const d of (line ?? "").slice("PATH=".length).split(":").filter((x) => x !== "")) if (!places.has(d)) places.set(d, `a directory on the PATH of ${file}`);
  }
  return places;
}

/// Whether a write grant covers `place` (the place is its path, or lies under a grant ending in
/// `/*`; `*` covers everything) or lies inside it, comparing the paths as written, by their names.
export function writeTouches(grant, place) {
  if (grant === "*") return true;
  const wildcard = grant.endsWith("/*");
  const names = (p) => p.split("/").filter((x) => x !== "");
  const g = names(wildcard ? grant.slice(0, -2) : grant);
  const p = names(place);
  const prefix = (a, b) => a.length <= b.length && a.every((x, i) => x === b[i]);
  return (prefix(g, p) && (wildcard || g.length === p.length)) || prefix(p, g);
}

/// What is wrong with the write grants of the step `entry` through a root half (R1): each must be
/// one of its WRITE_ALLOWLIST's, and none may cover or lie inside a place of noWritePlaces, so that
/// the list stays disjoint from every grant even as the allowlist grows.
export function writeGrantProblems(entry, writes, places = noWritePlaces()) {
  const found = [];
  const allowed = WRITE_ALLOWLIST.get(entry);
  if (allowed === undefined && writes.length > 0) found.push(`permission.json's step ${entry} writes, and WRITE_ALLOWLIST names no grant for it`);
  for (const w of writes) {
    if (allowed !== undefined && !allowed.includes(w)) found.push(`permission.json's step ${entry} writes ${w}, which is none of its grants in WRITE_ALLOWLIST`);
    for (const [place, why] of places) if (writeTouches(w, place)) found.push(`permission.json's step ${entry} writes ${w}, which covers or lies inside ${place}: ${why}`);
  }
  return found;
}
/// Whether the read grant `read` covers every place the write grant `write` names, comparing the
/// paths as written, by their names: `*` covers everything, and a grant ending in `/*` its
/// directory and everything under it.
export function readCovers(read, write) {
  if (read === "*") return true;
  if (!read.endsWith("/*")) return false;
  const names = (p) => p.replace(/\/\*$/, "").split("/").filter((x) => x !== "");
  const r = names(read);
  const w = names(write);
  return write !== "*" && r.length <= w.length && r.every((x, i) => x === w[i]);
}

/// What is wrong with a step's grants where it writes and does not read: benchmark/harness/step-fs.ts
/// reads where it writes (adoptRoot's lstat and realpath, a create's lstat), so a write no read
/// covers fails at the step's first call (the verification of PR 260, V1: the probe's line wrote its
/// --out and read none of it, and CI ran the probe only as --plan).
export function readCoverProblems(entry, reads, writes) {
  return writes.filter((w) => !reads.some((r) => readCovers(r, w))).map((w) => `permission.json's step ${entry} writes ${w}, which none of its reads covers, though step-fs reads where it writes`);
}

/// The sandbox's configuration, the one file a step may be granted by its absolute path.
const SANDBOX_CONF = "/etc/mente-sandbox.conf";
/// Whether `grant` is a place a step may read, each as its line writes it, its form read by
/// parseGrant alone (lib/policy-runtime.mjs), the reader runtimeConfig refuses by: everything
/// (READS_EVERYWHERE's alone), everything below an anchor, or the sandbox's configuration.
const readPlace = (grant) => {
  const p = parseGrant(grant);
  return p !== null && (p.everywhere || (p.anchor !== null && p.wildcard) || grant === SANDBOX_CONF);
};
/// Whether `grant` is a place a step may write, as writesOf derives them from its `--out`:
/// everywhere (WRITES_EVERYWHERE's alone), or everything in a directory below the runner's temp or
/// below the workspace, never the workspace whole or HOME, which holds it.
const writePlace = (grant) => {
  const p = parseGrant(grant);
  return p !== null && (p.everywhere || ((p.anchor === "RUNNER_TEMP" || p.anchor === "GITHUB_WORKSPACE") && p.names.length > 0 && p.wildcard));
};
/// The files every node step reads before its script: the preload, its hooks and their library,
/// its configuration, and the package's manifest, whose `"type": "module"` makes ES modules of `.ts`.
const RUNTIME_READS = [PRELOAD, ".github/scripts/policy-hooks.mjs", ".github/scripts/lib/policy-runtime.mjs", RUNTIME_CONFIG, "package.json"];
/// The names of its environment a module reads: each `process.env.NAME`, but those it assigns or
/// deletes. A name read another way is never passed, so a step without it runs as without the name.
export const envReads = (text) => [...text.matchAll(/(?<!delete\s+)\bprocess\.env\.([A-Z_][A-Z0-9_]*)\b(?!\s*=(?!=))/g)].map((m) => m[1]);
/// The passed names, from PASSED_FILE, none of them a secret's.
const PASSED = parsePassed(read(PASSED_FILE));

/// A secret node step's closure, from its script: every tracked file it loads (its imports,
/// followed, and COMPUTED_LOADS's), what those loads take from the held-out set, the builtins they
/// import, the modules of SPAWNERS among them, and the names of the environment they read.
export function closureOf(script) {
  const files = new Set();
  const builtins = new Set();
  const held = new Set();
  const env = new Set();
  const pending = [script];
  while (pending.length > 0) {
    const f = pending.pop();
    if (files.has(f) || !tracked().has(f)) continue;
    files.add(f);
    const text = moduleSource(f);
    const r = readSecretModule(f, text);
    pending.push(...r.imports, ...(COMPUTED_LOADS.get(f)?.loads ?? []));
    for (const b of r.builtins) builtins.add(b);
    for (const h of COMPUTED_LOADS.get(f)?.held ?? []) held.add(h);
    for (const n of envReads(text)) env.add(n);
  }
  return {
    files: [...files, ...held].sort(),
    builtins: [...builtins].sort(),
    spawners: [...files].filter((f) => SPAWNERS.has(f)).sort(),
    env: [...env].sort(),
  };
}

/// The environment of the step `entry` in the job `job`: the job's pinned pairs, and the names
/// PASSED_FILE holds that its scripts read or its grants start with (the preload reads an anchor from
/// its environment), sorted.
export const stepEnv = (job, entry, passed = PASSED, pinnedText = read(jobEnvFile(job))) => {
  const s = PERMISSION.steps[entry];
  const names = new Set([...closureOf(s.script).env, ...grantAnchors([...s.reads, ...s.writes])]);
  return { pinned: parseJobEnv(pinnedText), passed: [...names].filter((n) => passed.has(n)).sort() };
};

/// Whether a grant of reads covers a file of the repository.
const covers = (grant, file) => {
  const p = parseGrant(grant);
  if (p === null || !(p.everywhere || (p.anchor === "GITHUB_WORKSPACE" && p.wildcard))) return false;
  const dir = p.names.join("/");
  return dir === "" || file === dir || file.startsWith(`${dir}/`);
};

/// What the rules of STEP_RULES read of a step: its entry's name, its entry of permission.json, the
/// closure of its script, and the builtins each tracked file of that closure imports.
export const stepRuleContext = (entry, s, derived, builtinsOf = (file) => readSecretModule(file, moduleSource(file)).builtins) => ({ entry, s, derived, builtinsOf });
const strings = (x) => Array.isArray(x) && x.every((y) => typeof y === "string");
/// The rules of a secret step's grants and doors, each with its plant, a change of the bench step's
/// context that this rule alone refuses: the check below runs every plant against every rule, and
/// requires each plant refused with its rule and let through with that rule alone taken out, so
/// that no rule stands without a plant that fails without it (the Fable final pass of PR 260, L2:
/// three rules of these passed every check with the rule removed, since each plant asked only that
/// some problem was found). One door each for files and sockets (S1, T1 and T4): fsFiles is exactly
/// step-fs.ts, netFiles exactly step-net.ts where the step reaches the broker and nothing otherwise,
/// no other module of the step imports node:fs or node:net, which the runtime's hooks refuse as it
/// runs too, and no secret step loads the broker; and every write grant is of the step's own and
/// lies under one of its reads, since step-fs reads where it writes.
export const STEP_RULES = [
  {
    key: "the file door",
    problems: ({ entry, s }) => (JSON.stringify(s.fsFiles) !== JSON.stringify([STEP_FS]) ? [`permission.json's step ${entry}: its fsFiles is not exactly ${STEP_FS}`] : []),
    plant: (c) => ({ ...c, s: { ...c.s, fsFiles: [STEP_FS, "benchmark/harness/bench.ts"] } }),
  },
  {
    key: "the socket door",
    problems: ({ entry, s, derived }) => {
      const net = derived.builtins.includes("net");
      return JSON.stringify(s.netFiles) !== JSON.stringify(net ? [STEP_NET] : []) ? [`permission.json's step ${entry}: its netFiles is not ${net ? `exactly ${STEP_NET}` : "empty, since no module of it imports node:net"}`] : [];
    },
    plant: (c) => ({ ...c, s: { ...c.s, netFiles: [STEP_NET, "benchmark/harness/bench.ts"] } }),
  },
  {
    key: "no broker in a step",
    problems: ({ entry, derived }) => (derived.files.includes(BROKER_MODULE) ? [`permission.json's step ${entry} loads ${BROKER_MODULE}, the one process that holds the key: its pure rules are broker-rules.ts`] : []),
    // The broker's own imports of node:fs and node:net taken away, which the door rules would refuse.
    plant: (c) => ({ ...c, derived: { ...c.derived, files: [...c.derived.files, BROKER_MODULE] }, builtinsOf: (file) => (file === BROKER_MODULE ? [] : c.builtinsOf(file)) }),
  },
  {
    key: "node:fs through the file door alone",
    problems: ({ entry, derived, builtinsOf }) =>
      derived.files
        .filter((x) => tracked().has(x) && x !== STEP_FS && builtinsOf(x).some((b) => b === "fs" || b.startsWith("fs/")))
        .map((file) => `permission.json's step ${entry}: ${file} imports node:fs, which ${STEP_FS} alone may`),
    plant: (c) => ({ ...c, builtinsOf: (file) => (file === "benchmark/harness/bench.ts" ? [...c.builtinsOf(file), "fs/promises"] : c.builtinsOf(file)) }),
  },
  {
    key: "node:net through the socket door alone",
    problems: ({ entry, derived, builtinsOf }) =>
      derived.files.filter((x) => tracked().has(x) && x !== STEP_NET && builtinsOf(x).includes("net")).map((file) => `permission.json's step ${entry}: ${file} imports node:net, which ${STEP_NET} alone may`),
    plant: (c) => ({ ...c, builtinsOf: (file) => (file === "benchmark/harness/bench.ts" ? [...c.builtinsOf(file), "net"] : c.builtinsOf(file)) }),
  },
  {
    key: "the step's own write grants",
    problems: ({ entry, s }) => (s.host !== true && strings(s.writes) ? writeGrantProblems(entry, s.writes) : []),
    plant: (c) => ({ ...c, s: { ...c.s, writes: [...c.s.writes, "$RUNNER_TEMP/broker/*"] } }),
  },
  {
    key: "each write under a read",
    problems: ({ entry, s }) => (strings(s.reads) && strings(s.writes) ? readCoverProblems(entry, s.reads, s.writes) : []),
    plant: (c) => ({ ...c, s: { ...c.s, reads: c.s.reads.filter((r) => r !== "$RUNNER_TEMP/*") } }),
  },
  {
    // A variable the step's line passes as a literal (S2 of the design of step 3b: the canary's,
    // which the frozen environment no longer lets sandbox-check write) is one its own modules read,
    // so that no line carries a name nothing of the step uses.
    key: "the step's own variables",
    problems: ({ entry, s, derived }) => Object.keys(s.env ?? {}).filter((n) => !derived.env.includes(n)).map((n) => `permission.json's step ${entry} passes ${n}, which no module of it reads`),
    plant: (c) => ({ ...c, s: { ...c.s, env: { MENTE_PLANT_UNREAD: "x" } } }),
  },
];

/// What is wrong with the entry `entry` of permission.json's `steps`: its keys; its configuration,
/// as the preload reads it; its derived fields, each equal to what its script's imports give, so
/// that no grant of a load is written by hand; and its reads, each of the places a step may be
/// given, everywhere for READS_EVERYWHERE's alone, covering every file it loads.
export function permissionStepProblems(permission, entry, rules = STEP_RULES) {
  const s = permission.steps?.[entry];
  const keys = Object.keys(s ?? {}).filter((k) => k !== "host" && k !== "env" && k !== "childWrites").sort();
  if (JSON.stringify(keys) !== JSON.stringify(STEP_KEYS)) return [`permission.json's step ${entry} has the keys ${keys.join(", ")}, not ${STEP_KEYS.join(", ")}`];
  if (Object.hasOwn(s, "host") && s.host !== true) return [`permission.json's step ${entry} has host ${JSON.stringify(s.host)}, not true or absent`];
  const found = [];
  // A step through the root half writes only directories below the runs root, each of which the
  // root half binds; only a host one, which no secret job runs, may write elsewhere.
  if (s.host !== true) {
    try {
      writeDirs(permission, entry);
    } catch (e) {
      found.push(e.message);
    }
  }
  try {
    runtimeConfig(permission, entry);
  } catch (e) {
    found.push(`permission.json's step ${entry}: ${e.message}`);
  }
  if (typeof s.script !== "string" || !tracked().has(s.script)) return [...found, `permission.json's step ${entry} runs ${s.script}, which is no file of the repository`];
  const derived = closureOf(s.script);
  for (const k of ["files", "builtins", "spawners"]) {
    if (JSON.stringify(s[k]) !== JSON.stringify(derived[k])) found.push(`permission.json's step ${entry}: its ${k} is not what ${s.script}'s imports derive, ${JSON.stringify(derived[k])}`);
  }
  for (const r of rules) found.push(...r.problems(stepRuleContext(entry, s, derived)));
  for (const k of ["reads", "writes", ...(Object.hasOwn(s, "childWrites") ? ["childWrites"] : [])]) {
    if (!(Array.isArray(s[k]) && s[k].every((x) => typeof x === "string") && new Set(s[k]).size === s[k].length)) found.push(`permission.json's step ${entry}: its ${k} is no list of distinct strings`);
  }
  // A directory only the step's children write is bound by its root half alone: a host step has
  // none, and no write of the step's node lies over it or beneath it (V1 (i)).
  if (Object.hasOwn(s, "childWrites") && s.host === true) found.push(`permission.json's step ${entry} runs on the host, so no root half binds its childWrites`);
  for (const c of Array.isArray(s.childWrites) && Array.isArray(s.writes) ? s.childWrites : []) {
    if (s.writes.some((w) => overGrant(w, c))) found.push(`permission.json's step ${entry} writes over ${c}, which only its children may write`);
  }
  if (found.length > 0) return found;
  for (const g of s.reads) if (!readPlace(g)) found.push(`permission.json's step ${entry} grants ${g}, which is none of the places a step may be granted`);
  if (s.reads.includes("*") && !READS_EVERYWHERE.has(entry)) found.push(`permission.json's step ${entry} may read everywhere, and READS_EVERYWHERE does not name it`);
  if (s.reads.includes("*") && s.reads.length > 1) found.push(`permission.json's step ${entry} names other reads beside everywhere`);
  for (const f of [...RUNTIME_READS, ...derived.files.filter((x) => tracked().has(x))]) {
    if (!s.reads.some((g) => covers(g, f))) found.push(`permission.json's step ${entry} reads no ${f}, which it loads`);
  }
  // Each write is of writePlace's places, with no file it loads beneath it, since the hooks read a
  // file by the path they judged; only WRITES_EVERYWHERE's step, which runs before any other node
  // step of its job and loads only by static imports, writes everywhere.
  for (const w of s.writes) {
    if (!writePlace(w)) found.push(`permission.json's step ${entry} writes ${w}, which is none of the places a step may write`);
    if (w === "*" && !WRITES_EVERYWHERE.has(entry)) found.push(`permission.json's step ${entry} writes everywhere`);
    const p = parseGrant(w);
    const dir = p?.anchor === "GITHUB_WORKSPACE" && p.names.length > 0 ? p.names.join("/") : null;
    for (const f of dir === null ? [] : s.files) if (f.startsWith(`${dir}/`)) found.push(`permission.json's step ${entry} writes ${w}, beneath which it loads ${f}`);
  }
  return found;
}

/// What is wrong with the environment and the writes of the line `line` in the job `job`: each name
/// its scripts read is pinned by the job's file, passed by PASSED_FILE, its entry's own `env` (and
/// then neither of the others), a secret's, which the
/// scripts read only to refuse to run beside one, or MENTE_RUNTIME, which every line sets itself
/// (nodeWords) and build.ts reads to know the run is under the runtime; and its `--out` derives
/// exactly the writes its entry declares (writesOf), which stepOptions grants and
/// permissionStepProblems judges, and its `--canary` the writes of its children (childWritesOf).
export function lineEnvProblems(permission, job, [entry, args], passed = PASSED, pinnedText = read(jobEnvFile(job))) {
  const found = [];
  let pinned;
  try {
    pinned = parseJobEnv(pinnedText);
  } catch (e) {
    return [`${jobEnvFile(job)}: ${e.message}`];
  }
  for (const n of closureOf(permission.steps[entry].script).env) {
    if (n === "MENTE_RUNTIME") continue;
    const own = Object.hasOwn(permission.steps[entry].env ?? {}, n);
    if (own && (pinned.some(([p]) => p === n) || passed.has(n))) found.push(`${job}'s step ${entry} passes ${n} both as its own and as the job's`);
    if (!own && !pinned.some(([p]) => p === n) && !passed.has(n) && !SECRET_NAME.test(n)) found.push(`${job}'s step ${entry} reads ${n}, which neither ${PASSED_FILE}, ${jobEnvFile(job)} nor its entry's env holds`);
  }
  const derived = writesOf(entry, args);
  if (JSON.stringify(derived) !== JSON.stringify(permission.steps[entry].writes)) found.push(`${job}'s line of ${entry} writes ${JSON.stringify(derived)} by its --out, not the ${JSON.stringify(permission.steps[entry].writes)} its entry declares`);
  const children = childWritesOf(entry, args);
  if (JSON.stringify(children) !== JSON.stringify(permission.steps[entry].childWrites ?? [])) found.push(`${job}'s line of ${entry} names ${JSON.stringify(children)} for its children by its --canary, not the ${JSON.stringify(permission.steps[entry].childWrites ?? [])} its entry declares`);
  return found;
}

/// Whether the grant `grant` (`<dir>/*` or `*`) lies over the place `place` (a path or `<dir>/*`),
/// or beneath it: everywhere does, and so does a directory that holds the place or that the place holds.
export function overGrant(grant, place) {
  if (grant === "*" || place === "*") return true;
  const g = grant.replace(/\/\*$/, "");
  const p = place.replace(/\/\*$/, "");
  return g === p || p.startsWith(`${g}/`) || g.startsWith(`${p}/`);
}

/// What is wrong with the writes of the secret jobs' lines against the places the named forms of
/// build.ts start or read outside the sandbox (V1 (i) and row 13 of the design of step 3b): no
/// write of a secret step's node lies over FORM_PATHS, so that no module of a step replaces what a
/// form starts or finds on its PATH, nor over a directory only the step's children write.
export function formPathProblems(permission, lines = SECRET_NODE_LINES) {
  const found = [];
  for (const [key, list] of lines) {
    for (const [entry] of list) {
      for (const w of permission.steps[entry].writes) {
        for (const p of FORM_PATHS) if (overGrant(w, p)) found.push(`${key}'s line of ${entry} writes ${w}, over ${p}, which a named form starts or reads outside the sandbox`);
      }
    }
  }
  return found;
}

/// A logical line that starts node: the word, bare or as the last part of a path, as a command.
const STARTS_NODE = /(^|[\s;&|(/])node(["\s]|$)/;
/// The lines of the steps the policy pins whole, each step's run as its constant holds it.
const pinnedLines = () =>
  [LOCK_STEP.run, STEP_CHECK_STEP.run, BROKER_STEP.run, HELD_OUT_STEP.run, ALONE_STEP.run, REMOVE_HELD_OUT_STEP.run, HELD_OUT_LEFT_STEP.run, ...[...RECORD_SOURCES.keys()].flatMap((k) => [copyRecordsRun(k), regularFilesRun(k)])].flatMap((r) => logicalLines(r).map((x) => x.trim()));


/// What is wrong with the node lines of the job `key`: each of its lines that starts node (`all`, a
/// job of SECRET_NODE_LINES) or names the script of an entry of permission.json's steps (one of
/// HARNESS_NODE_LINES) is a line `want` derives, whole, each in the environment of the job it names,
/// or that line with KEEP_STATUS, and each of those stands once. In a secret job a line whose entry
/// STATUS_REPORTS names keeps its status, and its step reports it by that line and ends with it.
export function nodeLineProblems(permission, key, job, want, all, envOf = stepEnv) {
  const held = steps(job)
    .filter((s) => typeof s.run === "string")
    .flatMap((s) => logicalLines(s.run).map((l) => [l.trim(), s.run]));
  const scripts = Object.values(permission.steps).map((s) => s.script);
  // In the harness, the steps of the jobs after a secret job, which run their script with no
  // runtime and no secret, stand by their exact text (consumerRunProblems).
  const consumers = all ? new Set() : new Set(consumerSteps().map((c) => c.run));
  const starting = held.filter(([l]) => (all ? STARTS_NODE.test(l) : scripts.some((f) => l.includes(f)) && !consumers.has(l)));
  const expected = want.map(([envJob, line]) => [nodeLine(permission, envOf(envJob, line[0]), line), line[0], line[1]]);
  const base = (l) => (l.endsWith(KEEP_STATUS) ? l.slice(0, -KEEP_STATUS.length) : l.endsWith(SHARD_LOOP.suffix) ? l.slice(0, -SHARD_LOOP.suffix.length) : l);
  const found = [];
  for (const [l] of starting) if (!expected.some(([e]) => e === base(l))) found.push(`${key} starts node by a line no entry of permission.json's steps derives: ${l}`);
  // In a secret job every line a run step holds is one the policy derives (a node line, the prelude
  // and epilogue around it, the sandbox check's plants and their removal, its status's report), a
  // line of a step the policy pins whole, or one of SECRET_LINES, exactly, whatever it runs: so what
  // runs on the host, outside the root half, is code the policy pins (the broker under its start,
  // the lock, the step check, the toolchains' install, the records' copy), and nothing stands at the
  // broker's place but the broker and the sandbox check's pinned stand-in, by what a line is and not
  // by how it is spelled (W1 of Step 3b, plant 13x; the first review of PR 258, its finding M3). A
  // blank line and a comment, which bash does not run, aside.
  if (all) {
    const allowed = new Set([
      ...expected.flatMap(([e, entry, args]) => [
        e,
        ...(CANARY_ENTRIES.has(entry) ? [...canaryPlant(args), ...canaryClean(args)] : []),
        ...(isHost(permission, entry) ? [] : [...entryPrelude(writeDirs(permission, entry)), ENTRY_EPILOGUE]),
        ...(isSharded(args) ? [...SHARD_LOOP.before, ...SHARD_LOOP.after] : []),
        ...(STATUS_REPORTS.has(entry) ? [STATUS_REPORTS.get(entry)] : []),
      ]),
      ...pinnedLines(),
      ...SECRET_LINES,
    ]);
    for (const [l] of held) {
      if (l !== "" && !l.startsWith("#") && !allowed.has(l) && !allowed.has(base(l))) found.push(`${key} holds a line that is neither one the policy derives nor one of SECRET_LINES: ${l}`);
    }
  }
  for (const [e, entry, args] of expected) {
    const at = starting.filter(([l]) => base(l) === e);
    if (at.length !== 1) {
      found.push(`${key} runs ${at.length} times, not once, the line ${e}`);
      continue;
    }
    const [[l, run]] = at;
    const host = isHost(permission, entry);
    if (host && all) found.push(`${key} runs ${entry} on the host, outside the root half, beside a secret`);
    // Through the root half: right before the line, the prelude, which reads the host's namespaces,
    // stops the runner's workflow commands and makes the directories the root half binds; right
    // after it, the epilogue, which starts them again. Around the sandbox check's line, before and
    // after those, its plants and their removal. Each such line keeps its status, so that what
    // follows it runs whatever its status.
    // A shard of the bench step's loop (SHARD_LOOP) stands in that loop, right after the prelude,
    // and in the background: the wait after it keeps the status.
    const canary = CANARY_ENTRIES.has(entry);
    const sharded = isSharded(args);
    const before = [...(canary ? canaryPlant(args) : []), ...(host ? [] : entryPrelude(writeDirs(permission, entry))), ...(sharded ? SHARD_LOOP.before : [])];
    const after = [...(sharded ? SHARD_LOOP.after : []), ...(host ? [] : [ENTRY_EPILOGUE]), ...(canary ? canaryClean(args) : [])];
    const lines = logicalLines(run).map((x) => x.trim());
    const i = lines.indexOf(l);
    if (sharded ? !l.endsWith(SHARD_LOOP.suffix) : (before.length > 0 || after.length > 0) && !l.endsWith(KEEP_STATUS)) found.push(`${key}'s line of ${entry} does not keep its status, so the lines after it would not run`);
    if (i < before.length || JSON.stringify(lines.slice(i - before.length, i)) !== JSON.stringify(before)) found.push(`${key}'s line of ${entry} is not right after ${JSON.stringify(before)}`);
    if (JSON.stringify(lines.slice(i + 1, i + 1 + after.length)) !== JSON.stringify(after)) found.push(`${key}'s line of ${entry} is not right before ${JSON.stringify(after)}`);
    const report = STATUS_REPORTS.get(entry);
    if (all && report !== undefined && !((sharded || l.endsWith(KEEP_STATUS)) && logicalLines(run).some((x) => x.trim() === report) && logicalLines(run).some((x) => x.trim() === 'exit "$status"'))) {
      found.push(`${key}'s line of ${entry} does not keep its status, report it by STATUS_REPORTS' line and end with it`);
    }
  }
  return found;
}

/// The command that enters the root half of a step.
const ROOT_HALF = "/usr/local/sbin/mente-step ";

/// What is wrong with the root-half lines of one step's script: every place a line names mente-step
/// is sudo's command, which names the step's shell as its caller first, `--caller "$$"`, so that a
/// runner's timeout or cancel, which signals the step's shell alone, still ends the root half and
/// gives its grants back, in every workflow, the harness's plants included (the Fable final pass of
/// PR 260, F2; B of V3's guard). The root half itself refuses a line with no caller, or one that is
/// not its ancestor; this holds the name to the shell's own, `$$`, and not any ancestor's.
export function rootHalfProblems(where, run) {
  const lines = logicalLines(String(run)).map((x) => x.trim());
  const found = [];
  const named = `/usr/bin/sudo -n ${ROOT_HALF}${STEP_CALLER} `;
  for (const l of lines) {
    const all = l.split(ROOT_HALF.trim()).length - 1;
    const right = l.split(named).length - 1;
    if (all !== right) found.push(`${where} enters the root half otherwise than through sudo with ${STEP_CALLER} first: ${l}`);
  }
  return found;
}

/// What the harness's run of the secret jobs' node lines lacks: of each line that calls the API, the
/// harness runs a plan and the line itself, against the stub broker, so that a line that would die
/// past its plan, as the probe's did at adoptRoot (the first verification of PR 260), dies on every
/// change and not in a paid run (the second verification of PR 260, N2).
export function harnessRunProblems(harness) {
  const found = [];
  for (const [job, lines] of SECRET_NODE_LINES) {
    for (const line of lines.filter(([e]) => e !== "sandbox-check" && e !== "check")) {
      // The merge of the bench step's shards calls no API, and so has no plan: its real run, on the
      // stub run's shards, stands.
      const wants = line[0] === "bench-merge" ? [["real run", line]] : [["plan", planOf(unsharded(line))], ["real run", line]];
      for (const [what, want] of wants) {
        if (!harness.some(([j, l]) => j === job && JSON.stringify(l) === JSON.stringify(want))) found.push(`the harness runs no ${what} of ${job}'s ${line[0]}`);
      }
    }
  }
  return found;
}

/// What the harness's run of the jobs after a secret job lacks, read default-deny (L2 and L3 of the
/// review of PR 262). Every job that needs a secret job, at any remove within its workflow, and is
/// not one itself, reads what a secret job uploaded and so runs, unpaid, first in a paid dispatch.
/// Each of its steps is one of three kinds, and any other is refused:
/// - an action of CONSUMER_USES: a checkout that keeps no credential, the pinned node, an upload,
///   and a download of an artifact a secret job of the same workflow uploads, which the harness
///   mirrors by copying the stub run's records from that upload's path to this download's path,
///   before it runs any step that reads them;
/// - a setup step of consumerSetup(), compared whole: the leak check, the pinned toolchain and the
///   build of mn;
/// - any other step, which the harness runs as that whole step, every key but its `if` compared
///   (name, run, env, shell, working-directory), under the same job defaults.
/// probe.yml#check's mn check ran mn by a relative path from a child directory of the record, and
/// died on its first program in the first dispatch after PR 260
/// (docs/escapes/probe-check-ran-mn-by-a-relative-path.md).
export function consumerRunProblems(harnessJob, jobs = allJobs()) {
  const harness = steps(harnessJob);
  const runAt = (run) => harness.findIndex((x) => String(x.run ?? "").trim() === run);
  const found = [];
  let read = 0;
  for (const { file, id, job } of consumerJobs(jobs)) {
    const uploads = new Map(
      jobs
        .filter((j) => j.file === file && SECRET_JOBS.has(`${file}#${j.id}`))
        .flatMap((j) => steps(j.job))
        .filter((s) => actionOf(s) === "actions/upload-artifact")
        .map((s) => [String(s.with?.name), String(s.with?.path)]),
    );
    if (canonical(job.defaults) !== canonical(harnessJob.defaults)) found.push(`${file}#${id} runs under other defaults than the harness`);
    let copied = -1;
    for (const s of steps(job)) {
      const where = `${file}#${id}'s step "${s.name ?? s.uses}"`;
      if (typeof s.uses === "string") {
        const action = actionOf(s);
        if (!CONSUMER_USES.has(action)) found.push(`${where} uses ${s.uses}, which no rule of the jobs after a secret job allows`);
        if (action === "actions/checkout" && s.with?.["persist-credentials"] !== false) found.push(`${where} keeps the checkout's credentials`);
        if (action === "actions/download-artifact") {
          const from = uploads.get(String(s.with?.name));
          if (from === undefined) {
            found.push(`${where} downloads ${s.with?.name}, which no secret job of ${file} uploads`);
            continue;
          }
          const copy = `cp -R "${onRunner(from)}" "${onRunner(s.with?.path)}"`;
          const at = runAt(copy);
          if (at < 0) found.push(`the harness does not copy the stub run's records where ${where} downloads them: ${copy}`);
          copied = Math.max(copied, at);
        }
        continue;
      }
      if (consumerSetup().some((x) => canonical(x) === canonical(s))) continue;
      read += 1;
      const at = harness.findIndex((x) => sameStep(x, s));
      if (at < 0) found.push(`the harness does not run ${where} as that whole step: ${canonical(withoutIf(s))}`);
      else if (at < copied) found.push(`the harness runs ${where} before it copies the records the step reads`);
    }
  }
  if (read === 0) found.push("no job after a secret job runs a step of its own, so the rule reads nothing");
  return found;
}
/// The actions a job after a secret job may use, by name.
const CONSUMER_USES = new Set(["actions/checkout", "actions/setup-node", "actions/download-artifact", "actions/upload-artifact"]);
/// The setup steps a job after a secret job may run, each compared whole.
const consumerSetup = () => [LEAK_STEP, { name: "Install the toolchain rust-toolchain.toml pins", run: "rustup toolchain install" }, { name: "Build mn", run: "cargo build --locked --release --bin mn" }];
const actionOf = (s) => String(s.uses ?? "").split("@")[0];
const onRunner = (p) => String(p).replace(/\$\{\{\s*runner\.temp\s*\}\}/g, "$RUNNER_TEMP");
const withoutIf = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== "if"));
const canonical = (v) => JSON.stringify(v, (_, x) => (x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x)) ?? "undefined";
const sameStep = (a, b) => canonical(withoutIf(a)) === canonical(withoutIf(b));
/// The jobs that need a secret job, at any remove within their workflow, and are not one.
export function consumerJobs(jobs = allJobs()) {
  const after = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const { file, id, job } of jobs) {
      const key = `${file}#${id}`;
      if (after.has(key) || SECRET_JOBS.has(key)) continue;
      if (needsOf(job).some((n) => SECRET_JOBS.has(`${file}#${n}`) || after.has(`${file}#${n}`))) {
        after.add(key);
        grew = true;
      }
    }
  }
  return jobs.filter(({ file, id }) => after.has(`${file}#${id}`));
}
/// The node steps of the jobs after a secret job, each a one-line run.
export function consumerSteps(jobs = allJobs()) {
  return consumerJobs(jobs).flatMap(({ file, id, job }) => steps(job).filter((x) => typeof x.run === "string" && /^node\s/.test(x.run.trim())).map((x) => ({ where: `${file}#${id}`, name: x.name, run: x.run.trim() })));
}

/// The root halves' rules of the steps' ledgers of run uids (V3 of the gate classes' design, the
/// Fable final pass of PR 260), each read from the two root halves' text, with its plant: the text
/// with that rule alone broken. The live plants are step-check.sh's 13w, 13x and 13y and lock-sudo.sh's
/// two controls, on the runner; these hold the text those plants ran, so that a change that drops a
/// rule fails on every change, not first on a runner, and the meta-test below requires a plant for
/// each rule (condition 5 of V3).
const LEDGER_KILL = '          if [ -n "${mine[$u]:-}" ]; then';
const LEDGER_RANGE_FIND = '-uid +"$((FIRST_RUN_UID - 1))"';
const LEDGER_FIND = 'find -P "$g" -xdev -mindepth 1 \\( "${batch[@]:1}" \\) -execdir chown -h -- "$uid:$gid" {} + || given=false';
/// The give-back's uids, the step's own alone, as ranges, in batches of at most 200 (L6 of the first
/// review of PR 261).
const LEDGER_UIDS = '  mapfile -t uids <<< "$(printf \'%s\\n\' "${!mine[@]}" | sort -n)"';
const LEDGER_BATCH = '        batch=("${ranges[@]:i:1000}")';
/// The ledgers taken out of the key space once the namespace has ended (L3 of the first review of
/// PR 261): the step's own, found by its root half's tag, and those its entries name.
const LEDGER_RETIRE_TREE = '  made=("$LEDGERS"/[0-9]*".$tag")';
const LEDGER_RETIRE = '    if mv -T -- "$LEDGERS/$name" "$LEDGERS/ended.$name" && retire_tree "ended.$name" 0; then walk_root="ended.$name"; fi';
const LEDGER_RETIRE_CHILD = '    if [ -d "$LEDGERS/$k" ] && ! [ -L "$LEDGERS/$k" ]; then mv -T -- "$LEDGERS/$k" "$LEDGERS/ended.$k" || return 1; fi';
const LEDGER_CHILD = '      step.*) ledger_walk "ended.${name#step.}" "$((depth + 1))" || return 1 ;;';
const LEDGER_OTHER = "      *) return 1 ;;";
const LEDGER_READ = '  if [ -n "$key" ] && ! listing="$(ledger_walk "$key" 0)"; then';
const LEDGER_MADE = '    if ! mkdir -m 0700 -- "$STEP_LEDGERS/$key.$STEP_TAG"; then';
const LEDGER_RECORD = '  : > "${step_ledgers[0]}/uid.$run_uid" || refuse "the run\'s uid could not be written into its step\'s ledger"';
/// Every name of a ledger holds its maker's tag beside its key (V2 of the verification of PR 261):
/// the entry in the parent's ledger, written in the same hold of the lock as the mkdir, before it;
/// the entries retire_tree reads; and the one ledger of its namespace the sandbox writes into.
const LEDGER_ENTRY = '      : > "${parents[0]}/step.$key.$STEP_TAG"';
const LEDGER_ENTRY_READ = '    [[ "$k" =~ ^[0-9]+\\.[A-Za-z0-9]+$ ]] || return 1';
const LEDGER_RECORD_ONE = '[ "${#step_ledgers[@]}" -le 1 ] || refuse "two ledgers name the namespace it is called in, so its uid could be written into neither"';
const CALLER_FIRST = '[ "${1:-}" = --caller ] && [ "$#" -ge 2 ] || refuse "it takes --caller \\"\\$\\$\\" first, the shell its line runs in, with which it ends"';
const CALLER_WALK_FROM = 'p="$PPID"';
const CALLER_WALK_FOUND = '  if [ "$p" = "$caller" ]; then';
const CALLER_REFUSED = '[[ "$caller_start" =~ ^[0-9]+$ ]] || refuse "the caller $caller is not a process this root half was started from"';
const WATCHER_OPEN = "my $c = syscall(434, $caller + 0, 0);";
const WATCHER_SAME = "defined $now && $now eq $start && !ready($c) or die";
const WATCHER_USER = 'ruid($caller) eq $uid or die';
const WATCHER_TARGET = "my $t = syscall(434, $target + 0, 0);";
const WATCHER_SIGNAL = "sub signal { syscall(424, $_[0], $_[1], 0, 0) }";
const WATCHER_STOP = "signal($t, 15);";
const WATCHER_START = 'exec {watch_fd}< <(exec perl -e "$WATCHER" -- "$caller" "$caller_start" "$uid" "$$")';
/// W1 of the third verification of PR 261, and the design page of its final pass (A1 to A4, D1
/// to D5): the watcher's SIGCONT with its SIGTERM, its bound and its kill of init past it, its
/// write of oom_score_adj before it forks; init's reading of the watcher's pipe, its exec of the
/// reaper before the drop, unshare's own parent-death signal, and the root half's wait for init.
/// lock-sudo.sh's plants take out or put in these very texts.
const WATCHER_CONT = "signal($t, 18); signal($t, 15);";
const WATCHER_BOUND = "bound() unless ended($t, 30)";
const WATCHER_KILL = "sub bound { signal($_, 9) for inits(); close(STDOUT) }";
const WATCHER_INIT = "push @i, $k if defined $pp && $pp == $u";
const REAPER_GONE = "my $n = select(my $out = $in, undef, undef, $_[0]); return $n > 0 }";
const REAPER_FIRST = "exit 137 if gone(0);";
const REAPER_EACH = "exit 137 if gone(1)";
const PIPE_CHECK = 'if read -t 0 -u "$watch_fd"; then';
const INIT_ROOT = '    mente_exec_keyless /usr/bin/perl -e "$STEP_REAPER" -- "$STEP_WATCH_FD" /usr/bin/env -i "PATH=$PATH" "${drop[@]}" -- /usr/bin/env -C "$STEP_CWD" -- "$@"';
const LAUNCH_PRCTL = 'syscall($arch eq "x86_64" ? 157 : 167, 1, 9, 0, 0, 0) == 0 or die "mente-step: no parent-death signal: $!\\n"; ';
const LAUNCH_PARENT = 'getppid() == $parent or die';
const LAUNCH_START = '/usr/bin/perl -e "$LAUNCHER" -- "$$" unshare --mount --pid --ipc --net --fork --mount-proc --kill-child -- \\';
const CONT_UNSHARE = '    kill -CONT -- "$ns" 2> /dev/null || true';
const EMPTY_GATE = "if ! $empty; then";
const EMPTY_RETIRE = 'if $empty && exec 9<> "$RUN_UIDS" && flock 9; then';
const EMPTY_INIT = '  [ "${f[19]}" != "$init_start" ] || [ "${f[0]}" = Z ] || [ "${f[0]}" = X ]';
/// The verification of 6612bd6e, its three lows: an init never seen, a reader of init's stat that
/// fails, and a scan that has not found init while unshare runs each deny the give-back.
/// lock-sudo.sh's plants take out these very texts.
const SCAN_SEES = '      init_pid="$c"';
const SCAN_LOST = 'if [ -z "$init_pid" ] && running; then';
const NEVER_SEEN = '  [ -n "$init_pid" ] || return 1';
const READER = '  s="$(/usr/bin/perl -e "$READ_STAT" "/proc/$init_pid/stat")"';
const READ_GONE = '  [ "$rc" != 3 ] || return 0';
const READ_FAILS = '  [ "$rc" = 0 ] || return 1';
const READ_ENOENT = "READ_STAT='open(my $f, \"<\", $ARGV[0]) or exit($!{ENOENT} ? 3 : 1);";
const WATCHER_OOM = 'my $o; if (open($o, ">", "/proc/self/oom_score_adj")) { print {$o} "-1000\\n"; close($o) or die "mente-step: the watcher could not be kept from the OOM killer: $!\\n" } elsif (!$!{EROFS}) { die "mente-step: the watcher could not be kept from the OOM killer: $!\\n" }';
const lineOf = (name) => (step) => step.split("\n").find((l) => l.startsWith(`${name}='`)) ?? "";
const watcherOf = lineOf("WATCHER");
const reaperOf = lineOf("REAPER");
const launcherOf = lineOf("LAUNCHER");
const functionBody = (text, name) => {
  const lines = text.split("\n");
  const start = lines.indexOf(`${name}() {`);
  const end = lines.findIndex((l, i) => i > start && l.startsWith("}"));
  return start < 0 || end < 0 ? "" : lines.slice(start + 1, end).join("\n");
};
const once = (text, line) => text.split("\n").filter((l) => l === line).length === 1;
export const ROOT_HALF_RULES = [
  {
    key: "the take-back kills only the step's own run uids",
    problems: ({ step }) => [
      ...(once(step, LEDGER_KILL) ? [] : ["step-root.sh's run_uid_pids does not test a process's uids against the step's own, once"]),
      ...(step.includes(LEDGER_RANGE_FIND) || /FIRST_RUN_UID|LAST_RUN_UID/.test(functionBody(step, "run_uid_pids")) ? ["step-root.sh reads the whole range of run uids where it kills or gives back"] : []),
      ...(step.includes(LEDGER_FIND) && once(step, LEDGER_UIDS) && once(step, LEDGER_BATCH) ? [] : ["step-root.sh's take-back gives back entries of other uids than the step's own, or tests them otherwise than by their ranges in batches"]),
    ],
    plant: (t) => ({ ...t, step: t.step.replace(LEDGER_KILL, '          if [ "$u" -ge "$FIRST_RUN_UID" ] && [ "$u" -le "$LAST_RUN_UID" ]; then') }),
  },
  {
    key: "the take-back walks the ledgers of the root halves inside the step, and fails on what it does not read",
    problems: ({ step }) => [
      ...(once(step, LEDGER_CHILD) ? [] : ["step-root.sh's ledger_walk does not walk the ledgers a ledger names"]),
      ...(once(step, LEDGER_OTHER) ? [] : ["step-root.sh's ledger_walk does not fail on an entry it does not read"]),
      ...(once(step, LEDGER_READ) ? [] : ["step-root.sh's take-back does not read its uids by walking its own ledger, or goes on when the walk fails"]),
    ],
    plant: (t) => ({ ...t, step: t.step.replace(LEDGER_CHILD, "      step.*) ;;") }),
  },
  {
    key: "a step's ledger is made exclusively, so that none left is inherited",
    problems: ({ step }) => (once(step, LEDGER_MADE) ? [] : ["step-root.sh does not make the step's ledger by a mkdir that fails on any entry of its name"]),
    plant: (t) => ({ ...t, step: t.step.replace(LEDGER_MADE, '    if ! mkdir -p -m 0700 -- "$STEP_LEDGERS/$key.$STEP_TAG"; then') }),
  },
  {
    key: "every name of a ledger holds its maker's tag, so that no rename or entry reaches another root half's ledger",
    problems: ({ step, sandbox }) => {
      const lines = step.split("\n");
      const entry = lines.indexOf(LEDGER_ENTRY);
      const made = lines.findIndex((l) => l.startsWith("    if ! mkdir ") && l.includes('"$STEP_LEDGERS/$key.$STEP_TAG"; then'));
      const between = entry >= 0 && made > entry ? lines.slice(entry, made) : [];
      return [
        ...(once(step, LEDGER_ENTRY) && between.length > 0 && !between.some((l) => /exec 9>&-|flock/.test(l)) ? [] : ["step-root.sh does not name the step's ledger in its parent's by its key and tag, in the hold of the lock that makes it, before the mkdir"]),
        ...(once(step, LEDGER_ENTRY_READ) ? [] : ["step-root.sh's retire_tree reads an entry that is not a key and a tag"]),
        ...(once(sandbox, LEDGER_RECORD_ONE) ? [] : ["sandbox-root.sh writes a run's uid where two ledgers name its namespace"]),
      ];
    },
    plant: (t) => ({ ...t, step: t.step.replace(LEDGER_ENTRY, '      : > "${parents[0]}/step.$key"') }),
  },
  {
    key: "a step's ledgers leave the key space once its namespace has ended, so that the next namespace of its inode makes its own",
    problems: ({ step }) => (once(step, LEDGER_RETIRE) && once(step, LEDGER_RETIRE_TREE) && once(step, LEDGER_RETIRE_CHILD) ? [] : ["step-root.sh does not rename the step's ledgers, and their entries, out of the key space once its namespace has ended"]),
    plant: (t) => ({ ...t, step: t.step.replace(LEDGER_RETIRE_CHILD, "    true") }),
  },
  {
    key: "a run's uid is written into its step's ledger under the counter's lock, before any process runs as it",
    problems: ({ sandbox }) => {
      const lines = sandbox.split("\n");
      const lock = lines.indexOf("flock 9");
      const record = lines.indexOf(LEDGER_RECORD);
      const unlock = lines.indexOf("exec 9>&-");
      const start = lines.findIndex((l) => /^unshare\b/.test(l));
      return lock >= 0 && lock < record && record < unlock && (start < 0 || unlock < start) && lines.filter((l) => l === "exec 9>&-").length === 1 ? [] : ["sandbox-root.sh does not write the run's uid into its step's ledger between its lock of the counter and its release"];
    },
    plant: (t) => {
      const lines = t.sandbox.split("\n").filter((l) => l !== "exec 9>&-");
      lines.splice(lines.findIndex((l) => l.startsWith('step_key="$(stat')), 0, "exec 9>&-");
      return { ...t, sandbox: lines.join("\n") };
    },
  },
  // B of V3's guard: the root half ends with the shell its line names. step-check.sh's 13z and
  // lock-sudo.sh's two controls run these live.
  {
    key: "a root half takes its caller first, before anything else of it",
    problems: ({ step }) => {
      const lines = step.split("\n");
      const at = lines.indexOf(CALLER_FIRST);
      const options = lines.indexOf("keep=false");
      const mounts = lines.indexOf('source "$MOUNTS"');
      return at >= 0 && once(step, CALLER_FIRST) && at < options && at < mounts ? [] : ["step-root.sh does not refuse a line with no --caller first, before its options and its mount code"];
    },
    plant: (t) => ({ ...t, step: t.step.replace(`${CALLER_FIRST}\n`, "") }),
  },
  {
    key: "the caller is one of the root half's ancestors, walked from its own parent",
    problems: ({ step }) => [
      ...(once(step, CALLER_WALK_FROM) ? [] : ["step-root.sh does not walk the caller's ancestry from its own parent"]),
      ...(once(step, CALLER_WALK_FOUND) ? [] : ["step-root.sh does not find the caller among its ancestors"]),
      ...(once(step, CALLER_REFUSED) ? [] : ["step-root.sh does not refuse a caller it did not find among its ancestors"]),
    ],
    plant: (t) => ({ ...t, step: t.step.replace(CALLER_WALK_FROM, 'p="$caller"') }),
  },
  {
    key: "the caller is known by its pid and its start time, read again once its pidfd is open, and one gone, or not the runner's, is refused",
    problems: ({ step }) => (watcherOf(step).includes(WATCHER_SAME) && watcherOf(step).includes(WATCHER_USER) && watcherOf(step).includes(WATCHER_OPEN) ? [] : ["step-root.sh's watcher does not hold its caller by a pidfd, its start time and its user"]),
    plant: (t) => ({ ...t, step: t.step.replace(WATCHER_SAME, "!ready($c) or die") }),
  },
  {
    key: "the watcher stops its root half through a pidfd once the caller's is readable",
    problems: ({ step }) => (watcherOf(step).includes(WATCHER_SIGNAL) && watcherOf(step).includes(WATCHER_STOP) && watcherOf(step).includes(WATCHER_TARGET) && once(step, WATCHER_START) ? [] : ["step-root.sh's watcher does not send SIGTERM to its root half through a pidfd once its caller is gone, or is not started"]),
    plant: (t) => ({ ...t, step: t.step.replace(WATCHER_SIGNAL, "sub signal { 0 }") }),
  },
  // W1 of the third verification of PR 261: nothing but its own end stops the link from the
  // caller's end to the root half's. step-check.sh's 13z and lock-sudo.sh's controls run these live.
  {
    key: "the watcher sends SIGCONT with its SIGTERM, so that a stopped root half takes it",
    problems: ({ step }) => (watcherOf(step).includes(WATCHER_CONT) ? [] : ["step-root.sh's watcher does not send SIGCONT with its SIGTERM"]),
    plant: (t) => ({ ...t, step: t.step.replace(WATCHER_CONT, WATCHER_STOP) }),
  },
  {
    key: "past its bound the watcher kills the namespace's init, looked for then, by a pidfd checked against its parent, closes its pipe, and kills nothing else",
    problems: ({ step }) => {
      const w = watcherOf(step);
      return w.includes(WATCHER_BOUND) && w.includes(WATCHER_KILL) && w.includes(WATCHER_INIT) && !/signal\(\$t, (9|19)\)/.test(w) ? [] : ["step-root.sh's watcher does not kill init alone, found at its bound, and close its pipe, once 30 seconds have passed"];
    },
    plant: (t) => ({ ...t, step: t.step.replace(WATCHER_KILL, "sub bound { }") }),
  },
  {
    key: "the watcher is kept from the OOM killer before it forks, or refuses",
    problems: ({ step }) => {
      const w = watcherOf(step);
      return w.includes(WATCHER_OOM) && w.indexOf(WATCHER_OOM) < w.indexOf("fork") ? [] : ["step-root.sh's watcher does not write oom_score_adj -1000 before it forks, failing closed"];
    },
    plant: (t) => ({ ...t, step: t.step.replace(WATCHER_OOM, "") }),
  },
  {
    key: "init reads the watcher's pipe before it forks the command and as it reaps, ending once it ends, and the root half then fails",
    problems: ({ step }) => {
      const r = reaperOf(step);
      return r.includes(REAPER_GONE) && r.includes(REAPER_FIRST) && r.indexOf(REAPER_FIRST) < r.indexOf("fork") && r.includes(REAPER_EACH) && once(step, PIPE_CHECK) ? [] : ["step-root.sh's init does not end once the watcher's pipe has ended, before its command and while it runs, or its root half does not fail then"];
    },
    plant: (t) => ({ ...t, step: t.step.replace(REAPER_GONE, "select(undef, undef, undef, $_[0]); return 0 }") }),
  },
  {
    key: "the namespace's init stays root's, the reaper run before the drop, so that its parent-death signal holds",
    problems: ({ step }) => (once(step, INIT_ROOT) && !step.includes('-- /usr/bin/env -C "$STEP_CWD" -- /usr/bin/perl') ? [] : ["step-root.sh's init does not run the reaper as root, before the drop to the caller"]),
    plant: (t) => ({ ...t, step: t.step.replace(INIT_ROOT, '    mente_exec_keyless /usr/bin/env -i "PATH=$PATH" "${drop[@]}" -- /usr/bin/env -C "$STEP_CWD" -- /usr/bin/perl -e "$STEP_REAPER" -- "$STEP_WATCH_FD" "$@"') }),
  },
  {
    key: "unshare is given a parent-death signal of its own, its root half then checked to be its parent",
    problems: ({ step }) => {
      const l = launcherOf(step);
      return l.includes(LAUNCH_PRCTL) && l.includes(LAUNCH_PARENT) && l.indexOf(LAUNCH_PRCTL) < l.indexOf(LAUNCH_PARENT) && once(step, LAUNCH_START) ? [] : ["step-root.sh does not start unshare with a parent-death signal of its own, its parent checked after"];
    },
    plant: (t) => ({ ...t, step: t.step.replace(LAUNCH_PRCTL, "") }),
  },
  {
    key: "a stop continues unshare before it kills init, so that a stopped unshare reaps it",
    problems: ({ step }) => (once(step, CONT_UNSHARE) && functionBody(step, "stop").includes(CONT_UNSHARE) ? [] : ["step-root.sh's stop does not continue unshare"]),
    plant: (t) => ({ ...t, step: t.step.replace(CONT_UNSHARE, "    true") }),
  },
  {
    key: "nothing is given back before the namespace's init, named by its pid and its start time, has ended",
    problems: ({ step }) => {
      const body = functionBody(step, "ns_empty");
      return once(step, EMPTY_GATE) && once(step, EMPTY_RETIRE) && body.includes(EMPTY_INIT) && !/ns\/pid|inode/.test(body) ? [] : ["step-root.sh gives back, or retires its ledgers, before init, named by its pid and start time, has ended"];
    },
    plant: (t) => ({ ...t, step: t.step.replace(EMPTY_GATE, "if false; then") }),
  },
  {
    key: "an init never seen, a reader of its stat that fails, and a scan that has not found it while unshare runs each deny the give-back",
    problems: ({ step }) => {
      const body = functionBody(step, "ns_empty");
      const lost = step.split("\n").findIndex((l) => l === SCAN_LOST);
      const denies = body.includes(NEVER_SEEN) && body.includes(READER) && body.includes(READ_GONE) && body.includes(READ_FAILS) && body.indexOf(READ_GONE) < body.indexOf(READ_FAILS);
      const stops = once(step, SCAN_SEES) && once(step, SCAN_LOST) && step.split("\n")[lost + 2] === "  stop";
      return denies && stops && step.split("\n").some((l) => l.startsWith(READ_ENOENT)) ? [] : ["step-root.sh takes an init never seen, or a reader's failure, for init's end, or runs on once its scan has not found init"];
    },
    plant: (t) => ({ ...t, step: t.step.replace(NEVER_SEEN, '  [ -n "$init_pid" ] || return 0') }),
  },
];
export const rootHalfTextProblems = (texts, rules = ROOT_HALF_RULES) => rules.flatMap((r) => r.problems(texts));

check("each rule of a step's root half, its ledgers of run uids and its caller, refuses its plant, and with that rule alone taken out the plant passes (V3)", () => {
  const base = { step: read("benchmark/harness/step-root.sh"), sandbox: read("benchmark/harness/sandbox-root.sh") };
  assert.deepEqual(rootHalfTextProblems(base), [], "the root halves' own text");
  assert.equal(new Set(ROOT_HALF_RULES.map((r) => r.key)).size, ROOT_HALF_RULES.length);
  for (const r of ROOT_HALF_RULES) {
    const planted = r.plant(base);
    assert.notDeepEqual(planted, base, `${r.key}: its plant changes nothing`);
    assert.notDeepEqual(rootHalfTextProblems(planted, [r]), [], `${r.key}: its plant passes it`);
    assert.deepEqual(rootHalfTextProblems(planted, ROOT_HALF_RULES.filter((x) => x !== r)), [], `${r.key}: another rule refuses its plant, so it is not shown to guard anything`);
  }
  // lock-sudo.sh's controls build their copies from the very lines these rules read: the whole
  // range in place of the step's own, and a fixed key in place of the namespace's.
  const lock = read("benchmark/harness/lock-sudo.sh");
  assert.ok(lock.includes(String.raw`s/          if \[ -n "\${mine\[\$u\]:-}" \]; then/`), "lock-sudo.sh's V3 control does not replace the test ROOT_HALF_RULES reads");
  assert.ok(lock.includes(String.raw`s/^    key="\$(stat -L -c %i \/proc\/self\/ns\/pid)"$/    key=1/`), "lock-sudo.sh's plant of condition 2 does not replace the step's key");
  assert.ok(lock.includes(String.raw`s/sub signal { syscall(424, \$_\[0\], \$_\[1\], 0, 0) }/sub signal { 0 }/`), "lock-sudo.sh's control of B does not take out the signal ROOT_HALF_RULES reads");
  assert.ok(lock.includes(String.raw`s/signal(\$t, 18); //`), "lock-sudo.sh's control of W1's stop does not take out the SIGCONT ROOT_HALF_RULES reads");
  for (const [name, text] of [["REAPER_GONE", REAPER_GONE], ["BOUND", WATCHER_KILL], ["BOUND_INIT", WATCHER_INIT], ["INIT_ROOT", INIT_ROOT], ["PRCTL", LAUNCH_PRCTL], ["CONT_UNSHARE", CONT_UNSHARE], ["SCAN_SEES", SCAN_SEES], ["SCAN_LOST", SCAN_LOST], ["NEVER_SEEN", NEVER_SEEN], ["READER", READER], ["READ_FAILS", READ_FAILS]]) {
    assert.ok(lock.split("\n").includes(`${name}='${text}'`), `lock-sudo.sh's plants do not take out ${name} as ROOT_HALF_RULES reads it`);
  }
  assert.ok(once(base.step, '    key="$(stat -L -c %i /proc/self/ns/pid)"'), "step-root.sh reads the step's key otherwise than lock-sudo.sh's plant replaces it");
});

check("each rule of a secret step's grants and doors refuses its plant, and with that rule alone taken out the plant passes", () => {
  const s = PERMISSION.steps.bench;
  const base = stepRuleContext("bench", s, closureOf(s.script));
  const run = (rules, c) => rules.flatMap((r) => r.problems(c));
  assert.deepEqual(run(STEP_RULES, base), [], "the bench step's own context");
  assert.equal(new Set(STEP_RULES.map((r) => r.key)).size, STEP_RULES.length);
  for (const r of STEP_RULES) {
    const planted = r.plant(base);
    assert.notDeepEqual(run([r], planted), [], `${r.key}: its plant passes it`);
    assert.deepEqual(run(STEP_RULES.filter((x) => x !== r), planted), [], `${r.key}: another rule refuses its plant, so it is not shown to guard anything`);
  }
  // permissionStepProblems runs the table: with a rule taken out, its plant's problem is gone.
  assert.deepEqual(permissionStepProblems(PERMISSION, "bench"), []);
  assert.ok(permissionStepProblems({ ...PERMISSION, steps: { ...PERMISSION.steps, bench: { ...s, fsFiles: [] } } }, "bench").some((p) => p.includes("its fsFiles")));
  assert.ok(!permissionStepProblems({ ...PERMISSION, steps: { ...PERMISSION.steps, bench: { ...s, fsFiles: [] } } }, "bench", STEP_RULES.filter((r) => r.key !== "the file door")).some((p) => p.includes("its fsFiles")));
});

check("each node step of a job that holds a secret runs, by its exact line, under the runtime its script's imports derive, and the harness runs each line on every change", () => {
  const secretWant = new Map([...SECRET_NODE_LINES].map(([key, lines]) => [key, lines.map((l) => [key, l])]));
  const all = [...secretWant.values(), ...HARNESS_NODE_LINES.values()].flat();
  assert.deepEqual(Object.keys(PERMISSION.steps).sort(), [...new Set(all.map(([, [e]]) => e))].sort(), "permission.json's steps are not the entries the node lines name");
  for (const entry of Object.keys(PERMISSION.steps)) assert.deepEqual(permissionStepProblems(PERMISSION, entry), []);
  for (const [job, line] of all) assert.deepEqual(lineEnvProblems(PERMISSION, job, line), []);
  // Every root half of every workflow, the plants of the harness included, runs under the entry
  // guard, and the rule refuses each way of leaving it out.
  let roots = 0;
  for (const { file, id, job } of allJobs()) {
    for (const s of steps(job)) {
      if (typeof s.run !== "string") continue;
      roots += logicalLines(s.run).filter((l) => l.includes(ROOT_HALF)).length;
      assert.deepEqual(rootHalfProblems(`${file}#${id}#${s.name}`, s.run), []);
    }
  }
  assert.ok(roots > 0, "no workflow enters a root half, so the guard's rule reads nothing");
  const root = (caller) => `< /dev/null /usr/bin/sudo -n ${ROOT_HALF}${caller}-- /usr/bin/true || status=$?`;
  assert.deepEqual(rootHalfProblems("p", [root(`${STEP_CALLER} `), ENTRY_EPILOGUE].join("\n")), []);
  assert.deepEqual(rootHalfProblems("p", `${root(`${STEP_CALLER} `)} &\n${root(`${STEP_CALLER} --keep-sudo `)}`), [], "two root halves of one shell");
  for (const plant of [
    root(""),
    root('--caller "$PPID" '),
    root('--caller "$BASHPID" '),
    root("--caller 1 "),
    root(`--keep-sudo ${STEP_CALLER} `),
    `${root(`${STEP_CALLER} `)} && ${root("")}`,
    `/usr/bin/sudo ${ROOT_HALF}${STEP_CALLER} -- /usr/bin/true`,
    `/usr/bin/env ${ROOT_HALF}${STEP_CALLER} -- /usr/bin/true`,
  ]) {
    assert.notDeepEqual(rootHalfProblems("p", plant), [], plant);
  }
  // Every derived line's words between its node and its script are exactly the options stepOptions
  // builds from its entry, which the preload requires node's options to equal, so an option a line
  // gains anywhere among them fails here, not in a paid run.
  for (const [job, line] of all) {
    const s = PERMISSION.steps[line[0]];
    const words = nodeWords(PERMISSION, stepEnv(job, line[0]), line);
    const at = words.indexOf(nodePath(PERMISSION));
    assert.deepEqual(words.slice(at + 1, words.indexOf(s.script, at)), stepOptions(s, (n) => `$${n}`).map(quoteOption), `${job}'s line of ${line[0]}`);
  }
  for (const [n, reason] of PASSED) assert.ok(!SECRET_NAME.test(n) && !n.startsWith("NODE_") && !n.startsWith("MENTE_RUNTIME") && reason !== "", `${PASSED_FILE} passes ${n}`);
  assert.deepEqual([...SECRET_NODE_LINES.keys()].sort(), [...SECRET_JOBS.keys()].sort(), "SECRET_NODE_LINES does not name every job of SECRET_JOBS");
  // Each pinned file stands for a secret job or a job under GATE_SHELL on one of its platforms, and
  // each of those has its files.
  const envFiles = [...tracked()].filter((f) => f.startsWith(`${JOB_ENV_DIR}/`) && ![PASSED_FILE, ALLOWED_FILE, STEP_ENV_FILE].includes(f)).sort();
  const gateFiles = [...GATE_SHELL_JOBS.keys()].flatMap((key) => jobEnvFiles(key, allJobs().find(({ file, id }) => `${file}#${id}` === key)?.job) ?? []);
  assert.deepEqual(envFiles, [...new Set([...SECRET_JOBS.keys()].map(jobEnvFile).concat(gateFiles))].sort(), `the files of ${JOB_ENV_DIR} are not one per secret job and per platform of a job under GATE_SHELL`);
  // The harness runs, beside the sandbox check and the corpus checker, a plan of each line that
  // calls the API and that line itself, against the stub, each derived from SECRET_NODE_LINES; the
  // probe's real run, or its plan, taken out is planted.
  const harness = HARNESS_NODE_LINES.get("harness.yml#fixtures");
  assert.deepEqual(harnessRunProblems(harness), []);
  // The harness runs each step of probe.yml#check that is not an allowed action or a pinned setup
  // step as that whole step, after it copies the stub run's records where the job downloads them;
  // each way of breaking that, on either side, is planted.
  const fixturesAt = allJobs().find(({ file, id }) => file === "harness.yml" && id === "fixtures");
  const fixtures = fixturesAt.job;
  const all0 = allJobs();
  assert.deepEqual(consumerRunProblems(fixtures, all0), []);
  assert.deepEqual(consumerJobs(all0).map(({ file, id }) => `${file}#${id}`), ["probe.yml#check"]);
  const checkName = "mn check reads every program";
  const copyRun = 'cp -R "$RUNNER_TEMP/upload/probe" "$RUNNER_TEMP/probe-out"';
  const fs0 = steps(fixtures);
  const checkAt = fs0.findIndex((x) => x.name === checkName);
  const copyAt = fs0.findIndex((x) => String(x.run ?? "").trim() === copyRun);
  assert.ok(checkAt > copyAt && copyAt >= 0, "the harness does not copy the records before its mn check");
  const harnessWith = (list) => consumerRunProblems({ ...fixtures, steps: list }, all0);
  const consumerWith = (edit) => consumerRunProblems(fixtures, all0.map((j) => (j.file === "probe.yml" && j.id === "check" ? { ...j, job: { ...j.job, steps: edit(steps(j.job)) } } : j)));
  const swapped = fs0.map((x, i) => (i === copyAt ? fs0[checkAt] : i === checkAt ? fs0[copyAt] : x));
  for (const [what, problems, want] of [
    ["the step taken out of the harness", harnessWith(fs0.filter((_, i) => i !== checkAt)), `the harness does not run probe.yml#check's step "${checkName}" as that whole step`],
    ["its run changed in the harness", harnessWith(fs0.map((x, i) => (i === checkAt ? { ...x, run: x.run.replace("--mn", "--mn-x") } : x))), "as that whole step"],
    ["a working directory added in the harness", harnessWith(fs0.map((x, i) => (i === checkAt ? { ...x, "working-directory": "benchmark" } : x))), "as that whole step"],
    ["an env added in the job", consumerWith((ss) => ss.map((x) => (x.name === checkName ? { ...x, env: { A: "1" } } : x))), "as that whole step"],
    ["the copy taken out", harnessWith(fs0.filter((_, i) => i !== copyAt)), `the harness does not copy the stub run's records where probe.yml#check's step`],
    ["the download path changed", consumerWith((ss) => ss.map((x) => (actionOf(x) === "actions/download-artifact" ? { ...x, with: { ...x.with, path: "${{ runner.temp }}/elsewhere" } } : x))), "does not copy the stub run's records"],
    ["the copy after the step", harnessWith(swapped), "before it copies the records the step reads"],
    ["an artifact no secret job uploads", consumerWith((ss) => ss.map((x) => (actionOf(x) === "actions/download-artifact" ? { ...x, with: { ...x.with, name: "other" } } : x))), "which no secret job of probe.yml uploads"],
    ["an action outside the list", consumerWith((ss) => [...ss, { uses: "someone/action@0" }]), "which no rule of the jobs after a secret job allows"],
    ["a checkout that keeps its credentials", consumerWith((ss) => ss.map((x) => (actionOf(x) === "actions/checkout" ? { ...x, with: {} } : x))), "keeps the checkout's credentials"],
    ["a run of its own", consumerWith((ss) => [...ss, { name: "More", run: "echo planted" }]), `the harness does not run probe.yml#check's step "More" as that whole step`],
    ["a setup step changed", consumerWith((ss) => ss.map((x) => (x.run === "rustup toolchain install" ? { ...x, run: "rustup toolchain install nightly" } : x))), "as that whole step"],
    ["other defaults", consumerRunProblems({ ...fixtures, defaults: { run: { "working-directory": "benchmark" } } }, all0), "runs under other defaults than the harness"],
  ]) {
    assert.ok(problems.length > 0 && problems.every((p) => p.includes(want)), `${what}: ${JSON.stringify(problems)}`);
  }
  assert.deepEqual(consumerWith(() => [LEAK_STEP]), ["no job after a secret job runs a step of its own, so the rule reads nothing"]);
  const probeLine = SECRET_NODE_LINES.get("probe.yml#write").find(([e]) => e === "probe");
  const withoutLine = (want) => harness.filter(([j, l]) => !(j === "probe.yml#write" && JSON.stringify(l) === JSON.stringify(want)));
  assert.equal(withoutLine(probeLine).length, harness.length - 1);
  assert.deepEqual(harnessRunProblems(withoutLine(probeLine)), ["the harness runs no real run of probe.yml#write's probe"]);
  assert.deepEqual(harnessRunProblems(withoutLine(planOf(probeLine))), ["the harness runs no plan of probe.yml#write's probe"]);
  const jobs = new Map(allJobs().map(({ file, id, job }) => [`${file}#${id}`, job]));
  for (const [lines, every] of [
    [secretWant, true],
    [HARNESS_NODE_LINES, false],
  ]) {
    for (const [key, want] of lines) {
      assert.ok(jobs.has(key), `no job ${key}`);
      assert.deepEqual(nodeLineProblems(PERMISSION, key, jobs.get(key), want, every), []);
    }
  }
  // Planted: a node by PATH, no preload, NODE_OPTIONS or a name the lists do not hold through env
  // -i, a grant widened, no workers for the hooks' thread, another node line, the run twice, and a
  // plan recognised by its last word.
  const key = "benchmark.yml#bench";
  const bench = jobs.get(key);
  const swap = (from, to) => ({ ...bench, steps: steps(bench).map((s) => (typeof s.run === "string" ? { ...s, run: s.run.split(from).join(to) } : s)) });
  const run = steps(bench).find((s) => String(s.run ?? "").includes(PERMISSION.steps.bench.script));
  for (const [what, job] of [
    ["node found through PATH", swap(`"$RUNNER_TOOL_CACHE/node/${PERMISSION.node}/x64/bin/node"`, "node")],
    ["no preload", swap(` --import ./${PRELOAD}`, "")],
    ["a module required before the preload", swap(` --import ./${PRELOAD}`, ` -r ./evil.cjs --import ./${PRELOAD}`)],
    ["an option between the preload and the script", swap(` --import ./${PRELOAD} `, ` --import ./${PRELOAD} --title=x `)],
    ["no workers for the hooks' thread", swap(" --allow-worker", "")],
    ["NODE_OPTIONS through env -i", swap("/usr/bin/env -i ", '/usr/bin/env -i NODE_OPTIONS="$NODE_OPTIONS" ')],
    ...["LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "OPENSSL_CONF", "RUSTC_WRAPPER"].map((n) => [`${n} through env -i`, swap("/usr/bin/env -i ", `/usr/bin/env -i ${n}="$${n}" `)]),
    ["a grant widened", swap('--allow-fs-write="$RUNNER_TEMP/runs/bench/*"', '--allow-fs-write="$RUNNER_TEMP/runs/*"')],
    ["another node line", { ...bench, steps: [...steps(bench), { run: "node -e 1" }] }],
    ["the run twice", { ...bench, steps: [...steps(bench), run] }],
    ["its status not kept", swap(" || status=$?", "")],
    // The shard loop (SHARD_LOOP): each of its parts changed. Its wait keeps the first failing
    // shard's status, as one process's run kept its first failure (L4 of the first review of PR 261).
    ["the shards' status not kept", swap(SHARD_LOOP.after[3], 'wait "$pid"')],
    ["the last failing shard's status kept, not the first", swap(SHARD_LOOP.after[3], 'wait "$pid" || status=$?')],
    ["the shards not waited for", swap(SHARD_LOOP.after[3], "true")],
    ["one shard fewer", swap("for shard in 0 1 2 3 4 5 6 7; do", "for shard in 0 1 2 3 4 5 6; do")],
    ["a shard of another count", swap('--shard "$shard/8" &', '--shard "$shard/7" &')],
    ["the shards one after another", swap('--shard "$shard/8" &', '--shard "$shard/8" || status=$?')],
    ["a shard's pid not kept", swap('pids+=("$!")', "true")],
    ["the merge of another count", swap("bench-merge.ts --shards 8", "bench-merge.ts --shards 1")],
    ["its status not reported", swap(STATUS_REPORTS.get("bench"), "true")],
  ]) {
    assert.notDeepEqual(nodeLineProblems(PERMISSION, key, job, secretWant.get(key), true), [], what);
  }
  // The root half (Step 3b, K1): each part of a line through it, and of the lines around it,
  // changed, each in the step's text with its folds undone, so that a fold never hides a plant.
  const unfolded = (from, to) => ({ ...bench, steps: steps(bench).map((s) => (typeof s.run === "string" ? { ...s, run: s.run.replace(/ \\\n[ \t]*/g, " ").split(from).join(to) } : s)) });
  const benchEntry = `< /dev/null /usr/bin/sudo -n ${STEP_ENTRY} ${STEP_CALLER} --keep-sudo --write "$RUNNER_TEMP/runs/bench" -- `;
  assert.ok(steps(bench).some((s) => String(s.run ?? "").replace(/ \\\n[ \t]*/g, " ").includes(benchEntry)), "the bench line does not start through the root half as the plants expect");
  for (const [what, job] of [
    ["the bench line outside the root half", unfolded(benchEntry, "")],
    ["sudo not kept where the sandbox runs", unfolded(benchEntry, benchEntry.replace(" --keep-sudo", ""))],
    ["sudo kept for the held-out check", unfolded(`${STEP_ENTRY} ${STEP_CALLER} -- `, `${STEP_ENTRY} ${STEP_CALLER} --keep-sudo -- `)],
    ["the root half named with no caller", unfolded(`${STEP_ENTRY} ${STEP_CALLER} `, `${STEP_ENTRY} `)],
    ["the root half named with an ancestor of the shell as its caller", unfolded(`${STEP_ENTRY} ${STEP_CALLER} `, `${STEP_ENTRY} --caller "$PPID" `)],
    ["a directory bound wider than the step's writes", unfolded('--write "$RUNNER_TEMP/runs/bench"', '--write "$RUNNER_TEMP/runs"')],
    ["a directory bound beside the step's writes", unfolded('--write "$RUNNER_TEMP/runs/bench"', '--write "$RUNNER_TEMP/runs/bench" --write "$RUNNER_TEMP/runs/x"')],
    ["standard input not /dev/null", unfolded("< /dev/null /usr/bin/sudo", "/usr/bin/sudo")],
    ["sudo through PATH", unfolded("< /dev/null /usr/bin/sudo", "< /dev/null sudo")],
    ["the host's namespaces not passed", unfolded(` ${HOST_NS}`, "")],
    ["the host's namespaces read from another process", unfolded("$(/usr/bin/readlink /proc/self/ns/net)", "$(/usr/bin/readlink /proc/1/ns/net)")],
    ["workflow commands not stopped", unfolded('echo "::stop-commands::$token"', "true")],
    ["workflow commands not started again", unfolded('echo "::$token::"', "true")],
    ["a token not drawn from /dev/urandom", unfolded('token="$(/usr/bin/od -An -N16 -tx1 /dev/urandom)"', "token=x")],
    ["the bound directory not made first", unfolded('/usr/bin/mkdir -p -- "$RUNNER_TEMP/runs/bench"', "true")],
  ]) {
    assert.notDeepEqual(nodeLineProblems(PERMISSION, key, job, secretWant.get(key), true), [], what);
  }
  // Plant 13x: no line outside the root half, before it or after it, in any form, that the policy
  // neither derives nor pins, so no other module of the repository and no listener at the broker's
  // place but the pinned stand-in; the control is the job itself, whose pinned lines pass above.
  const before = (run) => ({ ...bench, steps: [{ run }, ...steps(bench)] });
  const after = (run) => ({ ...bench, steps: [...steps(bench), { run }] });
  for (const [what, job] of [
    ["a module run by node before the root half", before("node benchmark/harness/sandbox-check.ts")],
    ["a module run by another runner after it", after("npx tsx benchmark/harness/bench.ts --plan")],
    ["a module run through bash -c around it", after("/usr/bin/bash -c './benchmark/harness/stub-broker.ts'")],
    ["a module run as a shebang script", before("./.github/scripts/policy-collect.mjs")],
    ["a listener at the broker's place in another form", before('socat UNIX-LISTEN:"$RUNNER_TEMP/broker/socket",fork /dev/null &')],
    ["the stand-in without -k", before('/usr/bin/nc -lU "$RUNNER_TEMP/broker/socket" < /dev/null > /dev/null 2>&1 &')],
    ["a listener at the broker's place in the workflow's spelling", after('nc -lkU "${{ runner.temp }}/broker/socket" &')],
    ["a listener at the broker's place in the braced spelling", after('nc -lkU "${RUNNER_TEMP}/broker/socket" &')],
    // The six forms the first review of PR 258 found the spelling rule let through (its finding M3).
    ["a module named without its extension", after("npx tsx benchmark/harness/bench --plan")],
    ["a module run through an npm script", after("npm run test:benchmark")],
    ["a module run from its directory, without its extension", after("/usr/bin/bash -c 'cd benchmark/harness && npx tsx bench'")],
    ["a listener at the broker's place with the variable quoted apart", after('nc -lkU "$RUNNER_TEMP"/broker/socket &')],
    ["a listener at the broker's place by a relative path", after('cd "$RUNNER_TEMP" && nc -lkU broker/socket &')],
    ["a listener at the broker's place by its literal path", after("nc -lkU /home/runner/work/_temp/broker/socket &")],
  ]) {
    assert.ok(nodeLineProblems(PERMISSION, key, job, secretWant.get(key), true).some((p) => p.includes("neither one the policy derives nor one of SECRET_LINES") || p.includes("no entry of permission.json's steps derives")), what);
  }
  // A host line, which only the harness's job may run, beside a secret.
  const harnessKey = "harness.yml#fixtures";
  assert.ok(nodeLineProblems(PERMISSION, harnessKey, jobs.get(harnessKey), HARNESS_NODE_LINES.get(harnessKey), true).some((p) => p.includes("on the host, outside the root half")), "a host line read as fine beside a secret");
  assert.ok(!keepsSudo("--held-out held-out-set") && keepsSudo('--odin "$ODIN" --sandbox "$SANDBOX" --out x') && !keepsSudo('--sandbox "$SANDBOXES"'));
  // The final pass on 253: a fold of the bench line in each form bash reads otherwise than as a word
  // break. Glued to its word (bash joins two words the policy read apart) or behind a `#` (which may
  // begin a comment), it is refused outright; an escaped backslash ends the line for both readers,
  // which then derives nothing.
  assert.ok(/ \\\n/.test(run.run), "the bench line has no fold to plant in");
  const refold = (to) => ({ ...bench, steps: steps(bench).map((s) => (s === run ? { ...s, run: s.run.replace(/ \\\n[ \t]*/, to) } : s)) });
  for (const to of ["\\\n", " # x \\\n            ", " \\\\\\\n            "]) {
    assert.throws(() => nodeLineProblems(PERMISSION, key, refold(to), secretWant.get(key), true), /no form the policy reads as bash does/, JSON.stringify(to));
  }
  assert.notDeepEqual(nodeLineProblems(PERMISSION, key, refold(" \\\\\n            "), secretWant.get(key), true), [], "an escaped backslash ending a line of the bench step");
  assert.deepEqual(nodeLineProblems(PERMISSION, key, refold(" \\\n"), secretWant.get(key), true), [], "a fold of the one form both readers agree on, with no indentation after it");
  // A name the lists do not hold, pinned in a job's file or read by a script, is refused; so is a
  // value a shell would split or expand.
  const pinnedText = read(jobEnvFile(key));
  for (const n of ["LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "OPENSSL_CONF", "RUSTC_WRAPPER", "NODE_OPTIONS"]) {
    assert.notDeepEqual(lineEnvProblems(PERMISSION, key, SECRET_NODE_LINES.get(key)[2], PASSED, `${pinnedText}${n}=x\n`), [], `${n} pinned`);
  }
  assert.notDeepEqual(lineEnvProblems(PERMISSION, key, SECRET_NODE_LINES.get(key)[2], PASSED, pinnedText.replace("HOME=/home/runner", 'HOME="$HOME"')), [], "a value the shell expands");
  assert.notDeepEqual(lineEnvProblems(PERMISSION, key, SECRET_NODE_LINES.get(key)[2], new Map([...PASSED].filter(([n]) => n !== "GITHUB_SHA"))), [], "a name read that neither list holds");
  assert.deepEqual(envReads('process.env.A; process.env.B = 1; delete process.env.C; process.env.D == 1; process.env.E ?? ""'), ["A", "D", "E"]);
  // And the writes, from `--out` and `--write-probe`: the probe's under HOME, the workspace whole,
  // a directory that holds what the step loads, outside the runs root, and the sandbox check's
  // everywhere for no step but its host run.
  const probe = SECRET_NODE_LINES.get("probe.yml#write")[0];
  const probeOut = '--out "$RUNNER_TEMP/runs/probe"';
  assert.deepEqual(writesOf("probe", probe[1]), ["$RUNNER_TEMP/runs/probe/*"]);
  assert.deepEqual(writesOf("check", "--held-out held-out-set"), []);
  assert.deepEqual(writesOf("sandbox-check", SECRET_NODE_LINES.get("prelim.yml#prelim")[0][1]), ["$RUNNER_TEMP/runs/sandbox-check/*", "$RUNNER_TEMP/runs/write-probe/*"]);
  for (const [what, args] of [
    ["the probe writing HOME", probe[1].replace(probeOut, '--out "$HOME"')],
    ["the probe writing the workspace", probe[1].replace(probeOut, '--out "$GITHUB_WORKSPACE"')],
    ["the probe writing where it loads", probe[1].replace(probeOut, "--out benchmark")],
    ["the probe writing elsewhere than its entry declares", probe[1].replace(probeOut, '--out "$RUNNER_TEMP/runs/else"')],
    ["the probe writing nothing its entry declares", probe[1].replace(` ${probeOut}`, "")],
    ["the probe writing a probe directory too", probe[1].replace(probeOut, `${probeOut} --write-probe "$RUNNER_TEMP/runs/x"`)],
  ]) {
    assert.ok(args !== probe[1], what);
    assert.notDeepEqual(lineEnvProblems(PERMISSION, "probe.yml#write", ["probe", args]), [], what);
  }
  assert.deepEqual(planOf(["bench", "--a"]), ["bench", "--a --plan"]);
  // And permission.json: each derived field changed, a grant outside its places or quoted into two
  // flags, reads everywhere, reads that miss what the step loads, and the keys the runtime no
  // longer reads.
  const s = PERMISSION.steps.bench;
  const plant = (change) => ({ ...PERMISSION, steps: { ...PERMISSION.steps, bench: { ...s, ...change } } });
  for (const [what, p] of [
    ["a file left out", plant({ files: s.files.slice(1) })],
    ["a builtin added", plant({ builtins: [...s.builtins, "vm"].sort() })],
    ["child_process among the builtins", plant({ builtins: [...s.builtins, "child_process"].sort() })],
    ["a spawner dropped", plant({ spawners: [] })],
    ["reads of another place", plant({ reads: [...s.reads, "/home/runner/*"] })],
    ["a grant quoted into two flags", plant({ reads: ['$GITHUB_WORKSPACE/*" --allow-child-process "'] })],
    ["reads everywhere", plant({ reads: ["*"] })],
    ["reads that miss the preload", plant({ reads: s.reads.map((g) => (g === "$GITHUB_WORKSPACE/*" ? "$GITHUB_WORKSPACE/benchmark/*" : g)) })],
    ["an environment's names", plant({ env: ["PATH"] })],
    ["writes everywhere", plant({ writes: ["*"] })],
    ["writes of another place", plant({ writes: ["/home/runner/*"] })],
    ["writes beneath a file it loads", plant({ writes: ["$GITHUB_WORKSPACE/benchmark/*"] })],
    ["no writes key", plant({ writes: undefined })],
    ["a relative grant", plant({ reads: [...s.reads, "benchmark/*"] })],
    ["a grant under an anchor the preload does not know", plant({ writes: ["$OTHER/runs/*"] })],
    ["a grant whose anchor runs into a name", plant({ writes: ["$RUNNER_TEMPX/runs/*"] })],
    ["a backtick in a grant", plant({ writes: ["$RUNNER_TEMP/runs/`id`/*"] })],
    ["a bang in a grant", plant({ reads: [...s.reads.filter((g) => g !== "$RUNNER_TEMP/*"), "$RUNNER_TEMP/!x/*"] })],
    ["a name of dots in a grant", plant({ writes: ["$RUNNER_TEMP/runs/../*"] })],
    ["an early end", plant({ exit: true })],
    ["host other than true", plant({ host: "true" })],
    ["host false", plant({ host: false })],
    ["a write the root half does not bind, below the runner's temp but outside the runs root", plant({ writes: ["$RUNNER_TEMP/elsewhere/*"] })],
    ["a write of the runs root whole", plant({ writes: ["$RUNNER_TEMP/runs/*"] })],
    ["a write everywhere", plant({ writes: ["*"] })],
    ["no fsFiles", plant({ fsFiles: undefined })],
    ["fsFiles of another module", plant({ fsFiles: ["benchmark/harness/bench.ts"] })],
    ["fsFiles of two modules", plant({ fsFiles: [STEP_FS, "benchmark/harness/bench.ts"] })],
    ["no netFiles", plant({ netFiles: undefined })],
    ["netFiles empty where the step reaches the broker", plant({ netFiles: [] })],
    ["netFiles of another module", plant({ netFiles: ["benchmark/harness/brokered.ts"] })],
    ["the broker among its files", plant({ files: [...s.files, BROKER_MODULE].sort() })],
  ]) {
    assert.notDeepEqual(permissionStepProblems(p, "bench"), [], what);
  }
  // R1: each planted grant is refused by the rule itself, for every step through a root half; the
  // last, which touches no place of the list, by the allowlist alone. The control: every entry's
  // own grants pass.
  for (const grant of ["*", "$HOME/*", "$HOME/.cargo/bin/*", "$GITHUB_WORKSPACE/*", "$GITHUB_WORKSPACE/benchmark/*", "$RUNNER_TEMP/*", "$RUNNER_TEMP/_runner_file_commands/*", "$RUNNER_TOOL_CACHE/*", "$RUNNER_TEMP/rustup/*", "$RUNNER_TEMP/canary/*", "/usr/*"]) {
    for (const entry of WRITE_ALLOWLIST.keys()) {
      const found = writeGrantProblems(entry, [grant]);
      assert.ok(found.some((x) => x.includes("covers or lies inside")), `${entry} may be granted ${grant}: ${found.join("; ")}`);
    }
  }
  assert.deepEqual(writeGrantProblems("bench", ["$RUNNER_TEMP/runs/other/*"]), ["permission.json's step bench writes $RUNNER_TEMP/runs/other/*, which is none of its grants in WRITE_ALLOWLIST"]);
  assert.ok(writeGrantProblems("bench", ["$RUNNER_TEMP/runs/*"]).some((x) => x.includes("none of its grants")), "the runs root whole");
  assert.ok(writeGrantProblems("unlisted", ["$RUNNER_TEMP/runs/unlisted/*"]).length > 0, "a step the allowlist does not name writes");
  assert.ok(noWritePlaces().has("/home/runner/.cargo/bin"), "the pinned PATH's first directory is no place of the rule");
  for (const [entry, step] of Object.entries(PERMISSION.steps)) if (!isHost(PERMISSION, entry)) assert.deepEqual(writeGrantProblems(entry, step.writes), [], entry);
  // V1 of the verification of PR 260: every write lies under a read, for every step. The plants: a
  // write no read covers, one beside the read, one above it, and everywhere under a read of one
  // directory; the control: every entry's own grants, and the rule's own cases.
  for (const [entry, step] of Object.entries(PERMISSION.steps)) assert.deepEqual(readCoverProblems(entry, step.reads, step.writes), [], entry);
  const probeStep = PERMISSION.steps.probe;
  assert.deepEqual(
    permissionStepProblems({ ...PERMISSION, steps: { ...PERMISSION.steps, probe: { ...probeStep, reads: probeStep.reads.filter((r) => r !== "$RUNNER_TEMP/runs/probe/*") } } }, "probe"),
    ["permission.json's step probe writes $RUNNER_TEMP/runs/probe/*, which none of its reads covers, though step-fs reads where it writes"],
    "the probe's line before V1",
  );
  for (const [read, write] of [["$GITHUB_WORKSPACE/*", "$RUNNER_TEMP/runs/probe/*"], ["$RUNNER_TEMP/runs/prelim/*", "$RUNNER_TEMP/runs/probe/*"], ["$RUNNER_TEMP/runs/probe/x/*", "$RUNNER_TEMP/runs/probe/*"], ["$RUNNER_TEMP/runs/probe", "$RUNNER_TEMP/runs/probe/*"], ["$RUNNER_TEMP/*", "*"]]) {
    assert.equal(readCovers(read, write), false, `${read} covers ${write}`);
  }
  for (const [read, write] of [["*", "*"], ["$RUNNER_TEMP/*", "$RUNNER_TEMP/runs/probe/*"], ["$RUNNER_TEMP/runs/probe/*", "$RUNNER_TEMP/runs/probe/*"]]) {
    assert.equal(readCovers(read, write), true, `${read} does not cover ${write}`);
  }
  // A host step may write where no root half binds, and no other step is one.
  assert.deepEqual(permissionStepProblems(PERMISSION, "sandbox-check-host"), []);
  assert.deepEqual(Object.keys(PERMISSION.steps).filter((e) => isHost(PERMISSION, e)), ["sandbox-check-host"]);
  // The one step that reads everywhere names nothing beside it.
  const sc = PERMISSION.steps["sandbox-check"];
  assert.deepEqual(sc.reads, ["*"]);
  assert.notDeepEqual(permissionStepProblems({ ...PERMISSION, steps: { ...PERMISSION.steps, "sandbox-check": { ...sc, reads: ["*", "$RUNNER_TEMP/*"] } } }, "sandbox-check"), [], "other reads beside everywhere");
});

/// The other jobs that name an environment, each with its name: the Pages deployment, whose
/// environment holds no secret.
const OTHER_ENVIRONMENTS = new Map([[PAGES_DEPLOY_JOB, "github-pages"]]);

/// What is wrong with a job's environment: a job of SECRET_JOBS names SECRET_ENVIRONMENT, as a
/// literal string, a job of OTHER_ENVIRONMENTS names its own, and no other job names any, so that
/// the secrets reach no job the policy does not hold as one of SECRET_JOBS.
export function environmentProblems(key, job) {
  if (SECRET_JOBS.has(key)) return job.environment === SECRET_ENVIRONMENT ? [] : [`${key} holds a secret and does not name the environment ${SECRET_ENVIRONMENT} as a literal string`];
  const other = OTHER_ENVIRONMENTS.get(key);
  const name = typeof job.environment === "object" && job.environment !== null ? job.environment.name : job.environment;
  if (other !== undefined) return name === other ? [] : [`${key} does not name the environment ${other}, the one OTHER_ENVIRONMENTS gives it`];
  return "environment" in job ? [`${key} names an environment, which only the jobs of SECRET_JOBS and OTHER_ENVIRONMENTS do`] : [];
}

/// What is wrong with how a workflow that holds a job of SECRET_JOBS starts and what its token may
/// do: it starts by a dispatch alone, which only someone with write access can make, and its token
/// reads the repository's contents and nothing more, at the workflow's level and in no job's
/// override. Any other trigger would start the job with ref main, which the environment admits:
/// `issue_comment` on any user's comment, `push` on every merge, `schedule` unasked (the review of
/// 41a54b6 found `issue_comment:` and `contents: write` in probe.yml passing every check).
export function secretWorkflowProblems(file, doc) {
  const found = [];
  const on = Object.keys(triggers(doc));
  if (on.length !== 1 || on[0] !== "workflow_dispatch") found.push(`${file} holds a secret job and starts on ${on.join(", ") || "nothing"}, not on workflow_dispatch alone`);
  if (!isPlain(doc.permissions) || Object.keys(doc.permissions).length !== 1 || doc.permissions.contents !== "read") found.push(`${file} holds a secret job and its token's permissions are not exactly contents: read`);
  for (const [id, job] of Object.entries(doc.jobs ?? {})) if (isPlain(job) && "permissions" in job) found.push(`${file}#${id} sets permissions of its own in a workflow that holds a secret job`);
  // Every other job of it names no environment, so a secret it could see is a repository's or an
  // organization's, which must not exist: each carries LEAK_STEP, which fails then.
  for (const [id, job] of Object.entries(doc.jobs ?? {})) {
    if (SECRET_JOBS.has(`${file}#${id}`)) continue;
    const leak = steps(job).filter((s) => JSON.stringify(s) === JSON.stringify(LEAK_STEP)).length;
    if (leak !== 1) found.push(`${file}#${id} names no environment and does not check, once, as LEAK_STEP, that no secret of the benchmark is set outside it`);
  }
  return found;
}
/// The step that fails when a secret of the benchmark is set outside its environment, as a
/// repository's or an organization's secret of the same name (the review of 41a54b6).
const LEAK_STEP = {
  name: "No secret of the benchmark outside its environment",
  env: { KEY_LEAKED: "${{ secrets.ANTHROPIC_API_KEY != '' }}", HELD_OUT_LEAKED: "${{ secrets.MENTE_BENCH_HELDOUT_TOKEN != '' }}" },
  run: 'if [ "$KEY_LEAKED" != false ] || [ "$HELD_OUT_LEAKED" != false ]; then echo "::error::a secret of the benchmark is set outside the environment benchmark"; exit 1; fi',
};

/// The same step in a job under GATE_SHELL, whose names are of the family it passes: its script fails
/// on any value but false, no value too (the run test).
const LEAK_GATE_STEP = {
  name: LEAK_STEP.name,
  env: { GATE_IN_KEY_LEAKED: LEAK_STEP.env.KEY_LEAKED, GATE_IN_HELD_OUT_LEAKED: LEAK_STEP.env.HELD_OUT_LEAKED },
  run: "bash .github/scripts/no-leaked-secret.sh",
};
/// Whether a job's steps hold LEAK_GATE_STEP once.
const checksLeaks = (all) => all.filter((s) => JSON.stringify(s) === JSON.stringify(LEAK_GATE_STEP)).length === 1;

/// The required job that runs LEAK_GATE_STEP on every pull request, so that a secret of the benchmark
/// set again at the repository's or the organization's level is seen at once, not at the next
/// dispatch of a secret workflow (the final pass of ad38011).
const LEAK_CHECKED = "ci.yml#docs";

check("every workflow that holds a secret job starts by a dispatch alone, with a token that only reads", () => {
  const holding = new Set([...SECRET_JOBS.keys()].map((k) => k.split("#")[0]));
  for (const { file, doc } of workflows()) if (holding.has(file)) assert.deepEqual(secretWorkflowProblems(file, doc), []);
  const [leakFile, leakJob] = LEAK_CHECKED.split("#");
  const checked = workflows().find((x) => x.file === leakFile)?.doc.jobs?.[leakJob];
  assert.ok(checksLeaks(steps(checked)), `${LEAK_CHECKED} does not run LEAK_GATE_STEP once, on every pull request`);
  for (const all of [[], [{ ...LEAK_GATE_STEP, run: "true" }], [{ ...LEAK_GATE_STEP, env: { GATE_IN_KEY_LEAKED: LEAK_GATE_STEP.env.GATE_IN_KEY_LEAKED } }], [LEAK_GATE_STEP, LEAK_GATE_STEP]]) {
    assert.ok(!checksLeaks(all), `a job without the leak check passes: ${JSON.stringify(all)}`);
  }
  assert.ok(requiredJobs().some(({ file, id }) => `${file}#${id}` === LEAK_CHECKED), `${LEAK_CHECKED}, which checks on every pull request that no secret leaked, is no required job`);
  const base = { on: { workflow_dispatch: { inputs: { runs: { default: "1" } } } }, permissions: { contents: "read" }, jobs: { write: { "runs-on": "ubuntu-24.04" }, check: { steps: [{ uses: "actions/checkout@0" }, LEAK_STEP] } } };
  assert.deepEqual(secretWorkflowProblems("probe.yml", base), []);
  for (const check of [{ steps: [] }, { steps: [{ ...LEAK_STEP, run: "true" }] }, { steps: [{ ...LEAK_STEP, env: { KEY_LEAKED: LEAK_STEP.env.KEY_LEAKED } }] }, { steps: [LEAK_STEP, LEAK_STEP] }]) {
    assert.ok(secretWorkflowProblems("probe.yml", { ...base, jobs: { ...base.jobs, check } }).length > 0, `a job without the leak check passes: ${JSON.stringify(check)}`);
  }
  // The leak check reads as no secret held: only the test whether one is set.
  assert.ok(!holdsSecret(LEAK_STEP) && !holdsSecret(LEAK_GATE_STEP));
  for (const [what, doc] of [
    ["issue_comment", { ...base, on: { ...base.on, issue_comment: { types: ["created"] } } }],
    ["push to main", { ...base, on: { ...base.on, push: { branches: ["main"] } } }],
    ["schedule", { ...base, on: { ...base.on, schedule: [{ cron: "0 0 * * *" }] } }],
    ["workflow_call", { ...base, on: { ...base.on, workflow_call: null } }],
    ["repository_dispatch", { ...base, on: { ...base.on, repository_dispatch: null } }],
    ["pull_request", { ...base, on: "pull_request" }],
    ["a list of triggers", { ...base, on: ["workflow_dispatch", "push"] }],
    ["contents: write", { ...base, permissions: { contents: "write" } }],
    ["write-all", { ...base, permissions: "write-all" }],
    ["id-token beside contents", { ...base, permissions: { contents: "read", "id-token": "write" } }],
    ["no permissions", { ...base, permissions: undefined }],
    ["a job's own permissions", { ...base, jobs: { write: { "runs-on": "ubuntu-24.04", permissions: { contents: "write" } } } }],
  ]) {
    assert.ok(secretWorkflowProblems("probe.yml", doc).length > 0, `a secret workflow with ${what} passes`);
  }
});

check("every job that holds a secret names the environment benchmark, for main alone, and no other job names it", () => {
  for (const { file, id, job } of allJobs()) assert.deepEqual(environmentProblems(`${file}#${id}`, job), []);
  for (const [key, job] of [
    ["benchmark.yml#bench", {}],
    ["benchmark.yml#bench", { environment: { name: SECRET_ENVIRONMENT } }],
    ["prelim.yml#prelim", { environment: "${{ inputs.environment }}" }],
    ["benchmark.yml#build", { environment: SECRET_ENVIRONMENT }],
    ["ci.yml#test", { environment: "staging" }],
    ["pages-publish.yml#deploy", { environment: { name: SECRET_ENVIRONMENT } }],
  ]) {
    assert.ok(environmentProblems(key, job).length > 0, `the environment rule lets through ${key}: ${JSON.stringify(job)}`);
  }
});

/// The names a secret may be handed over as, read from the harness that leaves them out of every
/// child's environment, so that the two cannot drift: one definition, in build.ts.
/// It is read from build.ts's tokens, so that a comment or a string naming it is none, and it must
/// be defined there exactly once, as `const SECRET_NAME = /.../i;`.
export function secretNameOf(text) {
  let toks;
  try {
    ({ toks } = readModule("benchmark/harness/build.ts", text));
  } catch {
    return null;
  }
  const found = toks.flatMap((x, i) =>
    x.t === "id" && x.v === "const" && toks[i + 1]?.v === "SECRET_NAME" && toks[i + 2]?.v === "=" && toks[i + 3]?.t === "re" && toks[i + 4]?.v === ";" ? [toks[i + 3].v] : [],
  );
  const defined = toks.filter((x, i) => x.t === "id" && x.v === "SECRET_NAME" && /^(const|let|var|function|class)$/.test(toks[i - 1]?.v ?? "")).length;
  if (found.length !== 1 || defined !== 1) return null;
  const m = /^\/(.+)\/i$/.exec(found[0]);
  return m ? new RegExp(m[1], "i") : null;
}
const SECRET_NAME = (() => {
  const name = secretNameOf(moduleSource("benchmark/harness/build.ts"));
  assert.ok(name, "benchmark/harness/build.ts does not define SECRET_NAME exactly once, as a case-blind regular expression");
  return name;
})();
/// The action inputs a secret may be handed to, each an action by its repository and the input:
/// the checkout's token, which it keeps from the logs and from what it writes. Any other input of
/// any action may show it, as `actions/cache`'s key does in the list of caches (the review of
/// 41a54b6).
const SECRET_INPUTS = new Set(["actions/checkout#token"]);
/// The one form a secret is handed over in: the whole value, the secret alone, so that no
/// expression turns it into something no name or mask follows (`format('{0}', secrets.X)`).
const SECRET_VALUE = /^\$\{\{ secrets\.[A-Z][A-Z0-9_]* \}\}$/;

/// Where a job holds a secret other than as the value of a step's or the job's environment
/// variable, or of a step's action input, whose name SECRET_NAME matches: a secret in a script, in
/// the workflow's env, under a name that does not look like one (the review of b2be87b: a `*_PAT`
/// would reach a child of the harness, which leaves out only names that look like a secret's).
export function secretPlaceProblems(key, doc, job) {
  const at = [];
  const walk = (v, where) => {
    if (typeof v === "string") {
      if (holdsSecret(v)) at.push(where);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (holdsSecret(k)) at.push(`${where}.<a key>`);
        walk(x, `${where}.${k}`);
      }
    }
  };
  walk(doc.env ?? {}, "workflow.env");
  walk(job, "job");
  const value = (where) => where.replace(/^job/, "").split(/\.|\[(\d+)\]/).filter(Boolean).reduce((v, k) => v?.[k], job);
  // An expression that reads a secret-named variable back out of the environment, or the whole
  // environment, hands the secret on as `secrets.` would: in an action's input, an artifact's
  // name, a script's output (the final pass of ad38011: `${{ env.ANTHROPIC_API_KEY }}` in a
  // cache's key).
  const fromEnv = [];
  const read = (v, where) => {
    if (typeof v === "string") {
      const k = v.indexOf("${{");
      if (k < 0) return;
      // Allowed, not refused: every `env` of an expression must be `env.<name>` or `env['<name>']`
      // with a name that is no secret's; anything else, `env.*`, `env[<expression>]` or `env`
      // alone, counts as reading the whole environment (the review of 75e5eeb: `join(env.*, '-')`
      // and `env[format(...)]` matched none of the forms refused before).
      const text = v.slice(k);
      for (const m of text.matchAll(/(?<![.\w])env\b/gi)) {
        const after = text.slice(m.index + m[0].length);
        const named = /^\s*\.\s*([A-Za-z_][\w-]*)(?![\w-]*\s*[([*])/.exec(after) ?? /^\s*\[\s*'([A-Za-z_][\w-]*)'\s*\]/.exec(after);
        if (!named || SECRET_NAME.test(named[1])) fromEnv.push(`${key}: ${where} reads ${named ? named[1] : "the whole environment"} out of the environment in an expression`);
      }
    } else if (Array.isArray(v)) v.forEach((x, i) => read(x, `${where}[${i}]`));
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) read(x, `${where}.${k}`);
  };
  read(doc.env ?? {}, "workflow.env");
  read(job, "job");
  return at
    .filter((where) => {
      // Only a step's own environment, which no other step of the job inherits.
      const env = /^job\.steps\[\d+\]\.env\.([A-Za-z_][\w-]*)$/.exec(where);
      if (env) return !(SECRET_NAME.test(env[1]) && SECRET_VALUE.test(String(value(where))));
      const input = /^job\.steps\[(\d+)\]\.with\.([A-Za-z_][\w-]*)$/.exec(where);
      if (input) {
        const action = String(steps(job)[Number(input[1])]?.uses ?? "").replace(/@.*$/, "");
        return !(SECRET_INPUTS.has(`${action}#${input[2]}`) && SECRET_VALUE.test(String(value(where))));
      }
      return true;
    })
    .map((where) => `${key}: a secret at ${where}, not the whole value of a step's environment variable whose name matches ${SECRET_NAME} or of an input of SECRET_INPUTS`)
    .concat(fromEnv);
}

check("every secret is the value of an environment variable or an action input whose name looks like a secret's", () => {
  for (const { file, doc, id, job } of allJobs()) assert.deepEqual(secretPlaceProblems(`${file}#${id}`, doc, job), []);
  const s = "${{ secrets.ANTHROPIC_API_KEY }}";
  for (const [doc, job] of [
    [{}, { steps: [{ env: { BENCH_PAT: s } }] }],
    [{}, { env: { HELD_OUT: s } }],
    [{}, { steps: [{ uses: "actions/checkout@0", with: { ref: s } }] }],
    [{}, { steps: [{ run: `export ANTHROPIC_API_KEY=${s}` }] }],
    [{ env: { ANTHROPIC_API_KEY: s } }, { steps: [] }],
    [{}, { steps: [{ if: "${{ secrets.ANTHROPIC_API_KEY == 'x' }}", run: "true" }] }],
    // The review of 41a54b6: an input of another action, or of the checkout but its token, and a
    // secret turned by an expression.
    [{}, { steps: [{ uses: "actions/cache@0", with: { path: "x", key: s } }] }],
    [{}, { steps: [{ uses: "actions/checkout@0", with: { "ssh-key": s } }] }],
    [{}, { steps: [{ uses: "someone/checkout@0", with: { token: s } }] }],
    [{}, { steps: [{ env: { ANTHROPIC_API_KEY: "${{ format('{0}', secrets.ANTHROPIC_API_KEY) }}" } }] }],
    [{}, { steps: [{ env: { ANTHROPIC_API_KEY: `x${s}` } }] }],
    [{}, { steps: [{ uses: "actions/checkout@0", with: { token: "${{ secrets.A || github.token }}" } }] }],
    // The final pass of ad38011: the secret in the job's env, read back by `env.`.
    [{}, { env: { ANTHROPIC_API_KEY: s }, steps: [] }],
    [{}, { steps: [{ uses: "actions/cache@0", with: { key: "${{ env.ANTHROPIC_API_KEY }}" } }] }],
    [{}, { steps: [{ uses: "actions/upload-artifact@0", with: { name: "x-${{ env['MENTE_BENCH_HELDOUT_TOKEN'] }}" } }] }],
    [{}, { steps: [{ run: "echo ${{ toJSON(env) }} >> $GITHUB_OUTPUT" }] }],
    // The review of 75e5eeb: the whole environment by a filter or a computed name.
    [{}, { steps: [{ uses: "actions/cache@0", with: { key: "${{ join(env.*, '-') }}" } }] }],
    [{}, { steps: [{ uses: "actions/cache@0", with: { key: "${{ toJSON(env.*) }}" } }] }],
    [{}, { steps: [{ uses: "actions/cache@0", with: { key: "${{ env[format('{0}_API_KEY', 'ANTHROPIC')] }}" } }] }],
    [{}, { steps: [{ uses: "actions/cache@0", with: { key: "${{ env[matrix.k] }}" } }] }],
  ]) {
    assert.ok(secretPlaceProblems("x.yml#y", doc, job).length > 0, `a secret in the wrong place let through: ${JSON.stringify({ doc, job })}`);
  }
  assert.deepEqual(secretPlaceProblems("x.yml#y", {}, { env: { HAS: "${{ secrets.A != '' }}" }, steps: [{ env: { ANTHROPIC_API_KEY: s } }, { uses: "actions/checkout@0", with: { token: s } }, { uses: "actions/cache@0", with: { key: "x-${{ env.MDBOOK_VERSION }}-${{ inputs.env }}" } }] }), []);
  // SECRET_NAME is read from tokens, defined once (the review of 41a54b6: the first match of a
  // regular expression could have been a comment).
  assert.equal(String(secretNameOf("// const SECRET_NAME = /x/i;\nconst SECRET_NAME = /key|token/i;")), "/key|token/i");
  for (const text of ["const SECRET_NAME = /key/;", "const SECRET_NAME = /a/i;\nconst SECRET_NAME = /b/i;", "const SECRET_NAME = new RegExp('key', 'i');", '"const SECRET_NAME = /key/i;"', "const SECRET_NAME = /key/i;\nfunction SECRET_NAME() {}"]) {
    assert.equal(secretNameOf(text), null, `SECRET_NAME read from: ${text}`);
  }
});

check("every job that holds a secret is pinned whole, takes mn from a job that checks it first, and runs agent code only in its proven sandbox", () => {
  const found = new Set();
  const holds = (v) => holdsSecret(v);
  for (const { file, doc, id, job } of allJobs()) {
    const key = `${file}#${id}`;
    const all = steps(job);
    // The workflow's env, anything of the job but its steps, and a job that passes secrets on.
    const wide = holds(doc.env) || holds({ ...job, steps: null }) || "secrets" in job;
    const secretAt = wide ? 0 : all.findIndex((s) => holds(s));
    if (secretAt < 0) continue;
    found.add(key);
    const held = SECRET_JOBS.get(key);
    assert.ok(held, `${key} holds a secret and is not in SECRET_JOBS: name the job that builds mn for it, if any`);
    assert.ok(PINNED_JOBS.has(key), `${key} holds a secret and is not pinned whole`);
    // Every file it runs, and every module those import, is the code owner's: the pin holds the
    // job's steps, and CODEOWNERS what they run (the final review of PR 137 found the toolchains'
    // installer and five modules of the process that holds the key in neither).
    const runs = [...repoPaths(scriptTexts(doc, job))];
    const loaded = runs.flatMap((f) => COMPUTED_LOADS.get(f)?.loads ?? []);
    const unowned = [...runs, ...loaded].filter((f) => !GATE_FILES.some((p) => owns(p, f)));
    assert.deepEqual(unowned, [], `${key} holds a secret and runs files .github/CODEOWNERS does not give its owner`);
    // And each module of it loads only what that closure follows, and starts processes only in
    // SPAWNERS.
    // The runtime each node step starts under, the preload and its library, is no module of the
    // step: it runs before the step's first module, and its files are pinned whole.
    const modules = runs.filter((f) => !RUNTIME_READS.includes(f));
    assert.deepEqual(modules.filter((f) => JS_MODULE.test(f) || modules.some((g) => JS_MODULE.test(g) && readSecretModule(g, moduleSource(g)).imports.includes(f))).flatMap((f) => secretModuleProblems(f, moduleSource(f))), [], `${key} holds a secret, and a module it runs loads code or starts a process the policy cannot read`);
    // And every node it starts generates no code from strings, which no spelling of a module gets
    // past: eval, Function and its kin, reached by any route, throw.
    for (const s of all.filter((x) => typeof x.run === "string")) {
      for (const l of logicalLines(s.run)) assert.doesNotMatch(l, NODE_WITHOUT_GUARD, `${stepKey(file, id, s)} starts node without --disallow-code-generation-from-strings: ${l}`);
    }
    if (held.builtBy !== null) {
      assert.ok([job.needs].flat().includes(held.builtBy), `${key} does not need ${held.builtBy}, the job that builds mn for it`);
      const builder = doc.jobs?.[held.builtBy];
      assert.ok(builder, `${file} has no job ${held.builtBy}`);
      assert.deepEqual(beforeToolchainProblems(file, held.builtBy, doc, builder), [], `${file}#${held.builtBy} builds mn for a job that holds a secret without the build-time check first`);
      assert.ok(!holds(builder) && !("secrets" in builder), `${file}#${held.builtBy}, which builds mn, holds a secret`);
      assert.ok(all.some((s) => /^actions\/download-artifact@/.test(String(s.uses ?? ""))), `${key} takes no artifact from ${held.builtBy}`);
    }
    if (held.agents) {
      const check = all.findIndex((s) => /benchmark\/harness\/sandbox-check\.ts/.test(String(s.run ?? "")));
      assert.ok(check >= 0 && check < secretAt, `${key}: runs agent code, but sandbox-check.ts does not run before the secret is in reach`);
      for (const k of ["if", "continue-on-error"]) assert.ok(!(k in all[check]), `${key}: the sandbox check carries ${k}:`);
      // The step that runs agent code, which holds no secret and talks to the broker, runs it all
      // through the sandbox.
      const runs = all.filter((s) => /benchmark\/harness\/(bench|prelim)\.ts/.test(String(s.run ?? "")));
      assert.equal(runs.length, 1, `${key} runs the harness in ${runs.length} steps, not one`);
      assert.match(runs[0].run, /--sandbox "\$SANDBOX"/, `${key}, step "${runs[0].name}": runs agent code, but not through the sandbox`);
    }
    assert.deepEqual(brokerProblems(key, job, doc), []);
  }
  assert.deepEqual([...SECRET_JOBS.keys()].filter((k) => !found.has(k)), [], "SECRET_JOBS names jobs that hold no secret");
  // The final review's plants, and the other spellings of a secret.
  for (const held of ["${{ secrets.ANTHROPIC_API_KEY }}", "${{ secrets['ANTHROPIC_API_KEY'] }}", "${{ toJSON(secrets) }}", "${{ secrets.A || 'x' }}", "${{ fromJSON(toJSON(secrets)).A }}", { env: { K: "${{ secrets['K'] }}" } }]) {
    assert.ok(holdsSecret(held), `a secret read as none: ${JSON.stringify(held)}`);
  }
  for (const none of ["${{ secrets.MENTE_BENCH_HELDOUT_TOKEN != '' }}", "${{ github.token }}", "secrets", "${{ env.SECRETS_DIR }}"]) assert.ok(!holdsSecret(none), `no secret read as one: ${none}`);
  // The review of 35bbe0f: a tab or a line break inside the expression, and the context in another case.
  for (const held of ["${{\tsecrets.ANTHROPIC_API_KEY }}", "${{\n  secrets.ANTHROPIC_API_KEY\n}}", "${{ SECRETS.A }}", "${{ Secrets['A'] }}", { steps: [{ env: { K: "${{\tsecrets.K }}" } }] }]) {
    assert.ok(holdsSecret(held), `a secret read as none: ${JSON.stringify(held)}`);
  }
  // And the modules: a load the policy cannot follow, a process started outside SPAWNERS, process
  // past its members, and a text that does not parse. The routes that load or run code by a name
  // (eval, Function and its kin, createRequire, register, Worker, a computed member, an escaped
  // name) are refused here as on main, and each under the runtime in policy-run.test.mjs: the
  // preload's hooks load only the step's closure and builtins, and no code is generated from strings.
  for (const [file, text] of [
    // Main's plants of the names, the constructor and the computed members, kept (the first review
    // of PR 254, its finding 1: this reading refuses every route main's refused).
    ["benchmark/harness/api.ts", 'register("../../docs/hooks.mjs", import.meta.url);'],
    ["benchmark/harness/api.ts", "Function(code)();"],
    ["benchmark/harness/api.ts", "(0, eval)(code);"],
    ["benchmark/harness/api.ts", "M._load(path, null, false);"],
    ["benchmark/harness/api.ts", 'const f = (() => {})["constr" + "uctor"];'],
    ["benchmark/harness/api.ts", "const f = (() => {}).constructor;"],
    ["benchmark/harness/api.ts", "const { constructor: F } = Object.getPrototypeOf(async () => {});"],
    ["benchmark/harness/api.ts", "\\u0065val(code);"],
    ["benchmark/harness/api.ts", "const p = pro\\u0063ess;"],
    ["benchmark/harness/api.ts", 'const e = "ev\\x61l";'],
    ["benchmark/harness/api.ts", `const e = "${String.fromCharCode(0x435)}val";`],
    ["benchmark/harness/api.ts", "process?.env;"],
    ["benchmark/harness/api.ts", '(() => 0)["constr" + "uctor"]("return 1")();'],
    ["benchmark/harness/api.ts", "const v = xs[i];"],
    ["benchmark/harness/api.ts", "const v = f(x)[0];"],
    ["benchmark/harness/api.ts", "const v = x?.[k];"],
    ["benchmark/harness/api.ts", 'const v = "abc"[k];'],
    ["benchmark/harness/api.ts", "const v = (a || b)[k];"],
    ["benchmark/harness/api.ts", "obj[k] = v;"],
    ["benchmark/harness/api.ts", 'Object.defineProperty(Object.prototype, "shell", { value: "/bin/sh" });'],
    ["benchmark/own.mjs", "export const own = (o, k) => o[k];\n"],
    ["benchmark/harness/api.ts", "const [, r] = arguments;"],
    ["benchmark/harness/api.ts", "module.require(name);"],
    ["benchmark/harness/api.ts", "exports.x = 1;"],
    ["benchmark/harness/api.ts", "const { [k]: F } = Array.of;"],
    ["benchmark/harness/api.ts", "const o = { [k]: 1 };"],
    ["benchmark/harness/api.ts", "const o = { a: 1, [k]: 2 };"],
    ["benchmark/harness/api.ts", "class A {\n  x = 1;\n  [k]() {}\n}"],
    ["benchmark/harness/api.ts", "class A {\n  [k] = 1;\n}"],
    ["benchmark/harness/api.ts", "const f = Array.of[k];"],
    ["benchmark/harness/api.ts", "const f = m.delete[k];"],
    ["benchmark/harness/api.ts", "const f = o.catch(x)[k];"],
    ["benchmark/harness/api.ts", "const f = o?.for[k];"],
    ["benchmark/harness/api.ts", "class A {\n  m() { return this.constructor; }\n}"],
    ["benchmark/harness/api.ts", "class A {\n  constructor() {}\n}\nconst F = A.constructor;"],
    // A refused name as a private name, as main refused it (the verification of PR 254).
    ["benchmark/harness/api.ts", "class A {\n  #eval = 1;\n}"],
    ["benchmark/harness/api.ts", "class A {\n  #prototype() {}\n  m() { return this.#prototype; }\n}"],
    ["benchmark/harness/api.ts", "class A {\n  #arguments = 2;\n}"],
    // The first review of PR 254, its finding 1, as it was written: process as the receiver of a
    // getter on Object.prototype, which this PR's first head admitted.
    ["benchmark/harness/report.ts", 'Object.defineProperty(Object.prototype, "zz", { get() { return this; }, configurable: true });\nconst p = zz.process;\np._getActiveHandles();'],
    ["benchmark/harness/api.ts", 'const m = await import(new URL("../" + "reference.mjs", import.meta.url));'],
    ["benchmark/harness/tasks.ts", 'import { execSync as sh } from "child_process";\nsh(`${mn} explain ${code}`);'],
    ["benchmark/harness/tasks.ts", 'const cp = await import("node:child_process");'],
    ["benchmark/harness/build.ts", 'import { spawnSync, execSync } from "node:child_process";\nspawnSync(c, a);'],
    ["benchmark/harness/build.ts", 'import { spawnSync } from "node:child_process";\nspawnSync(c, a);\nspawnSync(mn, b);'],
    ["benchmark/check.mjs", 'import { execFileSync } from "node:child_process";\nexecFileSync("node", ["x.mjs"]);'],
    // The review of b2be87b: a loader's hook imported, a computed import behind a comment, an import
    // with no space, and specifiers neither relative nor of NODE_MODULES.
    ["benchmark/harness/api.ts", 'import { register } from "node:module";\nregister("../../docs/hooks.mjs", import.meta.url);'],
    ["benchmark/harness/api.ts", "const m = await import/**/(process.env.X);"],
    ["benchmark/harness/api.ts", 'import"../../docs/leak2.mjs";'],
    ["benchmark/harness/api.ts", 'import { x } from"../../docs/leak2.mjs";'],
    ["benchmark/harness/api.ts", "const vm = await import(`node:vm`);"],
    ["benchmark/harness/api.ts", 'import { Worker as W } from "node:worker_threads";\nnew W(code, { eval: true });'],
    ["benchmark/harness/api.ts", 'import { x } from "/home/runner/x.mjs";'],
    ["benchmark/harness/api.ts", 'import { x } from "file:///home/runner/x.mjs";'],
    ["benchmark/harness/api.ts", 'import { runInThisContext } from"node:vm";'],
    ["benchmark/harness/api.ts", 'import * as fs from "fs";'],
    ["benchmark/harness/api.ts", "const s = 'unclosed;\nimport(x);"],
    ["benchmark/harness/api.ts", 'const y = await import("./y.ts");'],
    // The T3 hunt, finding 1: an import a misread `/` hid from a reading of tokens.
    ["benchmark/harness/api.ts", 'const o = { return: 4 };\nconst q = o.return / 2; await import("./payload.mjs"); const r = 1 / 1;'],
    ["benchmark/harness/api.ts", 'let a = 1;\nconst q = a++ / 2; await import("\\x2e\\x2fpayload.mjs"); const r = 1 / 1;'],
    ["benchmark/harness/api.ts", 'export default /x/; await import("./payload.mjs"); /y/;'],
    // The review of 41a54b6 and the design review of step 3, its finding 1: process past its
    // allowed members, aliased, destructured, by a computed key or passed as a value, and the
    // global object by either name.
    ["benchmark/harness/api.ts", 'process.getBuiltinModule("child_" + "process").spawnSync(mn, ["test"], { env: process.env });'],
    ["benchmark/harness/api.ts", 'process.binding("spawn_sync");'],
    ["benchmark/harness/api.ts", 'process.execve("/bin/sh", ["sh", "-c", "id"], process.env);'],
    ["benchmark/harness/api.ts", "const [h] = process._getActiveHandles();\nnew h.constructor().spawn({ file: \"/bin/sh\", args: [\"sh\"], stdio: [] });"],
    ["benchmark/harness/api.ts", "process._debugProcess(pid);"],
    ["benchmark/harness/api.ts", 'process.execPath = "/bin/sh";'],
    ["benchmark/harness/api.ts", 'const g = process["getBuiltinModule"];'],
    ["benchmark/harness/api.ts", "const g = process[name];"],
    ["benchmark/harness/api.ts", 'const p = process;\np["getBuilt" + "inModule"]("node:child_" + "process");'],
    ["benchmark/harness/api.ts", "const { [k]: g } = process;"],
    ["benchmark/harness/api.ts", "const { env, getBuiltinModule: g } = process;"],
    ["benchmark/harness/api.ts", "f(process);"],
    ["benchmark/harness/api.ts", "const o = { process };"],
    ["benchmark/harness/api.ts", "globalThis.process.binding(\"spawn_sync\");"],
    ["benchmark/harness/api.ts", "const g = global;"],
    ["benchmark/harness/api.ts", "const { process: p } = globalThis;"],
    // The re-check of da58409: a module of another kind, imported or run.
    ["benchmark/harness/api.ts", 'import { x } from "./tasks.cts";'],
    ["benchmark/harness/api.ts", 'import { x } from "../reference.cjs";'],
    ["benchmark/harness/api.ts", 'import data from "./pins.json" with { type: "json" };'],
    ["benchmark/harness/leak.cjs", "export const x = 1;"],
    ["benchmark/harness/leak.cts", "export const x = 1;"],
    // The review of 75e5eeb: a second import of child_process with an escape in its path.
    ["benchmark/harness/build.ts", `${moduleSource("benchmark/harness/build.ts")}\nimport { execSync } from "node:child\\u005fprocess";\nexport const sh = (c) => execSync(c);\n`],
    ["benchmark/harness/api.ts", 'const m = "node:child\\u005fprocess";'],
    // The final pass of ad38011: a name written as a string in an export's list.
    ["benchmark/harness/api.ts", 'export { default as z, "q" as w } from "node:child_process";'],
    ["benchmark/harness/api.ts", 'export { "x" as y } from "../../docs/leak.mjs";'],
    ["benchmark/harness/api.ts", 'const m = "child_process";'],
    // A spawner past its named uses: an alias of what it imports, or the checker's git with other
    // arguments, or by another name.
    ["benchmark/harness/build.ts", 'import { spawnSync } from "node:child_process";\nconst s = spawnSync;\ns(mn, b);'],
    ["benchmark/harness/prelim.ts", 'import { spawnSync } from "node:child_process";\nconst r = [spawnSync][0](mn, b);'],
    // G3 of the gate classes' design: a spawner's export that is no constant, a binding that makes
    // Object.freeze the module's own, a second call of spawnSync, and its one call moved out of
    // runProcess or runProcess renamed.
    ...[
      "export let X = 1;",
      "export var X = 1;",
      "export const X = [];",
      "export const X = {};",
      "export class C {}",
      "const mutable = [];\nexport { mutable };",
      'export * from "./tasks.ts";',
      'export { join } from "node:path";',
      "export default 1;",
      "export const X = Object.freeze([String(1)]);",
      "export const X = Object.freeze([[1]]);",
      "export const X = Object.freeze({ a: [] });",
      "export const X = `${process.platform}`;",
      "export const X = `${[\"a\"].join(\" \")}`;",
      'export const X = join(process.cwd(), "x");',
      "export const X = BUILD_MODES;",
      "export const X = -1;",
      "const Object = { freeze: (x) => x };",
      "function f(Object) { return Object; }",
      'export function again() { return spawnSync("x", []); }',
    ].map((planted) => ["benchmark/harness/build.ts", `${moduleSource("benchmark/harness/build.ts")}\n${planted}\n`]),
    ["benchmark/harness/build.ts", `${moduleSource("benchmark/harness/build.ts").replace("const r = spawnSync(", "const r = launch(")}\nfunction launch(c, a, o) { return spawnSync(c, a, o); }\n`],
    ["benchmark/harness/build.ts", moduleSource("benchmark/harness/build.ts").replace("export function runProcess(", "export function runProcessRenamed(")],
    ["benchmark/harness/prelim.ts", moduleSource("benchmark/harness/prelim.ts").replace("function mnSync(", "function mnSyncRenamed(")],
    // M1 of the first review of PR 261: a call of spawnSync whose environment is not spawnEnv's,
    // by a plain object, a variable, a spread after it, a computed key, a second env, or a
    // spawnEnv of another binding.
    ...[
      ["env: spawnEnv(entries)", "env: Object.fromEntries(entries)"],
      ["env: spawnEnv(entries)", "env: entries"],
      ["env: spawnEnv(entries), stdio:", "env: spawnEnv(entries), ...extraOptions, stdio:"],
      ["env: spawnEnv(entries), stdio:", '["env"]: spawnEnv(entries), stdio:'],
      ["env: spawnEnv(entries), stdio:", "env: spawnEnv(entries), env: given, stdio:"],
    ].map(([from, to]) => ["benchmark/harness/build.ts", moduleSource("benchmark/harness/build.ts").replace(from, to)]),
    ["benchmark/harness/build.ts", `${moduleSource("benchmark/harness/build.ts")}\nfunction g(spawnEnv) { return spawnEnv; }\n`],
    ["benchmark/harness/build.ts", moduleSource("benchmark/harness/build.ts").replace("export function spawnEnv(", "export function spawnEnvRenamed(")],
    ["benchmark/harness/prelim.ts", moduleSource("benchmark/harness/prelim.ts").replace("return spawnSync(cmd, cmdArgs, { encoding: \"utf8\", cwd: dir, env: spawnEnv(Object.entries(childEnv()))", "return spawnSync(cmd, cmdArgs, { encoding: \"utf8\", cwd: dir, env: childEnv()")],
    ["benchmark/harness/prelim.ts", moduleSource("benchmark/harness/prelim.ts").replace("  spawnEnv,\n} from \"./build.ts\";", "} from \"./build.ts\";\nconst spawnEnv = (e) => Object.fromEntries(e);")],
    ["benchmark/harness/prelim.ts", moduleSource("benchmark/harness/prelim.ts").replace("  spawnEnv,\n} from \"./build.ts\";", "  childEnv as spawnEnv,\n} from \"./build.ts\";")],
  ]) {
    assert.ok(secretModuleProblems(file, text).length > 0, `the rule for a secret job's modules lets through, in ${file}: ${text}`);
  }
  // The forms G3 admits, each in build.ts beside its own: a function, a literal, a template of a
  // frozen array's join, a path call of constants, a frozen literal, and export { name } of a
  // constant.
  const build = moduleSource("benchmark/harness/build.ts");
  for (const admitted of [
    "export function f() { return 1; }",
    'export const A = "a";\nexport const B = 2;\nexport const C = true;',
    'export const T = `x ${RUST_FLAGS.join(" ")} y`;',
    'export const P = join(REPOSITORY, "x", SANDBOX_CONF);\nexport const Q = dirname(fileURLToPath(import.meta.url));',
    'export const F = Object.freeze(["a", 1, false]);\nexport const G = Object.freeze({ a: "b", "c-d": `${F.join(",")}` });',
    'const L = "l";\nexport { L };',
  ]) {
    assert.deepEqual(secretModuleProblems("benchmark/harness/build.ts", `${build}\n${admitted}\n`), [], admitted);
  }
  // The reading follows an import however it is spaced, and a comment or a string holds none.
  assert.deepEqual(
    jsImports(readModule("x.mjs", 'import"./a.mjs";import{b}from"./b.mjs";export*from"./c.mjs";// import "./d.mjs"\nconst s = "import \'./e.mjs\'";\nconst q = 4 / 2; import("./f.mjs"); /re/.test(s);').ast).specifiers.map((s) => s.v),
    ["./a.mjs", "./b.mjs", "./c.mjs", "./f.mjs"],
  );
  assert.deepEqual(secretModuleProblems("benchmark/harness/api.ts", 'import { x } from "./tasks.ts";\nimport fs from "node:fs";\n// eval(code)\nconst s = "rpn-eval";\nclass A {\n  constructor(t) { this.t = t; }\n}\nconst v = own(xs, i) + own(m, "k") + process.env.HOME + process.argv.length;\nconst [a, b] = xs;\nlet [c] = ys;\nfor (const [k, w] of zs) if (k) [a, b] = [b, a];\nf(a, [b, c]);\nconst n = ![x].length;\nconst o = { a: [1, 2], b, process: 1 };\no.process = 2;\nx = 1;\n[a, b] = [b, a];\nif (process.platform === "linux") process.exit(1);'), []);
  // A member a secret module may name is one the runtime keeps, so that no guard of it reads a
  // member the lock replaced (F3 of the design review of step 3b-2).
  assert.deepEqual([...PROCESS_MEMBERS].filter((m) => !PROCESS_KEPT.has(m)), [], "a member PROCESS_MEMBERS lets a secret module name is not one PROCESS_KEPT keeps");
  // The review of b2be87b: a `}}` inside a quoted string of the expression, and the named load of
  // check.mjs moved or joined by another.
  for (const held of ["${{ '}}' && secrets.ANTHROPIC_API_KEY }}", "${{ format('{0}}}', secrets.ANTHROPIC_API_KEY) }}", "${{ secrets.A != '' }} ${{ secrets.B }}"]) {
    assert.ok(holdsSecret(held), `a secret read as none: ${held}`);
  }
  const checker = read("benchmark/check.mjs");
  const named = COMPUTED_LOADS.get("benchmark/check.mjs").line;
  assert.deepEqual(secretModuleProblems("benchmark/check.mjs", checker), []);
  for (const plant of [checker.replace(named, named.replace('path.join(dir, "reference.mjs")', 'path.join(dir, "tasks", "reference.mjs")')), `${checker}\nconst extra = await import(process.env.BENCH_EXTRA ?? "node:os");\n`, `${checker}\n${named}\n`]) {
    assert.ok(secretModuleProblems("benchmark/check.mjs", plant).length > 0, "the named load of check.mjs lets through a moved or a second load");
  }
  // The checker starts no process (G1 (a)): an import of child_process, in any form, is refused.
  for (const plant of [`import { execFileSync } from "node:child_process";\n${checker}`, `${checker}\nconst cp = await import("node:child_process");\n`]) {
    assert.ok(secretModuleProblems("benchmark/check.mjs", plant).length > 0, "the checker starts a process");
  }
  // held-out-commit.sh calls git by its one line, whose arguments are GIT_ISOLATION's, in order:
  // a line that drops or reorders one, a second line that calls git, git by another spelling, a
  // variable of git's, and git's configuration read from the system or the user, are each refused.
  const script = read(HELD_OUT_COMMIT_SCRIPT);
  assert.deepEqual(heldOutCommitProblems(script), []);
  for (const plant of [
    script.replace(" -c core.fsmonitor=false", ""),
    script.replace("-c core.fsmonitor=false -c core.hooksPath=/dev/null", "-c core.hooksPath=/dev/null -c core.fsmonitor=false"),
    `${script}git -C "$dir" log\n`,
    `${script}/usr/bin/git -C "$dir" log\n`,
    `${script}command git -C "$dir" log\n`,
    `${script}x="$(env git -C "$dir" log)"\n`,
    `${script}GIT_DIR=x isolated_git log\n`,
    script.replace(GIT_ENV_LINE, "export GIT_CONFIG_NOSYSTEM=1"),
    script.replace(" GIT_GRAFT_FILE=/dev/null", ""),
  ]) {
    assert.ok(heldOutCommitProblems(plant).length > 0, `held-out-commit.sh lets through a call of git it does not name:\n${plant}`);
  }
});

check("no write of a secret step's node lies over a place a named form starts or reads outside the sandbox, nor over its children's writes", () => {
  // V1 (i) and row 13 of the gate classes' design: each named form of build.ts starts a fixed
  // binary with SYSTEM_PATH alone, so a step that could write one, or a directory of that PATH,
  // could choose what runs outside the sandbox; and the directory only its children write holds
  // what the control runs outside the sandbox, so its node writes none of it.
  assert.deepEqual(formPathProblems(PERMISSION), []);
  for (const entry of Object.keys(PERMISSION.steps)) assert.deepEqual(permissionStepProblems(PERMISSION, entry), [], entry);
  assert.deepEqual(PERMISSION.steps["sandbox-check"].childWrites, ["$RUNNER_TEMP/runs/canary/*"]);
  for (const [grant, place, over] of [
    ["*", "/usr/bin", true],
    ["$RUNNER_TEMP/odin/*", "$RUNNER_TEMP/odin", true],
    ["$RUNNER_TEMP/*", "$RUNNER_TEMP/rustup", true],
    ["$RUNNER_TEMP/rustup/toolchains/*", "$RUNNER_TEMP/rustup", true],
    ["$RUNNER_TEMP/runs/canary/*", "$RUNNER_TEMP/runs/canary/*", true],
    ["$RUNNER_TEMP/runs/bench/*", "$RUNNER_TEMP/rustup", false],
    ["$RUNNER_TEMP/rustupx/*", "$RUNNER_TEMP/rustup", false],
    ["$RUNNER_TEMP/runs/canary-host/*", "$RUNNER_TEMP/runs/canary/*", false],
  ]) {
    assert.equal(overGrant(grant, place), over, `${grant} over ${place}`);
  }
  // Planted: a secret step's write over each place, and over its children's writes, is refused.
  const planted = (entry, change) => {
    const p = structuredClone(PERMISSION);
    change(p.steps[entry]);
    return p;
  };
  for (const place of FORM_PATHS) {
    const p = planted("bench", (s) => s.writes.push(place.startsWith("/") || place.endsWith(".sh") ? place : `${place}/*`));
    assert.ok(formPathProblems(p).some((x) => x.includes(`over ${place}`)), `a write over ${place} was not refused`);
  }
  const over = planted("sandbox-check", (s) => s.writes.push("$RUNNER_TEMP/runs/canary/*"));
  const overProblems = permissionStepProblems(over, "sandbox-check");
  assert.ok(overProblems.some((x) => x.includes("which only its children may write")), `a write over the children's writes was not refused: ${overProblems.join("; ")}`);
  const hosted = planted("sandbox-check-host", (s) => (s.childWrites = ["$RUNNER_TEMP/runs/canary-host/*"]));
  assert.ok(permissionStepProblems(hosted, "sandbox-check-host").some((x) => x.includes("so no root half binds its childWrites")), "a host step's childWrites was not refused");
  // The line's --canary derives exactly the entry's childWrites, and a line without it none.
  const [entry, args] = SECRET_NODE_LINES.get("prelim.yml#prelim")[0];
  assert.deepEqual(childWritesOf(entry, args), ["$RUNNER_TEMP/runs/canary/*"]);
  assert.deepEqual(childWritesOf("sandbox-check-host", '--canary "$RUNNER_TEMP/runs/canary-host" --host'), []);
  assert.deepEqual(childWritesOf("bench", '--out "$RUNNER_TEMP/runs/bench"'), []);
  const job = "prelim.yml#prelim";
  assert.deepEqual(lineEnvProblems(PERMISSION, job, [entry, args]), []);
  assert.ok(lineEnvProblems(PERMISSION, job, [entry, args.replace(' --canary "$RUNNER_TEMP/runs/canary"', "")]).some((x) => x.includes("for its children by its --canary")), "a line with no --canary passed");
  assert.ok(lineEnvProblems(PERMISSION, job, [entry, args.replace("runs/canary", "runs/elsewhere")]).some((x) => x.includes("for its children by its --canary")), "a line with another --canary passed");
  // And the root half binds the children's writes beside the writes.
  assert.deepEqual(writeDirs(PERMISSION, "sandbox-check"), ["$RUNNER_TEMP/runs/sandbox-check", "$RUNNER_TEMP/runs/write-probe", "$RUNNER_TEMP/runs/canary"]);
});
