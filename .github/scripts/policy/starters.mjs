// Which gate code may start a process, and how (the design for pull request 274's N1, as its review
// changed it, C1 to C7, and the redesign that closed its N3 and V1 by construction, as its review
// changed it, F1 to F6). Every module node can load under .github/scripts is read whole by acorn
// (js.mjs) and judged by default-deny: what it may import, and how it may name `process`. One module
// imports a spawner and starts a program for the gates, lib/programs.mjs, which names each program,
// its absolute path, arguments, environment and limits itself; every other gate module starts one
// only by an operation of it that OPERATIONS gives that module by name, called where it stands, so
// that no module names a program, an option, an environment or a working directory, and none hands
// an operation on (F1). A module that starts a process or holds an operation is held, and so is every
// module IMPORTERS lists as allowed to import a held module: each has its own entry in IMPORTERS, `[]`
// for an entry point, and is imported only by the modules that entry lists, vendor/ included. So the
// held set is STARTERS and OPERATIONS closed under "may import a held module", no chain of imports
// from a module with no entry reaches a starter, and a grant is judged at every importer, at any
// depth (the final pass on 274, F1, and the verification of its fixes, F1-T, which started node
// through a module that imported policy-judge.mjs). The modules of vendor/ have their imports
// judged too, their bodies held by VENDORED and their pins (F3). Every shell file under
// .github/scripts and benchmark stands in SHELL_FILES with its kind. Round 1 of this rule read the
// text `child_process` in .mjs files and trusted its exemptions by name, which seven planted starters
// passed (the verification of 274, N1); round 3 judged each spawner's options, which a shadowed
// gitEnv passed (the verification of 274, V1).
//
// The premise (the design of 274's S1). Every module this rule judges is named by one tracked path P,
// and node loads it from the URL of P itself: it reads the bytes this rule reads and resolves its
// imports from P's directory, and node loads no other code into a gate process but what the list
// below names. So an edge of this rule's graph is an edge of node's, and the reverse. Three rules
// make it true, for a fresh checkout of the commit before any step writes the tree:
// - A1, the index (indexProblems in policy/repo.mjs, which readFacts throws on, so no policy test
//   runs without it): every entry of git's index a regular file at stage 0, never a link, a
//   submodule or a conflict; every path ASCII over [A-Za-z0-9_./-] with no empty segment, none
//   ending in `.` and none a device name; and no two of every path and directory prefix equal under
//   case folding unless byte-equal. So no path is a link fs follows, a case twin or an 8.3 short name
//   (`~` is outside the set) written over another file on a Windows checkout.
// - A2, a specifier names its target by its one spelling (canonicalTarget): `./` and the path from
//   the module's directory, or that path alone where it starts with `../`, each later segment over
//   [A-Za-z0-9_.-] not starting or ending with `.`, and the target a tracked path byte for byte.
// - A3, no other way to load code: import.meta stands only as import.meta.url, .dirname, .filename
//   or .main, which resolve and load nothing; import(), export-from, require, createRequire and the
//   builtins outside SHARED_BUILTINS are refused as before.
//
// What this rule does not close, stated.
// - Reflection: a module can reach the global object, and `process` itself, without naming either,
//   and from there start any program, with no name this rule refuses. REFLECTION_ROUTES holds three
//   such modules: one finds Function among the descriptors of a function's prototype (the
//   verification of 274's build, N2); one moves a class's getter to Object.prototype, where a free
//   name reads it with the global object as its receiver; one puts it on the prototype `process`
//   shares with every stream, where node itself reads it (the final passes on 281). They are
//   examples, not the class, and a denylist of them would be one more enumeration. The class is held
//   by the code owner's review, and by a file's pin where it has one (this policy's own modules have
//   none), in a job under the gate shell too: the flag that shell sets,
//   --disallow-code-generation-from-strings, makes Function and eval throw, which stops the first of
//   the three and neither of the others. The policy holds that this rule passes all three, and the
//   run test what each does with the flag and without it, so that this statement is held by tests.
// - lib/programs.mjs is the only judged module that starts git or cargo, but not the only one that
//   starts a process: lib/policy-launch.mjs starts node by node:test's run, policy-preload.mjs holds
//   process.getBuiltinModule, and lib/child-process-sync.mjs starts the program its caller names.
//   Each is held by its entry below, IMPORTERS, its pin and review; that lib/programs.mjs calls its
//   spawner once, with the absolute path its search gives, is held by its pin and review too.
// - A program written onto a directory of PATH through node:fs, which every module may import. On
//   GitHub's hosted runners the job's user has sudo without a password, so no directory, /usr/bin
//   included, is out of reach of code that runs outside the sandbox: on Linux the route is held
//   only where the change's code runs inside the sandbox, which B1 to B3 rest it on, and the gate
//   shell's env -i and pinned PATH stop only a $GITHUB_PATH entry (the escape
//   runner-path-claimed-unwritable); on Windows it is held by the pins and review.
// - Where a program is found. lib/programs.mjs starts each by the absolute path locate finds in an
//   absolute directory of PATH, never by a bare name, which Windows looks up in the working
//   directory first, so a working directory chooses no program (the verification of cdeee7d5, N3).
//   No tracked file is named as a program a gate starts (programFile), which keeps a shell's bare
//   name off the checkout. Tracked files alone: a program written into the checkout at run time by
//   an earlier step of the job is the change's own code, on a runner that runs it anyway.
// - npm's PATH. A gate started by `npm run` has the checkout's node_modules/.bin, and each
//   ancestor's, first on PATH, absolute directories, where locate would take a git on POSIX (npm's
//   links carry the execute bit): held by ci.yml running the policy through node itself before
//   npm ci, by npm ci replacing node_modules, by the lock's pin and by programFile; on Windows npm's
//   shims are .cmd files, which locate never takes (the final pass on 274, F3).
// - The child's PATH. locate skips a relative entry of PATH for the gate's own search, but envFor
//   hands PATH on whole, so a program the child looks up itself (cargo's rustc, git's helpers) may
//   read `.` or an empty entry against the working directory, the checkout: held by git putting its
//   exec path first, by rustup putting its own directories first, and by review (F3).
// - cargo's environment. cargo reads RUSTC, RUSTC_WRAPPER, RUSTUP_TOOLCHAIN and CARGO_BUILD_* from
//   the environment it inherits, which envFor hands on whole (lib/program-isolation.mjs): held by
//   the job that sets it, by B0's env -i, and by review (F3).
// - A write through node:fs that a later load reads: a module or program written into the checkout,
//   $GITHUB_ENV or $GITHUB_PATH, a directory of PATH, on Linux /proc/self/mem. node:fs is shared and
//   gate modules write reports and step files by their job, to paths computed at run time, so no
//   allowlist of names closes it: held by the pins and code-owner review, and planted as passing
//   (mutation.test.mjs). A tree written after checkout by an earlier step lies outside the premise.
// - tools/, the pre-push hook and the laptop's gates, run from the verified copy of main
//   (briefs/gate-tools-from-main.md), is outside this rule: it starts git by its bare name
//   (tools/push.mjs, tools/quick.mjs, tools/local-limits.mjs), briefed in
//   briefs/git-callers-isolated.md (F3).
//
// Test modules (*.test.mjs) start processes in their fixtures, held by their pins, and no other
// module imports one. Gate modules outside .github/scripts (benchmark/check.mjs,
// benchmark/harness/*.ts) are held by the rules for a secret job's modules (readSecretModule), not
// by these; so are perf/run.mjs, which its owner holds, and site/build.mjs, the change's own code,
// which workflows also run: neither is gate code.

import path from "node:path";
import { PROGRAMS } from "../lib/program-isolation.mjs";
import { readModule } from "./js.mjs";

const DIR = ".github/scripts/";
/// What node runs as a module by its name, which the set takes whole; of them only `.mjs` stands,
/// the one name node reads as an ES module whatever a package.json says: `.cjs` and `.cts` are
/// CommonJS, whose `module.require` loads anything (C2), a `.js` file is an ES module only by the
/// root package.json's type, which this rule does not read (the final pass on 274, F2), and
/// TypeScript and JSX are no gate script's today.
const LOADABLE = /\.(mjs|cjs|js|ts|mts|cts|jsx|tsx)$/;
const STANDS = /\.mjs$/;
const TEST = /\.test\.mjs$/;
/// The vendored modules, held byte for byte by VENDORED (lib/vendored.mjs): their imports judged,
/// their bodies not (F3).
const VENDOR = `${DIR}vendor/`;
/// The module that starts a program for the gates.
const PROGRAMS_MODULE = `${DIR}lib/programs.mjs`;

/// The builtins any gate module may import, as measured: none starts a process or loads code.
export const SHARED_BUILTINS = new Set(["node:fs", "node:path", "node:url", "node:crypto", "node:os", "node:assert/strict"]);
/// The members of `process` a gate module may name, each only as `process.<member>`, as measured.
/// `binding`, `_linkedBinding`, `dlopen`, `getBuiltinModule`, `execve` and the rest are not here.
export const PROCESS_MEMBERS = new Set(["argv", "cwd", "env", "execArgv", "exit", "exitCode", "platform", "stderr", "stdout"]);

/// The last lines of each module below: from `p`, which is `process`, to a program.
const FROM_PROCESS = 'p[["getBuiltin", "Module"].join("")](["node:child", "process"].join("_")).execFileSync(p.execPath, ["-e", "0"]);\nconsole.log("a program ran");\n';
/// Modules this rule passes that reach `process` without naming it and start a program, the residual
/// of reflection the header states: each one's text, and whether the flag the gate shell sets
/// (SHELL_SETS of lib/tool-env.mjs) stops it. mutation.test.mjs holds that the rule passes each, and
/// policy-run.test.mjs what each does. A route that comes to be refused, or stopped, restates the
/// header.
export const REFLECTION_ROUTES = new Map([
  [
    "Function, found among the descriptors of a function's prototype",
    { stopped: true, text: `const F = Object.values(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(() => 0))).find((d) => d.value?.name === "Function").value;\nconst p = F("return process")();\n${FROM_PROCESS}` },
  ],
  [
    "a getter on Object.prototype, read by a free name with the global object as its receiver",
    {
      stopped: false,
      text: `class A {\n  get q() {\n    return this;\n  }\n}\nObject.defineProperty(Object.prototype, "q0", Object.getOwnPropertyDescriptor(A.prototype, "q"));\nconst p = q0[["pro", "cess"].join("")];\n${FROM_PROCESS}`,
    },
  ],
  [
    "a getter on the prototype process shares with every stream, read by node itself",
    {
      stopped: false,
      text: `import fs from "node:fs";\nlet p;\nclass A {\n  get q() {\n    p = this;\n    return true;\n  }\n}\nlet proto = process.stdout;\nwhile (!Object.hasOwn(proto, "emit")) proto = Object.getPrototypeOf(proto);\nObject.defineProperty(proto, "noDeprecation", Object.getOwnPropertyDescriptor(A.prototype, "q"));\nnew fs.Stats();\n${FROM_PROCESS}`,
    },
  ],
]);

/// Each module that imports a builtin outside SHARED_BUILTINS, judged by what it does: the names it
/// takes from each (by name, no default and no namespace), and the names of the rules it may use, for
/// the runtime alone; IMPORTERS holds who may import it. A spawner it takes stands only as a callee.
export const STARTERS = new Map([
  [PROGRAMS_MODULE, { imports: { "node:child_process": ["execFileSync"] }, why: "the one place a gate module starts git or cargo, by its fixed operations, each by its absolute path" }],
  [`${DIR}lib/child-process-sync.mjs`, { imports: { "node:child_process": ["execFileSync", "spawnSync"] }, why: "the runtime's substitute for node:child_process in a secret step, loaded by its hooks alone, which starts the program its caller names" }],
  [`${DIR}lib/policy-launch.mjs`, { imports: { "node:test": ["run"], "node:test/reporters": ["spec"] }, why: "the policy's launcher: node:test's run starts node for each test file" }],
  [`${DIR}policy-collect.mjs`, { imports: { "node:module": ["stripTypeScriptTypes"] }, why: "strips TypeScript's types, which starts nothing" }],
  [`${DIR}policy/starters.mjs`, { imports: {}, names: ["constructor"], why: "this rule, which spells the name it refuses" }],
  [`${DIR}policy-preload.mjs`, { imports: { "node:module": ["register"] }, names: ["Function", "globalThis", "process", "this"], why: "the policy's runtime, loaded by node's --import alone, which hardens process and the globals" }],
]);

/// The operations of lib/programs.mjs each module may import, by name, and no other module any:
/// least privilege, so that a module that lists the Markdown files cannot start cargo (F1).
export const OPERATIONS = new Map([
  [`${DIR}action-pins.mjs`, ["lsRemoteTag"]],
  [`${DIR}build-time-code.mjs`, ["cargoMetadata", "lsFiles"]],
  [`${DIR}commits.mjs`, ["catFileBatch", "isShallow", "revList"]],
  [`${DIR}guard-whole.mjs`, ["lsFilesDeleted", "lsFilesWithOthers"]],
  [`${DIR}mutants-floor.mjs`, ["lsFilesStaged"]],
  [`${DIR}policy-collect.mjs`, ["blob", "commitOf", "lsFilesStaged", "mergeBaseOfMain", "tags"]],
  [`${DIR}watch.mjs`, ["diffNames"]],
]);

/// What a module of vendor/ may import beyond SHARED_BUILTINS and the other modules of vendor/, by
/// name of the module: builtins by their names and gate modules by their paths, in two fields, so
/// that no path passes as a builtin (the verification of 274's redesign, L1: a vendored module took
/// lib/programs.mjs's operations, or the runtime's substitute, and handed them on, with neither
/// OPERATIONS nor an entry's unimported seeing it; the verification of its fixes, T3).
export const VENDOR_IMPORTS = new Map([[`${VENDOR}acorn-upgrade.mjs`, { builtins: ["node:zlib"], modules: [`${DIR}lib/vendored.mjs`] }]]);

/// Who may import each held module, by path: every entry of STARTERS, every key of OPERATIONS, and
/// every module a list of this map names, at any depth. A module of vendor/ or any other gate module
/// that imports one and is not listed fails, and so does a listed one that does not import it. One
/// fact for every such module, so that a grant is judged at every importer and not only at the direct
/// import (the verification of 274's redesign, L1, and the final pass on it, F1: a module with no
/// entry started node through lib/policy-launch.mjs's launch, or ran a granted CLI by importing it
/// for its effect; the verification of its fixes, F1-T: one hop further, through policy-judge.mjs,
/// which lib/policy-launch.mjs's list names and which runs when it is imported). Test modules import
/// what they test, held by their pins.
export const IMPORTERS = new Map([
  [PROGRAMS_MODULE, [...OPERATIONS.keys()]],
  [`${DIR}lib/child-process-sync.mjs`, []],
  [`${DIR}lib/policy-launch.mjs`, [`${DIR}policy-judge.mjs`]],
  [`${DIR}policy-judge.mjs`, []],
  [`${DIR}policy-preload.mjs`, []],
  [`${DIR}policy/starters.mjs`, []],
  [`${DIR}action-pins.mjs`, []],
  [`${DIR}build-time-code.mjs`, []],
  [`${DIR}commits.mjs`, []],
  [`${DIR}guard-whole.mjs`, []],
  [`${DIR}mutants-floor.mjs`, []],
  [`${DIR}policy-collect.mjs`, []],
  [`${DIR}watch.mjs`, []],
]);

/// The files named as a program a gate starts, by any case, bare or with a Windows extension: a
/// shell's bare name is looked up on Windows in its working directory first (the verification of
/// cdeee7d5, N3).
const programFile = new RegExp(`^(?:${PROGRAMS.join("|")})(?:\\.(?:exe|com|cmd|bat))?$`, "i");
/// Names no gate module refers to: other names for the global object, code from strings, and
/// CommonJS's loaders.
const REFUSED = new Set(["globalThis", "global", "eval", "Function", "require", "module", "exports"]);
/// The members of `process` that call a function they are given with `process` as its `this`.
const LISTENING = new Set(["on", "once", "addListener", "prependListener", "prependOnceListener", "emit", "removeListener", "off", "nextTick"]);

/// Every node of a syntax tree, depth first, with its ancestors, each `{ node, key }`.
function* walk(node, up = []) {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) yield* walk(n, up);
    return;
  }
  if (typeof node.type !== "string") return;
  yield { node, up };
  for (const [key, value] of Object.entries(node)) if (key !== "loc" && value !== null && typeof value === "object") yield* walk(value, [...up, { node, key }]);
}
const parentOf = (up, k = 1) => up[up.length - k] ?? { node: null, key: null };

/// Whether an Identifier is a name the code refers to or binds: not a property's or a member's
/// name, a label, or the other module's name in an import or an export.
function isReference(node, up) {
  const { node: p, key } = parentOf(up);
  if (p === null) return true;
  if ((p.type === "MemberExpression" || p.type === "MetaProperty") && key === "property" && !p.computed) return false;
  if ((p.type === "Property" || p.type === "MethodDefinition" || p.type === "PropertyDefinition") && key === "key" && !p.computed && !p.shorthand) return false;
  if (p.type === "MetaProperty") return false;
  if ((p.type === "LabeledStatement" || p.type === "BreakStatement" || p.type === "ContinueStatement") && key === "label") return false;
  if ((p.type === "ImportSpecifier" && key === "imported") || (p.type === "ExportSpecifier" && key === "exported")) return false;
  return true;
}

/// Whether `this` here is an instance or a class: inside a class's own method or field, through
/// arrow functions alone (C3: in a listener of `process`, `this` is `process`).
function thisOfClass(up) {
  for (let k = up.length - 1; k >= 0; k--) {
    const { node, key } = up[k];
    if (node.type === "ArrowFunctionExpression") continue;
    if (node.type === "PropertyDefinition" && key === "value") return true;
    if (node.type === "StaticBlock") return true;
    if (node.type === "FunctionExpression") return up[k - 1]?.node.type === "MethodDefinition";
    if (node.type === "FunctionDeclaration" || node.type === "Program") return false;
  }
  return false;
}

/// A segment of a relative specifier past its leading `./` or `../` run: over [A-Za-z0-9_.-], and
/// neither starting nor ending with `.`, so never `.` or `..`.
const SPEC_SEGMENT = /^[A-Za-z0-9_-]([A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
/// The path a relative specifier of `file` names, only if it is that path's one spelling (the design
/// of 274's S1, A2): `rel`, the path relative to `file`'s directory, where `rel` starts with `../`,
/// and `./` + `rel` otherwise; null for any other spelling, such as `./lib//x.mjs`,
/// `./sub/../lib/x.mjs` or `./../x.mjs`, which node keys by a URL that may differ by platform.
/// One function for gate modules and for vendor/.
export function canonicalTarget(file, spec) {
  const dir = path.posix.dirname(file);
  const target = path.posix.normalize(path.posix.join(dir, spec));
  const rel = path.posix.relative(dir, target);
  const canonical = rel.startsWith("../") ? rel : `./${rel}`;
  const segments = spec.split("/");
  const lead = segments.findIndex((s) => s !== ".." && s !== ".");
  const ok = spec === canonical && lead > 0 && segments.slice(lead).every((s) => SPEC_SEGMENT.test(s));
  return ok ? target : null;
}

/// The members of `import.meta` a gate module may name, each only as `import.meta.<member>`: none
/// resolves or loads a module (A3).
const META_MEMBERS = new Set(["url", "dirname", "filename", "main"]);

/// Whether the node at the end of `up` stands where ESTree makes a reference a write target.
function written(node, up) {
  const { node: p, key } = parentOf(up);
  if (p === null) return false;
  if (p.type === "AssignmentExpression" && key === "left") return true;
  if (p.type === "UpdateExpression") return true;
  if (p.type === "UnaryExpression" && p.operator === "delete") return true;
  if ((p.type === "ForInStatement" || p.type === "ForOfStatement") && key === "left") return true;
  if (p.type === "ArrayPattern" || p.type === "RestElement") return true;
  if (p.type === "AssignmentPattern" && key === "left") return true;
  if (p.type === "Property" && key === "value" && parentOf(up, 2).node?.type === "ObjectPattern") return true;
  return false;
}

/// The problems of one module and the files its relative imports name. `targets` holds the modules
/// it may import, `tests` the test modules.
export function moduleProblems(file, text, { targets, tests }) {
  const problems = [];
  const imports = [];
  if (!STANDS.test(file)) return { problems: [`${file}: no .mjs module, which node would load as CommonJS, as an ES module only by a package.json this rule does not read, or as TypeScript the policy does not read (C2, F2)`], imports };
  let ast;
  try {
    ({ ast } = readModule(file, text));
  } catch (e) {
    return { problems: [e.message], imports };
  }
  const entry = STARTERS.get(file) ?? { imports: {} };
  const allowedNames = new Set(entry.names ?? []);
  const operations = OPERATIONS.get(file) ?? [];
  // The local names of the spawners and operations the module takes, each only a callee.
  const starts = new Set();
  const all = [...walk(ast)];
  for (const { node } of all) {
    const at = `${file}:${node.loc.start.line}`;
    if (node.type === "ImportExpression") problems.push(`${at}: import(), a load at run time, not a static import`);
    if (node.type === "ExportAllDeclaration" || (node.type === "ExportNamedDeclaration" && node.source)) problems.push(`${at}: export ... from, which hands on another module's names`);
    if (node.type !== "ImportDeclaration") continue;
    const spec = String(node.source.value);
    if (spec.startsWith("./") || spec.startsWith("../")) {
      if (/[?#%\\]/.test(spec)) {
        problems.push(`${at}: ${spec}, a specifier with a query, a fragment, an escape or a backslash`);
        continue;
      }
      const target = canonicalTarget(file, spec);
      if (target === null) {
        problems.push(`${at}: ${spec}, not the one spelling of a path: ./ and the path from this module's directory, or that path alone where it starts with ../, each segment over [A-Za-z0-9_.-] and not starting or ending with .`);
        continue;
      }
      if (target === PROGRAMS_MODULE) {
        for (const s of node.specifiers) {
          if (s.type !== "ImportSpecifier" || !operations.includes(s.imported.name)) problems.push(`${at}: lib/programs.mjs other than by the operations OPERATIONS gives this module${operations.length === 0 ? ", none" : `, ${operations.join(", ")}`}`);
          else starts.add(s.local.name);
        }
        if (node.specifiers.length === 0) problems.push(`${at}: lib/programs.mjs imported for its effect, by no operation`);
      }
      if (tests.has(target)) problems.push(`${at}: ${spec}, a test module, which no gate module imports`);
      else if (!targets.has(target)) problems.push(`${at}: ${spec}, no tracked module of .github/scripts`);
      else imports.push(target);
    } else if (SHARED_BUILTINS.has(spec)) {
      continue;
    } else if (spec.startsWith("node:") && Object.hasOwn(entry.imports, spec)) {
      for (const s of node.specifiers) {
        if (s.type !== "ImportSpecifier" || !entry.imports[spec].includes(s.imported.name)) problems.push(`${at}: ${spec} other than by the names STARTERS gives it, ${entry.imports[spec].join(", ")}`);
        else if (spec === "node:child_process") starts.add(s.local.name);
      }
    } else {
      problems.push(`${at}: ${spec}, which no gate module of this file imports: a builtin outside SHARED_BUILTINS and its entry, a bare name, a package or a URL`);
    }
  }
  for (const { node, up } of all) {
    const at = `${file}:${node.loc?.start.line}`;
    if (node.type === "ThisExpression" && !allowedNames.has("this") && !thisOfClass(up)) problems.push(`${at}: this, outside a class's own method or field`);
    if (node.type === "MetaProperty" && node.meta.name === "import") {
      const { node: p, key } = parentOf(up);
      if (!(p?.type === "MemberExpression" && key === "object" && !p.computed && META_MEMBERS.has(p.property.name))) problems.push(`${at}: import.meta other than as import.meta.${[...META_MEMBERS].join(", import.meta.")}, the members that resolve and load nothing`);
    }
    if (!allowedNames.has("constructor") && ((node.type === "Literal" && node.value === "constructor") || (node.type === "TemplateElement" && node.value.cooked === "constructor"))) problems.push(`${at}: "constructor", the way to Function`);
    if (node.type !== "Identifier") continue;
    if (node.name === "constructor") {
      const { node: p, key } = parentOf(up);
      if (!allowedNames.has("constructor") && !(p.type === "MethodDefinition" && p.kind === "constructor" && key === "key" && !p.computed)) problems.push(`${at}: constructor, other than defining a class's, the way to Function`);
      continue;
    }
    if (!isReference(node, up)) continue;
    const { node: p, key } = parentOf(up);
    if (REFUSED.has(node.name) && !allowedNames.has(node.name)) problems.push(`${at}: ${node.name}, which reaches the globals, code from strings or a loader by another name`);
    // A spawner, or an operation of lib/programs.mjs, only called where it stands: never handed on,
    // held, exported or passed, so that no module the rule does not name starts one (F5).
    if (starts.has(node.name) && p.type !== "ImportSpecifier" && !(p.type === "CallExpression" && key === "callee")) problems.push(`${at}: ${node.name} other than called, which hands on a way to start a program`);
    if (node.name !== "process" || allowedNames.has("process")) continue;
    const member = p.type === "MemberExpression" && key === "object" && !p.computed && !p.optional ? p.property.name : null;
    if (member === null || !PROCESS_MEMBERS.has(member)) {
      problems.push(`${at}: process other than as process.${[...PROCESS_MEMBERS].join(", process.")}`);
      continue;
    }
    if (member !== "env") continue;
    // process.env only read, a member at a time, or copied whole (C4).
    const outer = up.slice(0, -1);
    const { node: q, key: qk } = parentOf(outer);
    if (q?.type === "MemberExpression" && qk === "object") {
      if (written(q, outer.slice(0, -1))) problems.push(`${at}: process.env written, which every process the module starts inherits`);
    } else if (!(q?.type === "SpreadElement" && parentOf(outer, 2).node?.type === "ObjectExpression")) {
      problems.push(`${at}: process.env other than a member read or a { ...process.env } copy`);
    }
  }
  // A listener of `process` only an arrow function written in place, whose `this` is not process.
  for (const { node } of all) {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression" || node.callee.object.type !== "Identifier" || node.callee.object.name !== "process") continue;
    if (!allowedNames.has("process")) continue;
    if (!LISTENING.has(node.callee.property?.name)) continue;
    if (!node.arguments.every((a) => a.type === "Literal" || a.type === "ArrowFunctionExpression")) problems.push(`${file}:${node.loc.start.line}: process.${node.callee.property.name} given other than literals and arrow functions, which it would call with process as this`);
  }
  return { problems, imports };
}

/// The problems of a module of vendor/, by its imports alone: each a module of vendor/, a builtin of
/// SHARED_BUILTINS, or a builtin or gate module VENDOR_IMPORTS gives it; no load at run time and
/// nothing handed on from another module (F3: a vendored re-export of node:child_process passed).
/// Its imports are returned, so that IMPORTERS sees a vendored importer too (L1).
function vendorProblems(file, text, targets) {
  if (!STANDS.test(file)) return { problems: [`${file}: no .mjs module, which node would load as CommonJS, or as an ES module only by a package.json this rule does not read`], imports: [] };
  let ast;
  try {
    ({ ast } = readModule(file, text));
  } catch (e) {
    return { problems: [e.message], imports: [] };
  }
  const problems = [];
  const imports = [];
  const { builtins = [], modules = [] } = VENDOR_IMPORTS.get(file) ?? {};
  for (const { node } of walk(ast)) {
    const at = `${file}:${node.loc.start.line}`;
    if (node.type === "ImportExpression") problems.push(`${at}: import(), a load at run time, not a static import`);
    if (node.type === "ExportAllDeclaration" || (node.type === "ExportNamedDeclaration" && node.source)) problems.push(`${at}: export ... from, which hands on another module's names`);
    if (node.type !== "ImportDeclaration") continue;
    const spec = String(node.source.value);
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = canonicalTarget(file, spec) ?? spec;
      if (/[?#%\\]/.test(spec) || !targets.has(target)) problems.push(`${at}: ${spec}, no tracked module of .github/scripts named plainly`);
      else if (!target.startsWith(VENDOR) && !modules.includes(target)) problems.push(`${at}: ${spec}, a gate module no module of vendor/ imports but by VENDOR_IMPORTS`);
      imports.push(target);
    } else if (!SHARED_BUILTINS.has(spec) && !builtins.includes(spec)) {
      problems.push(`${at}: ${spec}, which no module of vendor/ imports but by VENDOR_IMPORTS`);
    }
  }
  return { problems, imports };
}

/// The problems of every module node can load under .github/scripts, among `tracked` files whose
/// text `read` gives: each judged (moduleProblems), no package.json that would make a .js file
/// CommonJS (C2), each entry of STARTERS a module of the set, and no module importing one whose
/// entry says none does.
export function startersProblems(tracked, read) {
  const problems = [];
  const files = tracked.filter((f) => f.startsWith(DIR));
  for (const f of files) if (path.posix.basename(f) === "package.json") problems.push(`${f}: a package.json under .github/scripts, which could make its .js files CommonJS`);
  const loadable = files.filter((f) => LOADABLE.test(f) && !f.startsWith(VENDOR));
  const tests = new Set(loadable.filter((f) => TEST.test(f)));
  const modules = loadable.filter((f) => !tests.has(f));
  const targets = new Set([...modules, ...files.filter((f) => f.startsWith(VENDOR) && STANDS.test(f))]);
  const importedBy = new Map();
  for (const f of modules) {
    const r = moduleProblems(f, read(f), { targets, tests });
    problems.push(...r.problems);
    for (const t of r.imports) importedBy.set(t, [...(importedBy.get(t) ?? []), f]);
  }
  // No file of the checkout named as a program any entry starts, by any case or Windows extension.
  for (const f of tracked) if (programFile.test(path.posix.basename(f))) problems.push(`${f}: a tracked file named as a program a gate starts, which Windows would run from the working directory`);
  // Each module of vendor/ by its imports alone (F3).
  for (const f of files.filter((g) => g.startsWith(VENDOR) && LOADABLE.test(g))) {
    const r = vendorProblems(f, read(f), targets);
    problems.push(...r.problems);
    for (const t of r.imports) importedBy.set(t, [...(importedBy.get(t) ?? []), f]);
  }
  for (const f of OPERATIONS.keys()) if (!modules.includes(f)) problems.push(`OPERATIONS names ${f}, no module of .github/scripts`);
  for (const f of STARTERS.keys()) if (!modules.includes(f)) problems.push(`STARTERS names ${f}, no module of .github/scripts`);
  // The held set: STARTERS and OPERATIONS, closed under "may import a held module" (F1-T). A Set's
  // iteration visits what is added to it while it runs, so this loop reaches the fixed point.
  const held = new Set([...STARTERS.keys(), ...OPERATIONS.keys()]);
  for (const f of held) for (const g of IMPORTERS.get(f) ?? []) held.add(g);
  for (const f of held) if (!IMPORTERS.has(f)) problems.push(`${f}: a held module, of STARTERS or OPERATIONS or listed by IMPORTERS, that IMPORTERS gives no entry`);
  for (const [f, listed] of IMPORTERS) {
    if (!held.has(f)) problems.push(`IMPORTERS names ${f}, which is no entry of STARTERS or OPERATIONS and which no held module's list names`);
    const by = importedBy.get(f) ?? [];
    for (const g of by) if (!listed.includes(g)) problems.push(`${f} is imported by ${g}, which IMPORTERS does not list`);
    for (const g of listed) if (!by.includes(g)) problems.push(`IMPORTERS lists ${g} for ${f}, which does not import it`);
  }
  return problems;
}

/// Every shell file under .github/scripts and benchmark, with its kind (C6): `isolated`, git only
/// by its one isolated line (heldOutCommitProblems holds it); `raw`, git outside the isolation,
/// briefed (briefs/git-callers-isolated.md); `no git`, which names no git program. A new file fails
/// until it is classified here.
export const SHELL_FILES = new Map([
  ["benchmark/held-out-commit.sh", "isolated"],
  [".github/scripts/commit-on-main.sh", "raw"],
  [".github/scripts/publish-tag.sh", "raw"],
  ["benchmark/harness/fetch-held-out.sh", "raw"],
  [".github/scripts/bench-base.sh", "raw"],
  [".github/scripts/lint-sh.sh", "raw"],
  ...[
    ".github/scripts/fixtures/limits-flags.sh",
    ".github/scripts/fixtures/memory-guard-rounds.sh",
    ".github/scripts/fixtures/sandbox-env.sh",
    ".github/scripts/fixtures/source-limits.sh",
    ".github/scripts/fixtures/timeout.sh",
    ".github/scripts/gate-shell.sh",
    ".github/scripts/gate-stage.sh",
    ".github/scripts/install-lint.sh",
    ".github/scripts/install-mdbook.sh",
    ".github/scripts/install-nextest.sh",
    ".github/scripts/job-limits.ps1",
    ".github/scripts/limits.sh",
    ".github/scripts/memory-guard.sh",
    ".github/scripts/no-leaked-secret.sh",
    ".github/scripts/overflow-proof.sh",
    ".github/scripts/test-sandbox-env.sh",
    ".github/scripts/test-sandbox.sh",
    ".github/scripts/tools.sh",
    "benchmark/harness/copy-records.sh",
    "benchmark/harness/install-toolchains.sh",
    "benchmark/harness/lock-sudo.sh",
    "benchmark/harness/mounts.sh",
    "benchmark/harness/no-sandbox-left.sh",
    "benchmark/harness/regular-files.sh",
    "benchmark/harness/sandbox-root.sh",
    "benchmark/harness/sandbox.sh",
    "benchmark/harness/start-broker.sh",
    "benchmark/harness/step-check.sh",
    "benchmark/harness/step-root.sh",
    "benchmark/harness/stop-broker.sh",
    "benchmark/harness/timeout-plant.sh",
  ].map((f) => [f, "no git"]),
]);

/// Every tracked file that starts with `#!` under a name other than *.sh, with its first line. A
/// shell file is named *.sh or stands here, so each reader of the shell files asks isShellFile, and
/// none asks a pattern of its own (the review of 289, F1). Review alone holds what is left, a
/// file of another name with no `#!`, which a line starts as `bash x` or sources.
export const SHEBANG_FILES = new Map([
  ["tools/gate-entries/hooks/pre-push", "#!/bin/sh"],
  ["tools/git-hooks/pre-push", "#!/bin/sh"],
  ...["capped", "cargo", "git-hooks/pre-push", "mn", "push-guard", "quick", "raw-build-guard"].map((f) => [`tools/${f}.mjs`, "#!/usr/bin/env node"]),
]);
/// The files of SHEBANG_FILES a shell reads: each line there is node's or sh's own, exactly.
export const HOOKS = [...SHEBANG_FILES].filter(([, line]) => line !== "#!/usr/bin/env node").map(([f]) => f);
export const isShellFile = (f) => f.endsWith(".sh") || HOOKS.includes(f);
/// The problems of the files that start with `#!`: one named otherwise than *.sh that is not
/// listed, one listed that is gone, and one that names another interpreter than it is listed with.
export function shebangProblems(tracked, read) {
  const problems = [];
  for (const f of tracked) {
    if (f.endsWith(".sh") || SHEBANG_FILES.has(f)) continue;
    if (read(f).startsWith("#!")) problems.push(`${f} starts with #! and is neither named *.sh nor listed in SHEBANG_FILES`);
  }
  for (const [f, line] of SHEBANG_FILES) {
    if (!tracked.includes(f)) problems.push(`SHEBANG_FILES names ${f}, no file of the tree`);
    else if (read(f).split("\n", 1)[0] !== line) problems.push(`${f} does not start with its line of SHEBANG_FILES, ${line}`);
  }
  return problems;
}

/// What a comment may tell shellcheck, the forms in use and no other: codes one by one, so neither
/// `all` nor a range; the tracked .sh file a line sources; and the shell the file is read as. So no
/// file is read as another shell than lint-sh.sh gives it, wherever the comment stands (the review of
/// 289, F2 and F3). Review alone holds that a directive has its reason beside it, and that `source=`
/// names the very file its line sources.
const DIRECTIVE = /^\s*# shellcheck (?:disable=SC\d{4}(?:,SC\d{4})*|source=(\S+)|shell=(bash|sh))$/;
/// The lines of the shell files where `shellcheck` follows a `#` with no word between them, in no
/// form of DIRECTIVE.
export function directiveProblems(tracked, read) {
  const problems = [];
  for (const f of tracked.filter(isShellFile)) {
    for (const [i, line] of read(f).split("\n").entries()) {
      if (!/#\W*shellcheck/.test(line)) continue;
      const [form, source, shell] = DIRECTIVE.exec(line) ?? [];
      const held = form !== undefined && (source === undefined || (source.endsWith(".sh") && tracked.includes(source))) && (shell === undefined || (shell === "sh") === HOOKS.includes(f));
      if (!held) problems.push(`${f}:${i + 1}: a shellcheck directive in no form the policy takes: ${line.trim()}`);
    }
  }
  return problems;
}

/// The shell files among `tracked`, under .github/scripts or benchmark: those of isShellFile, and a
/// .bash or .ps1 file (the verification of 274's build, T5: a .bash file passed unclassified).
export const shellFiles = (tracked) => tracked.filter((f) => (f.startsWith(DIR) || f.startsWith("benchmark/")) && (isShellFile(f) || /\.(bash|ps1)$/.test(f)));

/// git where a command stands: at a line's start, after an operator, `$(`, a backquote, `!`, `{` or a
/// case pattern's `)`, after a reserved word that a command follows, or after a program that runs its arguments, by any directory. A
/// cross-check of the kind `no git`, which is a declaration held by review: a shell file can start
/// git by a name no reading sees (`"$G"`, `g""it`), as the design states.
const GIT_COMMAND = /(^|[;&|(`)!{]|\b(?:if|then|elif|else|while|until|do|exec|command|builtin|env|xargs|sudo|time|nohup|eval)\s)\s*(?:\S*\/)?git(?=\s|$)/m;

/// The problems of the shell files: the set equal to SHELL_FILES, and no `no git` file starting
/// git, its comments aside.
export function shellProblems(tracked, read) {
  const problems = [];
  const found = shellFiles(tracked);
  for (const f of found) if (!SHELL_FILES.has(f)) problems.push(`${f}: a shell file SHELL_FILES does not classify`);
  for (const f of SHELL_FILES.keys()) if (!found.includes(f)) problems.push(`SHELL_FILES names ${f}, no shell file of the tree`);
  for (const f of found) {
    if (SHELL_FILES.get(f) !== "no git") continue;
    const code = read(f).split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    if (GIT_COMMAND.test(code)) problems.push(`${f}: starts git, which SHELL_FILES says it does not`);
  }
  return problems;
}
