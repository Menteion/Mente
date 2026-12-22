// The workflow policy: mutation testing (README.md in this directory). cargo-mutants' settings, the
// sources it reads, and the floor of work of "Mutants in the diff".

import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CJK_RANGES, badSubject, baseChangedSincePush, cjkLines, problems, pullRequestOf } from "../lib/commits.mjs";
import { BUILD_SECONDS, MAX_SHARDS, PLAN_REASONS, SANDBOX_PROGRAM, SHARD_MINUTES, deletedRegexes, evidence, exactRegex, exitText, quoteArgv, expected, missing, nameProblems, parseDiff, planShards, readList, runList, sourceReads, touched, treeReads, depInfo, depInfoReads, COMPILE_TIME_VARIABLES, ALLOWED_MACROS, allowedMacros } from "../lib/mutants-floor.mjs";
import { GIT_ISOLATION, GIT_READS, gitEnv } from "../lib/git-isolation.mjs";
import { CARGO_METADATA, PROGRAMS, envFor, gitEnvOutside, locate } from "../lib/program-isolation.mjs";
import { readModule } from "./js.mjs";
import { IMPORTERS, OPERATIONS, shellProblems, startersProblems } from "./starters.mjs";
import { ROOT, read, strings, tracked, workspace } from "./repo.mjs";
import { steps, workflows } from "./workflows.mjs";

/// Every check of this module counts itself when it runs, and the module fails when fewer ran than
/// FLOOR, the number of checks below: a skip or a filter of the test runner cannot leave the
/// policy passing with less of it checked. test_the_documentation_job_runs_the_workflow_policy keeps
/// each module's FLOOR equal to the checks it declares.
const FLOOR = 8;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of mutation.test.mjs ran: a skip or a filter left the rest out`);
});
/// The crate whose functions alone start threads (clippy.toml's disallowed-methods), and which
/// alone does not inherit the workspace's lints.
const THREADS_CRATE = "mente-threads";
/// What clippy.toml bans outside it: the core count, every safe way std starts a thread, the
/// ways a test could hide from its check the variables the check reads, and the ways to give a
/// child its input outside the one writer, which takes a child that ends before reading it for its
/// answer (docs/escapes/child-input-race.md).
const THREAD_BANS = [
  "std::thread::available_parallelism",
  "std::thread::Scope::spawn",
  "std::thread::spawn",
  "std::thread::Builder::spawn",
  "std::thread::Builder::spawn_scoped",
  "std::env::set_var",
  "std::env::remove_var",
  "std::process::Command::env_clear",
  "std::process::Command::stdin",
  "std::io::pipe",
];

/// .cargo/mutants.toml, as the few forms the policy reads: a bare key at the start of a line, then
/// `true`, `false`, one string, or a list of strings over one line or several, with comments. A
/// string is literal ('...') or holds no escape ("..."). Anything else is an error rather than a
/// line skipped: a quoted or dotted key, a table, an escape, which could each spell a key or a
/// value otherwise to cargo-mutants than to this.
export function mutantsSettings(text, file = ".cargo/mutants.toml") {
  const settings = new Map();
  let k = 0;
  const fail = (why) => {
    throw new Error(`${file}:${text.slice(0, k).split("\n").length}: ${why}`);
  };
  // A carriage return ends a line only before a line feed; alone, TOML refuses it or reads it as a
  // line's end, where this reader would read a space.
  k = text.search(/\r(?!\n)/);
  if (k >= 0) fail("a carriage return that does not end its line");
  k = 0;
  const skip = (lines) => {
    for (;;) {
      const c = text[k];
      if (c === " " || c === "\t" || c === "\r" || (lines && c === "\n")) k++;
      else if (c === "#") while (k < text.length && text[k] !== "\n") k++;
      else return;
    }
  };
  const string = () => {
    const quote = text[k];
    const end = text.indexOf(quote, k + 1);
    const line = text.indexOf("\n", k + 1);
    if (end < 0 || (line >= 0 && line < end)) fail("a string that does not close on its line");
    const body = text.slice(k + 1, end);
    if (quote === '"' && body.includes("\\")) fail("a string with an escape, which could spell anything");
    k = end + 1;
    return body;
  };
  for (;;) {
    skip(true);
    if (k >= text.length) break;
    if (k > 0 && text[k - 1] !== "\n") fail("a key that does not start its line");
    const key = /^[a-z][a-z0-9_]*(?= = )/.exec(text.slice(k, k + 100))?.[0];
    if (!key) fail("not a bare key and its value");
    if (settings.has(key)) fail(`${key} twice`);
    k += key.length + 3;
    let value;
    if (text[k] === "[") {
      k++;
      value = [];
      for (;;) {
        skip(true);
        if (text[k] === "]") {
          k++;
          break;
        }
        if (text[k] !== "'" && text[k] !== '"') fail(`${key} holds something other than strings`);
        value.push(string());
        skip(true);
        if (text[k] === ",") k++;
        else if (text[k] !== "]") fail(`${key}: a list that does not go on with , or end with ]`);
      }
    } else if (text[k] === "'" || text[k] === '"') {
      value = string();
    } else {
      const word = /^(true|false)(?![\w.-])/.exec(text.slice(k, k + 8))?.[1];
      if (!word) fail(`${key} is neither true, false, a string nor a list of strings`);
      value = word === "true";
      k += word.length;
    }
    skip(false);
    if (k < text.length && text[k] !== "\n") fail(`more after the value of ${key}`);
    settings.set(key, value);
  }
  return settings;
}
/// What .cargo/mutants.toml may set, each key with what its value must be. cargo-mutants reads the
/// file of the change in every mutation run, outside the tests' sandbox, and other keys of it hand
/// cargo or nextest whatever arguments they hold (`additional_cargo_args`,
/// `additional_cargo_test_args`): a wrapper around rustc, a runner, or another nextest
/// configuration, whose setup scripts are no test executables and so never reach the sandbox.
/// These four choose the tests and the mutants, and name no command, no argument and no file. To
/// give cargo-mutants another setting, add its key here with its reason, where review sees it.
const MUTANTS_KEYS = new Map([
  // Every mutant runs against the whole workspace's tests.
  ["test_workspace", (v) => v === true],
  // Through nextest, whose limits and whose runner, the sandbox, the policy holds.
  ["test_tool", (v) => v === "nextest"],
  // The files and the mutants left out, each with its reason in the file.
  ["exclude_globs", strings],
  ["exclude_re", strings],
]);

/// Why a .cargo/mutants.toml could take a command of the change past the sandbox, or run the
/// mutants' tests otherwise than through nextest over the whole workspace.
export function mutantsSettingsProblems(text) {
  let settings;
  try {
    settings = mutantsSettings(text);
  } catch (e) {
    return [e.message];
  }
  const found = [];
  for (const [key, value] of settings) {
    const allowed = MUTANTS_KEYS.get(key);
    if (!allowed) found.push(`.cargo/mutants.toml sets ${key}, which MUTANTS_KEYS in .github/scripts/policy/mutation.test.mjs does not hold: cargo-mutants reads this file outside the tests' sandbox, and a key of it can hand cargo or nextest a wrapper, a runner or another configuration`);
    else if (!allowed(value)) found.push(`.cargo/mutants.toml: ${key} = ${JSON.stringify(value)} is not a value the policy holds for it`);
  }
  for (const key of ["test_workspace", "test_tool"]) {
    if (!settings.has(key)) found.push(`.cargo/mutants.toml does not set ${key}, on which the mutation runs' limits and sandbox stand`);
  }
  return found;
}

check("the mutation runs' settings name no command, no argument for cargo and no other file", () => {
  assert.deepEqual(mutantsSettingsProblems(read(".cargo/mutants.toml")), []);
  const base = 'test_workspace = true\ntest_tool = "nextest"\n';
  assert.deepEqual(mutantsSettingsProblems(`# c\n${base}exclude_globs = ["spikes/**"] # why\nexclude_re = [\n  # one\n  'a, [b] # \\(c\\)$',\n  "d",\n]\n`), []);
  assert.deepEqual(mutantsSettings("exclude_re = [\n  'a, [b] # \\(c\\)$', # why\n  \"d\"\n]\n").get("exclude_re"), ["a, [b] # \\(c\\)$", "d"]);
  // The plants of the review of pull request 137, and the other keys and spellings that name a
  // command, an argument or a file.
  for (const plant of [
    'additional_cargo_test_args = ["--config-file", "compiler/mente-cli/tests/nextest-plant.toml"]\n',
    "additional_cargo_args = [\"--config\", \"build.rustc-wrapper='w.sh'\"]\n",
    'additional_cargo_args = ["--config", "target.x86_64-unknown-linux-gnu.runner=\'env\'"]\n',
    '"additional_cargo_args" = ["--all-features"]\n',
    "'additional_cargo_args' = ['--all-features']\n",
    '"\\u0061dditional_cargo_args" = ["--all-features"]\n',
    'output = "/tmp/elsewhere"\n',
    'profile = "plant"\n',
    'features = ["plant"]\n',
    "all_features = true\n",
    "timeout_multiplier = 0.1\n",
    "minimum_test_timeout = 0\n",
    'error_values = ["x"]\n',
    'examine_globs = ["none/**"]\n',
    "skip_calls = ['f']\n",
    "[package]\n",
    "tool.test = true\n",
    'exclude_re = ["a\\\\u0062"]\n',
    'exclude_globs = ["a", 1]\n',
    'exclude_globs = "spikes/**"\n',
    "exclude_globs = ['a'] 'b'\n",
    "  exclude_globs = ['a']\nexclude_globs = ['b']\n",
    // L-4 of the second review of 4e896ca: a carriage return alone, which this reader took for a
    // space and TOML refuses or reads as a line's end.
    "exclude_globs = ['a']\rexclude_re = ['b']\n",
    "exclude_globs = ['a'] # c\rexclude_re = ['b']\n",
  ]) {
    assert.ok(mutantsSettingsProblems(`${base}${plant}`).length > 0, `the settings' reader lets through: ${plant}`);
  }
  for (const text of ['test_workspace = false\ntest_tool = "nextest"\n', 'test_workspace = true\ntest_tool = "cargo"\n', "test_workspace = true\n", 'test_tool = "nextest"\n', `${base}${base}`]) {
    assert.ok(mutantsSettingsProblems(text).length > 0, `the settings' reader lets through: ${text}`);
  }
});

/// The attributes .gitattributes may set: line ends, and the language and documentation GitHub
/// counts a file as. Every other is refused: `linguist-generated`, which folds a file's diff away on
/// GitHub's review page; and above all those that hide a change from a diff, which the Mutants
/// floor reads (H-1 of the second review of 4e896ca: `compiler/** -diff` made git write "Binary
/// files differ", and cargo-mutants read that as a diff with no line): `-diff`, `diff=`, `binary`,
/// a macro, and the filters, merge drivers and export rules that make the tree another than the
/// commit's.
const GIT_ATTRIBUTES = [/^text$/, /^text=auto$/, /^eol=lf$/, /^linguist-language=[A-Za-z][\w+#-]*$/, /^linguist-documentation=true$/];
export function gitattributesProblems(text) {
  const found = [];
  for (const [k, raw] of String(text).split("\n").entries()) {
    const line = raw.replace(/\r$/, "");
    const where = `.gitattributes:${k + 1}`;
    if (line.includes("\r")) found.push(`${where}: a carriage return inside a line`);
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (/^\s/.test(line)) found.push(`${where}: a line that does not start with its pattern`);
    const [pattern, ...attributes] = line.trim().split(/\s+/);
    if (/^["[!]/.test(pattern)) found.push(`${where}: a quoted pattern, a macro or a negation: ${pattern}`);
    if (attributes.length === 0) found.push(`${where}: a pattern with no attribute`);
    for (const a of attributes) if (!GIT_ATTRIBUTES.some((re) => re.test(a))) found.push(`${where}: ${a}, an attribute GIT_ATTRIBUTES in .github/scripts/policy/mutation.test.mjs does not allow; -diff, diff=, binary, filter=, merge= and export-ignore hide a change from a diff or make the tree another than the commit's`);
  }
  return found;
}
/// A Rust source as its tokens read, for a rule over them: each comment, nested block comments
/// too, made one space, and each string, raw string or character literal made `""`. One pass, so
/// that no text makes a rule over it slow, and no `"/*"` in a string hides the code after it.
export function rustTokensText(text) {
  const out = [];
  const n = text.length;
  const raw = /[bc]?r(#*)"/y;
  let k = 0;
  let from = 0;
  const cut = (to, put) => {
    out.push(text.slice(from, k), put);
    k = to;
    from = to;
  };
  while (k < n) {
    const c = text[k];
    raw.lastIndex = k;
    const rawMatch = /[bcr]/.test(c) && !/\w/.test(text[k - 1] ?? "") ? raw.exec(text) : null;
    if (c === "/" && text[k + 1] === "/") {
      const end = text.indexOf("\n", k);
      cut(end < 0 ? n : end, " ");
    } else if (c === "/" && text[k + 1] === "*") {
      let depth = 0;
      let j = k;
      while (j < n) {
        if (text[j] === "/" && text[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (text[j] === "*" && text[j + 1] === "/") {
          depth--;
          j += 2;
          if (depth === 0) break;
        } else j++;
      }
      cut(Math.min(j, n), " ");
    } else if (rawMatch) {
      const close = `"${rawMatch[1]}`;
      const end = text.indexOf(close, k + rawMatch[0].length);
      cut(end < 0 ? n : end + close.length, '""');
    } else if (c === '"') {
      let j = k + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      cut(Math.min(j + 1, n), '""');
    } else if (c === "'" && text[k + 1] === "\\") {
      let j = k + 3;
      while (j < n && text[j] !== "'" && text[j] !== "\n") j++;
      cut(Math.min(j + 1, n), '""');
    } else if (c === "'" && k + 1 < n && text[k + 1] !== "\n") {
      const width = text.codePointAt(k + 1) > 0xffff ? 2 : 1;
      if (text[k + 1 + width] === "'") cut(k + 2 + width, '""');
      else k++;
    } else k++;
  }
  out.push(text.slice(from));
  return out.join("");
}
/// Rust's whitespace beyond ASCII (Pattern_White_Space): NEL, the left-to-right and right-to-left
/// marks, and the line and paragraph separators. Rust and the parser cargo-mutants reads with take
/// each for a space between tokens; JavaScript's \s knows only the last two. None may stand in a
/// Rust source or in a file under compiler/ or spikes/.
const RUST_SPACE_BEYOND_ASCII = new RegExp(`[${String.fromCharCode(0x85, 0x200e, 0x200f, 0x2028, 0x2029)}]`);
/// cargo-mutants' attributes as the pinned build reads them (CARGO_MUTANTS_REV), in its tokens:
/// path segments `mutants` and `skip` or `exclude_re`, a leading `::` or not, alone or under a
/// cfg_attr, with any space, line or comment between them, and raw identifiers. `skip` takes an
/// item out of every mutation run, and `exclude_re` the mutants its pattern names, the floor's
/// included; cargo-mutants has no option that disregards either, so the rule is here. The build
/// after 27.1.0 reads `exclude_re`, and `skip` on constants and statics too.
const RUST_SPACE = `\\s${String.fromCharCode(0x85, 0x200e, 0x200f)}`;
const MUTANTS_SKIP = new RegExp(`\\b(?:r#)?mutants[${RUST_SPACE}]*::[${RUST_SPACE}]*(?:r#)?(?:skip|exclude_re)\\b`);
const namesMutantsSkip = (text) => MUTANTS_SKIP.test(rustTokensText(text));
/// The attributes of a Rust source, each the text between `#[` or `#![` and its closing bracket, in
/// the source's tokens (so no bracket in a string or a comment counts), in one pass.
export function rustAttributes(text) {
  const code = rustTokensText(text);
  const found = [];
  const open = /#\s*!?\s*\[/g;
  for (let m = open.exec(code); m; m = open.exec(code)) {
    let depth = 0;
    let k = m.index + m[0].length - 1;
    for (; k < code.length; k++) {
      if (code[k] === "[") depth++;
      else if (code[k] === "]" && --depth === 0) break;
    }
    found.push(code.slice(m.index + m[0].length, k));
    open.lastIndex = Math.min(k + 1, code.length);
    if (k >= code.length) break;
  }
  return found;
}
/// A `path = ...` in an attribute, alone or under a cfg_attr: the module it names is read from a
/// file of any name, wherever it lies (cargo-mutants refuses only a leading `/`), so a
/// function put there escapes every rule that reads the sources by their names.
const PATH_ATTRIBUTE = /(?<![\w#])(?:r#)?path\s*=/;
const readsModuleFromPath = (text) => rustAttributes(text).some((a) => PATH_ATTRIBUTE.test(a));
/// `include!`, in the source's tokens, by any path (`std::include!`, `::core::include!`), with any
/// space or comment before its `!`, and as a raw identifier: it compiles another file's text into
/// this one, so a test or a function written there stands in a module whose file is not its own,
/// where `mn evidence` maps a test to the file it reads and cargo-mutants reads no module.
/// `include_str!` and `include_bytes!` read data, not code, and stay.
const INCLUDE_MACRO = new RegExp(`(?<![\\w#])(?:r#)?include[${RUST_SPACE}]*!`);
const includesSource = (text) => INCLUDE_MACRO.test(rustTokensText(text));
/// An attribute whose path ends in `test` with segments before it (`rust_analyzer::test`,
/// `miri::test`, `::test`): cargo-mutants skips any item whose attribute path ends in `test`
/// (`attr_is_test`), as it skips `mutants::skip`, and clippy and rustfmt let some of them through (the
/// fourth review of PR 137: `#[rust_analyzer::test]` took 13 listed mutants to 0). The bare `#[test]`
/// marks a test, which no non-test code can call.
const TEST_SUFFIX = /::\s*(?:r#)?test(?!\w)(?!\s*::)/;
const skipsAsTest = (text) => rustAttributes(text).some((a) => TEST_SUFFIX.test(a));

check("git reads every change as text, and no source names mutants::skip, an attribute that ends in ::test, a module path of its own, or include!", () => {
  assert.deepEqual(gitattributesProblems(read(".gitattributes")), []);
  const nested = [...tracked()].filter((f) => f !== ".gitattributes" && path.posix.basename(f) === ".gitattributes");
  assert.deepEqual(nested, [], "a .gitattributes below the root, which the policy does not read");
  // Every Rust source of the repository, and every file under compiler/ and spikes/ whatever its
  // name: with no #[path], cargo-mutants reads modules only from .rs files under a crate's src/,
  // and a file of another name is read as text here, comments and all.
  const problems = [];
  for (const f of [...tracked()].filter((x) => x.endsWith(".rs") || x.startsWith("compiler/") || x.startsWith("spikes/"))) {
    const text = read(f);
    if (RUST_SPACE_BEYOND_ASCII.test(text)) problems.push(`${f}: a space of Rust's beyond ASCII (U+0085, U+200E, U+200F, U+2028 or U+2029)`);
    if (f.endsWith(".rs") ? namesMutantsSkip(text) : MUTANTS_SKIP.test(text)) problems.push(`${f}: mutants::skip or mutants::exclude_re, which takes mutants out of every mutation run, the Mutants floor's included`);
    if (f.endsWith(".rs") && readsModuleFromPath(text)) problems.push(`${f}: a #[path] attribute, whose module could be a file of any name the rules here do not read`);
    if (f.endsWith(".rs") && includesSource(text)) problems.push(`${f}: include!, which compiles another file's text into this one, out of reach of the rules that read a module by its file`);
    if (f.endsWith(".rs") && skipsAsTest(text)) problems.push(`${f}: an attribute whose path ends in ::test, which cargo-mutants reads as a test and skips`);
  }
  assert.deepEqual(problems, []);
  // The plants of the third review of 980965e, H1: a module from a .inc file, and the spaces Rust
  // reads that JavaScript's \s does not.
  for (const plant of ['#[path = "plant.inc"] mod plant;', '#[cfg_attr(all(), path = "x.rs")]\nmod plant;', '#[ path="../../docs/x.rs" ]\nmod plant;', "#[r#path = \"x\"] mod plant;", '#[cfg_attr(miri, path = "a.inc")] pub mod plant;']) {
    assert.ok(readsModuleFromPath(`fn f() {}\n${plant}\n`), `the #[path] rule lets through: ${plant}`);
  }
  for (const fine of ["let path = 1;", "fn f(path: &str) {}", '#[doc = "path = x"]\nfn f() {}', '#[serde(rename = "path")]\nstruct S;', "// #[path = \"x.inc\"]\nmod m;", "#[derive(Debug)]\nstruct Path { path: u8 }"]) {
    assert.ok(!readsModuleFromPath(fine), `the #[path] rule refuses: ${fine}`);
  }
  // The plants of the round-5 review of PR 172: a test file that includes another file's tests.
  for (const plant of ['include!("helper.rs");', 'include ! ("x.rs")', 'std::include!("x.rs");', '::core::include!("x.rs")', 'r#include!("x.rs")', 'include/* c */!("x.rs")', `include${String.fromCharCode(0x85)}!("x.rs")`]) {
    assert.ok(includesSource(`mod tests {\n    ${plant}\n}\n`), `the include! rule lets through: ${plant}`);
  }
  for (const fine of ['include_str!("x.txt")', 'include_bytes!("x.bin")', '// include!("x.rs")', 'let s = "include!(x)";', "fn include() {}", "let include = 1;", "fn reinclude() {}"]) {
    assert.ok(!includesSource(fine), `the include! rule refuses: ${fine}`);
  }
  // The fourth review's plants: attributes cargo-mutants reads as a test, and so skips.
  for (const plant of ["#[rust_analyzer::test]", "#[miri::test]", "#[rustfmt::test]", "#[::test]", "#[a::b::test]", "#[tokio :: test]", "#[cfg_attr(miri, rust_analyzer::test)]", "#[rust_analyzer /* c */ :: test]"]) {
    assert.ok(skipsAsTest(`${plant}\npub fn f() -> u8 { 1 }\n`), `the ::test rule lets through: ${plant}`);
  }
  for (const fine of ["#[test]\nfn t() {}", "#[cfg(test)]\nmod tests {}", '#[serde(rename = "a::test")]\nstruct S;', "#[test_case::x]\nfn f() {}", "#[a::testing]\nfn f() {}", "#[a::test::b]\nfn f() {}", "// #[rust_analyzer::test]\nfn f() {}"]) {
    assert.ok(!skipsAsTest(fine), `the ::test rule refuses: ${fine}`);
  }
  // cargo-mutants also skips an `unsafe fn`: no member may write one, since each inherits the
  // workspace's lints and the workspace forbids unsafe code.
  assert.match(read("Cargo.toml"), /^\[workspace\.lints\.rust\]\n(?:#.*\n)*unsafe_code = "forbid"$/m, "the workspace no longer forbids unsafe code, whose functions cargo-mutants skips");
  const lintTables = (text, prefix) => {
    const tables = [];
    let current = null;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/\s+#.*$/, "").trim();
      if (line === "" || line.startsWith("#")) continue;
      // An array of tables, `[[bin]]` say, ends a lint table as a table does.
      if (/^\[\[[^\]]+\]\]$/.test(line)) {
        current = null;
        continue;
      }
      const header = /^\[([^\]]+)\]$/.exec(line);
      if (header) {
        current = header[1].startsWith(prefix) ? [header[1].slice(prefix.length), {}] : null;
        if (current) tables.push(current);
        continue;
      }
      const entry = /^([a-z][a-z0-9_-]*) = (.+)$/.exec(line);
      if (current) {
        assert.ok(entry, `a line of [${prefix}${current[0]}] the policy does not read: ${raw}`);
        current[1][entry[1]] = entry[2];
      }
    }
    return tables;
  };
  // Each member's lints, read as tables, not matched as text: a `"""` string could hold a decoy.
  for (const [name, { dir }] of workspace()) {
    const manifest = read(`${dir}/Cargo.toml`);
    assert.ok(!/"""|'''/.test(manifest), `${dir}/Cargo.toml holds a multi-line string, which the policy does not read`);
    if (name === THREADS_CRATE) continue;
    assert.deepEqual(lintTables(manifest, "lints"), [["", { workspace: "true" }]], `${name} does not inherit the workspace's lints, and only them, which forbid unsafe code and clippy's disallowed_methods`);
  }
  // The one crate that may start threads holds the workspace's lints as its own, but for
  // disallowed_methods, which it denies where the workspace forbids it.
  const workspaceLints = lintTables(read("Cargo.toml"), "workspace.lints.");
  const threadsLints = lintTables(read(`compiler/${THREADS_CRATE}/Cargo.toml`), "lints.");
  const expected = workspaceLints.map(([group, keys]) => [group, group === "clippy" ? { ...keys, disallowed_methods: '"deny"' } : keys]);
  assert.equal(Object.fromEntries(workspaceLints).clippy?.disallowed_methods, '"forbid"', "the workspace no longer forbids clippy's disallowed_methods, which keeps threads to mente-threads");
  assert.deepEqual(threadsLints, expected, `${THREADS_CRATE}'s lints are not the workspace's with disallowed_methods denied`);
  // The methods clippy.toml bans outside mente-threads: every way std starts a thread, and the
  // core count. A ban removed, which no #[expect] in mente-threads may notice, fails here.
  const clippy = read("clippy.toml").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n");
  const bans = clippy.slice(clippy.indexOf("disallowed-methods = ["), clippy.indexOf("]", clippy.indexOf("disallowed-methods = [") + 22));
  assert.deepEqual([...bans.matchAll(/path = "([^"]+)"/g)].map((m) => m[1]).sort(), [...THREAD_BANS].sort(), "clippy.toml's disallowed-methods are not THREAD_BANS");
  // A ban's reason names what to use instead: an item mente-threads gives, never one it no longer
  // has (the first verification of fe44be4, R3-1).
  const given = new Set([...read(`compiler/${THREADS_CRATE}/src/lib.rs`).matchAll(/^pub (?:fn|struct) (\w+)/gm)].map((m) => m[1]));
  for (const [, item] of bans.matchAll(/mente_threads::(\w+)/g)) assert.ok(given.has(item), `clippy.toml names mente_threads::${item}, which ${THREADS_CRATE} does not give`);
  for (const space of [0x85, 0x200e, 0x200f, 0x2028, 0x2029].map((c) => String.fromCharCode(c))) {
    assert.ok(RUST_SPACE_BEYOND_ASCII.test(`#[cfg_attr(miri, mutants${space}::skip)]`));
    assert.ok(namesMutantsSkip(`#[rustfmt::skip]\n#[cfg_attr(miri, mutants${space}::${space}skip)] fn f() {}`), `the mutants::skip rule lets through U+${space.codePointAt(0).toString(16)}`);
  }
  // The plants of the second review of 4e896ca, H-1, and the other spellings.
  for (const plant of ["compiler/** -diff", "*.rs binary", "*.rs linguist-generated=true", "*.rs linguist-generated", "*.rs linguist-vendored", "*.rs diff=plain", "*.rs -text -diff", "*.rs !diff", "*.rs filter=lfs", "*.rs merge=ours", "* export-ignore", "[attr]hide -diff", "*.rs hide", '"compiler/a b.rs" text', "*.rs working-tree-encoding=UTF-16", "*.rs text eol=crlf", "  *.rs -diff", "*.rs", "*.rs text\r-diff"]) {
    assert.ok(gitattributesProblems(`* text=auto eol=lf\n${plant}\n`).length > 0, `the .gitattributes rule lets through: ${JSON.stringify(plant)}`);
  }
  assert.deepEqual(gitattributesProblems("# c\n\n* text=auto eol=lf\r\n*.mn text eol=lf linguist-language=Rust\nspec/*.md linguist-documentation=true\n"), []);
  for (const plant of [
    "#[mutants::skip]",
    "#[mutants :: skip]",
    "#[cfg_attr(test, mutants::skip)]",
    "#[mutants/* c */::/* d */skip]",
    "#[mutants/* a /* nested */ b */::skip]",
    "#[mutants // c\n::skip]",
    "#[::mutants::skip]",
    "#[r#mutants::r#skip]",
    // A string that opens a comment, or closes one, hides nothing after it.
    'const A: &str = "/*";\n#[mutants::skip]\nconst B: &str = "*/";',
    "const A: char = '\"';\n#[mutants::skip]\nconst B: &str = \"\";",
    'const A: &str = r#"/*"#;\n#[mutants::skip]',
    "fn f<'a>(x: &'a str) {}\n#[mutants::skip]",
    // The attribute the pinned build reads beside skip, which excludes the mutants its pattern names.
    '#[mutants::exclude_re("replace .* with true")]',
    '#[cfg_attr(test, mutants::exclude_re("delete !"))]',
    '#[mutants :: /* c */ exclude_re("x")]',
    '#[::mutants::r#exclude_re("x")]',
  ]) {
    assert.ok(namesMutantsSkip(`fn f() {}\n${plant}\nfn g() {}\n`), `the mutants::skip rule lets through: ${plant}`);
  }
  for (const fine of ["mir_mutants::command(&root)", "mutants_skip", "mutants::skipped_count", "mutants::exclude_regexes()", "// #[mutants::skip]", "/* #[mutants::skip] */", 'const S: &str = "#[mutants::skip]";', 'const S: &str = r##"#[mutants::skip]"##;', '// #[mutants::exclude_re("x")]']) {
    assert.ok(!namesMutantsSkip(fine), `the mutants::skip rule refuses: ${fine}`);
  }
  // In time linear in the text, whatever it holds (CodeQL found the first pattern backtracking on
  // many repetitions of "*//*").
  const started = Date.now();
  for (const bulk of [`mutants${"*//*".repeat(50000)}`, `mutants ${"/* ".repeat(50000)}`, `${"mutants ".repeat(50000)}::`, `"${"\\\\".repeat(50000)}`, "'".repeat(100000)]) namesMutantsSkip(bulk);
  for (const bulk of ["#[".repeat(100000), `#[${"[".repeat(100000)}`, `${"#[a] ".repeat(50000)}`]) readsModuleFromPath(bulk);
  assert.ok(Date.now() - started < 2000, `the mutants::skip and #[path] rules took ${Date.now() - started} ms over 1 MB of text`);
});

// ------------------------------------------------------------------------------ floors of work

check("the Mutants floor counts what the diff changes, as cargo-mutants marks it", () => {
  // H-1 of the second review of 4e896ca: a file git writes as binary is refused, not read as a
  // file with no changed line, and the job reads the diff as text whatever .gitattributes says.
  for (const binary of ["Binary files a/compiler/a/src/lib.rs and b/compiler/a/src/lib.rs differ", "GIT binary patch"]) {
    assert.throws(() => parseDiff(`diff --git a/compiler/a/src/lib.rs b/compiler/a/src/lib.rs\nindex 1..2 100644\n${binary}\n`), /git wrote as binary/, binary);
  }
  // The third review of 980965e: a path git quotes is refused, and one with a space keyed without
  // the tab git ends it with.
  assert.throws(() => parseDiff('diff --git "a/compiler/a/src/\\303\\251.rs" "b/compiler/a/src/\\303\\251.rs"\n--- "a/compiler/a/src/\\303\\251.rs"\n+++ "b/compiler/a/src/\\303\\251.rs"\n@@ -1,1 +1,2 @@\n x\n+y\n'), /git quoted/);
  assert.deepEqual([...parseDiff("diff --git a/compiler/a/src/a b.rs b/compiler/a/src/a b.rs\n--- a/compiler/a/src/a b.rs\t\n+++ b/compiler/a/src/a b.rs\t\n@@ -1,1 +1,2 @@\n x\n+y\n").added.keys()], ["compiler/a/src/a b.rs"]);
  const mutantsDoc = workflows().find((w) => w.file === "mutants.yml").doc;
  const mutantsJob = ["plan", "shard"].flatMap((id) => steps(mutantsDoc.jobs[id])).map((s) => String(s.run ?? "")).join("\n");
  // With quotePath off, git quotes only a path holding a quote, a backslash or a control character,
  // which the floor refuses; a path in any other script stays as it is (the fourth review).
  assert.match(mutantsJob, /^\s*git -c core\.quotePath=false diff --text --no-ext-diff --no-textconv --no-renames "origin\/\$\{GITHUB_BASE_REF\}\.\.\.HEAD" > pr\.diff$/m, "the Mutants job reads the diff in a form .gitattributes or the path's characters can change");
  assert.doesNotMatch(mutantsJob.replace(/git (?:-c core\.quotePath=false )?(diff|show) --(text --no-ext-diff --)?no-textconv /g, ""), /\bgit (?:-c \S+ )*(diff|show|log -p)\b/, "the Mutants job reads a diff or a file without --no-textconv");
  const diff = [
    "diff --git a/compiler/a/src/lib.rs b/compiler/a/src/lib.rs",
    "index 1..2 100644",
    "--- a/compiler/a/src/lib.rs",
    "+++ b/compiler/a/src/lib.rs",
    "@@ -10,3 +10,4 @@ fn f() {",
    " context 10",
    "-removed",
    "+added 11",
    "+added 12",
    " context 13",
    "@@ -40,3 +41,2 @@ fn g() {",
    " context 41",
    "-only removed",
    " context 42",
    "diff --git a/gone.rs b/gone.rs",
    "--- a/gone.rs",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-x",
    "",
  ].join("\n");
  const { added, deletions } = parseDiff(diff);
  assert.deepEqual([...added.keys()], ["compiler/a/src/lib.rs"]);
  assert.deepEqual([...added.get("compiler/a/src/lib.rs")], [11, 12]);
  assert.deepEqual([...deletions.get("compiler/a/src/lib.rs")], [10, 11, 41, 42], "every hunk that deletes a line, the mixed one too");
  const fnf = { function_name: "f", span: { start: { line: 5 }, end: { line: 20 } } };
  const fng = { function_name: "g", span: { start: { line: 38 }, end: { line: 50 } } };
  const mutant = (name, start, end, fn, file = "compiler/a/src/lib.rs") => ({ name, file, function: fn, span: { start: { line: start, column: 1 }, end: { line: end, column: 9 } } });
  const mutants = [
    mutant("f body", 5, 20, fnf),
    mutant("f at 12", 12, 12, fnf),
    mutant("f at 15", 15, 15, fnf),
    mutant("g at 39", 39, 39, fng),
    mutant("g at 48", 48, 48, fng),
    mutant("elsewhere", 1, 99, null, "compiler/b/src/lib.rs"),
  ];
  assert.deepEqual(touched(mutants, added).map((m) => m.name), ["f body", "f at 12"]);
  assert.equal(expected(mutants, diff), 5, "every mutant of f and g, each of which loses a line");
  assert.deepEqual(deletedRegexes(mutants, diff, [mutants[0], mutants[1], mutants[3]]), ["^f at 15$", "^g at 48$"]);
  // Every expected name must be in the run's lists. A pull request that changes f and g and
  // excludes f in its own .cargo/mutants.toml lists none of f's, under the base's settings
  // expected all the same, and fails.
  const named = (...names) => mutants.filter((m) => names.includes(m.name));
  assert.deepEqual(missing(mutants, diff, named("f body", "f at 12", "g at 39"), named("f at 15", "g at 48")), []);
  assert.deepEqual(missing(mutants, diff, named("g at 39"), named("g at 48")), ["f at 12", "f at 15", "f body"]);
  assert.deepEqual(missing(mutants, diff, named("f body", "f at 12", "f at 15", "g at 39"), []), ["g at 48"], "one left out is enough");
  assert.equal(exactRegex("a.rs:1:2: replace <impl X for Y>::f -> bool with true (x|y)"), "^a\\.rs:1:2: replace <impl X for Y>::f \\-> bool with true \\(x\\|y\\)$");
  assert.throws(() => touched([{ file: "x", span: {} }], added), /no file, name and span/);
  // A mutant outside any function, in a file that loses lines, is weighed by its own span: taken
  // when a deleted line touches it, as main.rs's constant `1 << ...` was on this pull request, and
  // left when none does. One in a file the diff leaves alone ("elsewhere") does not matter.
  const loose = [...mutants, mutant("const at 41", 41, 41, null), mutant("const at 30", 30, 30, null)];
  assert.equal(expected(loose, diff), 6, "g's and f's five, and the constant a deleted line touches");
  assert.deepEqual(missing(loose, diff, loose.filter((m) => m.name !== "const at 41"), []), ["const at 41"]);
  assert.deepEqual(readList(""), []);
  assert.throws(() => readList("{}"), /not a JSON array/);
  const spanless = { ...mutant("f at 12", 12, 12, fnf), function: { function_name: "f" } };
  assert.throws(() => readList(JSON.stringify([spanless])), /names a function without its span/);
  assert.equal(readList(JSON.stringify([mutant("const", 3, 3, null)])).length, 1, "no function at all is a mutant outside any");
  // The evidence of each outcome, as cargo-mutants 27 writes it (the shapes of #120's run): a
  // caught mutant's tests ended as nextest ends a failed run, a test failing in its log; an
  // unviable one's build failed with an error of the compiler, wherever rustc places it. A stub
  // that exits at once shows neither.
  // Each log as cargo-mutants writes it (ScenarioOutput::message and Process, src/output.rs and
  // src/process.rs of the pinned revision): the mutant's name, the diff it quotes, the same text as
  // its diff file, and each phase's command, its output and its end. `output` is the last phase's;
  // a phase before it, a build that passed, prints cargo's line.
  const DIFF = "--- compiler/x/src/lib.rs\n+++ replace f -> u8 with 0\n@@ -1,3 +1,3 @@\n pub fn f() -> u8 {\n-    1\n+    0 /* ~ changed by cargo-mutants ~ */\n }\n";
  const writeLog = (name, phases, outputs, diff) => `\n*** ${name}\n\n*** mutation diff:\n${diff}\n${phases.map((p, k) => `\n*** ${quoteArgv(p.argv)}\n${outputs[k]}\n*** result: ${exitText(p.process_status)}\n`).join("")}`;
  const outcome = (name, summary, phases, output, diff = DIFF) => ({
    scenario: { Mutant: { name, file: "compiler/x/src/lib.rs" } },
    summary,
    log_path: `log/${name}.log`,
    diff_path: `diff/${name}.diff`,
    phase_results: phases,
    log: writeLog(name, phases, phases.map((_, k) => (k === phases.length - 1 ? output : "   Compiling mente-x v0.1.0\n")), diff),
    diff,
  });
  // An error as cargo forwards rustc's JSON diagnostic into a mutant's build log: its primary span
  // (line, first column, last column exclusive) and its level.
  const span = (line, from, to, file = "compiler/x/src/lib.rs") => ({ file_name: file, line_start: line, column_start: from, line_end: line, column_end: to, is_primary: true });
  const diagnostic = (code, spans, level = "error", message = `a diagnostic ${code}`) => `${JSON.stringify({ reason: "compiler-message", message: { message, code: code ? { code } : null, level, spans, children: [] } })}\n`;
  const aborting = diagnostic(null, [], "error", "aborting due to 1 previous error");
  const build = (status) => ({ phase: "Build", duration: 2.8, process_status: status, argv: ["/home/runner/.cargo/bin/cargo", "nextest", "run", "--no-run", "--workspace", "--cargo-message-format=json"] });
  const test = (status) => ({ phase: "Test", duration: 0.15, process_status: status, argv: ["/home/runner/.cargo/bin/cargo", "nextest", "run", "--workspace", "--cargo-message-format=json"] });
  const FAILED = "\x1b[1;31m        FAIL\x1b[0m [   0.004s] mente-syntax tests::x\n";
  // nextest's own line, in each mutant's log, that it hands the test executables to the sandbox's
  // program (the form of the logs of pull requests 139 and 140, coloured as nextest writes it, with
  // the runner of pull request 179).
  const SANDBOXED = "\x1b[1minfo\x1b[0m: using target runner `\x1b[1m/opt/mente-test-sandbox/test-sandbox run\x1b[0m` defined by environment variable `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER`\n";
  const real = [
    outcome("caught", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `${SANDBOXED}    Starting 3 tests across 1 binary\n${FAILED}`),
    outcome("timeout", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `${SANDBOXED}    Starting 891 tests across 27 binaries (12 tests skipped)\n     TIMEOUT [  40.104s] (  7/891) mente-cli::bin/mn x\n`),
    outcome("unviable", "Unviable", [build({ Failure: 101 })], `${diagnostic("E0277", [span(12, 9, 27)])}${aborting}`),
    // Wherever rustc places the error: in another file, on another line, with no span, at an
    // operand of the operator the mutant replaced (the run of #234 at 58ac59b), or through a macro.
    outcome("unviable, in another file", "Unviable", [build({ Failure: 101 })], diagnostic("E0308", [span(40, 5, 9, "compiler/x/src/other.rs")])),
    outcome("unviable, an error with no span", "Unviable", [build({ Failure: 101 })], diagnostic("E0599", [])),
    // A type error beside a constant's evaluation counts: the type error is the mutation's.
    outcome("unviable, a type error and a constant's", "Unviable", [build({ Failure: 101 })], `${diagnostic("E0080", [span(3, 15, 22)])}${diagnostic("E0277", [span(12, 9, 27)])}`),
    outcome("unviable, at an operand", "Unviable", [build({ Failure: 101 })], diagnostic("E0308", [span(1858, 87, 92)])),
    // A message after another line's text on its line, as a log interleaves a build's two streams
    // (the review of 47f423d), is read from where it starts.
    outcome("unviable, after another line's text", "Unviable", [build({ Failure: 101 })], `   Compiling${diagnostic("E0277", [span(12, 9, 27)])}`),
    outcome("missed", "MissedMutant", [build("Success"), test("Success")], ""),
    { scenario: "Baseline", summary: "Success", phase_results: [], log_path: "log/baseline.log", log: "" },
  ];
  const logs = (list) => (p) => {
    const o = list.find((x) => x.log_path === p || x.diff_path === p);
    if (!o) throw new Error(`no file ${p}`);
    return o.log_path === p ? o.log : o.diff;
  };
  assert.deepEqual(evidence({ outcomes: real }, logs(real)), []);
  const stubbed = [
    outcome("caught by a stub", "CaughtMutant", [build("Success"), test({ Failure: 1 })], ""),
    outcome("caught, a failing line but not nextest's exit", "CaughtMutant", [build("Success"), test({ Failure: 1 })], FAILED),
    outcome("caught, no test failed", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `${SANDBOXED}error: no tests to run\n`),
    outcome("caught, by tests that ran outside the sandbox", "CaughtMutant", [build("Success"), test({ Failure: 100 })], FAILED),
    outcome("caught, by tests another runner took", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `info: using target runner \`env\` defined by \`--config\`\n${FAILED}`),
    // A runner named like the sandbox's, by another path, and the shell's wrapper the program
    // replaced: neither is the program setup installed.
    outcome("caught, by a runner of the program's name elsewhere", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `info: using target runner \`/tmp/opt/mente-test-sandbox/test-sandbox run\` defined by x\n${FAILED}`),
    outcome("caught, by the shell's old wrapper", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `info: using target runner \`/usr/bin/bash /opt/mente-test-sandbox/test-sandbox.sh run\` defined by x\n${FAILED}`),
    outcome("caught, the runner's line printed by a test", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `    Starting 3 tests across 1 binary\n${SANDBOXED}${FAILED}`),
    outcome("caught, the runner's line after the failure", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `${FAILED}${SANDBOXED}`),
    outcome("unviable, built", "Unviable", [build("Success")], diagnostic("E0277", [span(12, 9, 27)])),
    outcome("unviable, tested", "Unviable", [build({ Failure: 101 }), test({ Failure: 100 })], diagnostic("E0277", [span(12, 9, 27)])),
    outcome("unviable, no error", "Unviable", [build({ Failure: 101 })], ""),
    // An error only as rendered for people, with no JSON diagnostic: the runs pass the flag that
    // forwards them, and a log without one shows no error rustc wrote.
    outcome("unviable, only a rendering", "Unviable", [build({ Failure: 101 })], "error[E0277]: the trait bound `Foo: Default` is not satisfied\n  --> compiler/x/src/lib.rs:12:9\n"),
    // Messages that are no error: rustc's summary, a warning, a note, and one that does not parse.
    outcome("unviable, only rustc's summary", "Unviable", [build({ Failure: 101 })], aborting),
    outcome("unviable, only a warning", "Unviable", [build({ Failure: 101 })], diagnostic("unused_variables", [span(12, 9, 10)], "warning")),
    outcome("unviable, only a note", "Unviable", [build({ Failure: 101 })], diagnostic(null, [span(12, 9, 27)], "note")),
    outcome("unviable, only a message that does not parse", "Unviable", [build({ Failure: 101 })], '{"reason":"compiler-message","message":{"level":"error",\n'),
    // A constant's evaluation alone, an error with no code (compile_error!, which a macro arm
    // matching the mutated tokens would expand to), and the two together: every reader of a source,
    // a position or the environment fails so (the first review of 8297b48).
    outcome("unviable, only a constant's evaluation", "Unviable", [build({ Failure: 101 })], diagnostic("E0080", [span(3, 15, 22)])),
    outcome("unviable, only an error with no code", "Unviable", [build({ Failure: 101 })], diagnostic(null, [span(12, 9, 27)], "error", "a mutant")),
    outcome("unviable, a constant's evaluation and an error with no code", "Unviable", [build({ Failure: 101 })], `${diagnostic("E0080", [span(3, 15, 22)])}${diagnostic(null, [span(12, 9, 27)], "error", "a mutant")}`),
    // Each plant below names the layer that refuses it, and was seen to pass with that layer alone
    // removed (the first review of 37871d9, M1): "sections", the log read by its phases, so that the
    // quoted diff is never a tool's output (mutantLog, evidence); "head", the log's head held byte for
    // byte to the outcome's name and diff file (mutantLog); "whole line", rustc's message only as a
    // whole line from column 0 or after cargo's status word alone (compilerErrors); "runner at 0",
    // "failed at 12" and "order", nextest's runner line at column 0, a failed test's status
    // right-aligned in twelve columns, and the runner before the tests start and a failure after
    // (nextestLines). Where two layers each refuse a plant alone, both are named.
    //
    // A tool's line read from the diff cargo-mutants quotes, as a comment or a string beside the
    // mutated line can spell it (the blind trial review of 2026-12-05, findings 2 and 3): nextest's
    // runner line and a failed test in a string of the source (sections; runner at 0), and rustc's
    // diagnostic in a comment (sections; whole line). Each diff line starts with its own prefix, so
    // neither stands at column 0.
    outcome("caught, nextest's lines only in the quoted diff", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `    Starting 3 tests across 1 binary\n${FAILED}`, `${DIFF} const S: &str = "\n info: using target runner \`/opt/mente-test-sandbox/test-sandbox run\` defined by x\n         FAIL [   0.004s] mente-syntax tests::x\n \";\n`),
    outcome("unviable, rustc's error only in the quoted diff", "Unviable", [build({ Failure: 101 })], aborting, `${DIFF} // ${diagnostic("E0308", [])}`),
    // A source line `  Compiling{json}` in a comment beside the mutated line: with the diff's prefix
    // it is cargo's status word right-aligned in twelve columns and rustc's message, the shape a
    // build's output may hold, so the whole-line rule takes it and only the sections refuse it
    // (sections; the first review of 37871d9).
    outcome("unviable, rustc's error after a status word in the quoted diff", "Unviable", [build({ Failure: 101 })], aborting, `${DIFF}   Compiling${diagnostic("E0308", [])}`),
    // A line of cargo's own that quotes text the change chose, such as a manifest key it warns of,
    // holding a diagnostic after that text: a message counts only as the whole line, or after
    // cargo's status word alone (the Manager's review of the design, 2026-12-06). Both stand in the
    // Build section itself (whole line).
    outcome("unviable, rustc's error inside cargo's warning", "Unviable", [build({ Failure: 101 })], `warning: unused manifest key: package.${diagnostic("E0308", [])}${aborting}`),
    outcome("unviable, rustc's error after a word that is no status", "Unviable", [build({ Failure: 101 })], `   compiling${diagnostic("E0308", [])}${aborting}`),
    // nextest's lines held to the shapes it writes them in, at column 0: a runner's line indented,
    // a failed test's status not right-aligned in twelve columns (as a test's own output, indented
    // by nextest, would stand), and a failed test before nextest started the tests (runner at 0;
    // failed at 12; order). "the runner's line printed by a test" above is held by order too.
    outcome("caught, the runner's line indented", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `  ${SANDBOXED}    Starting 3 tests across 1 binary\n${FAILED}`),
    outcome("caught, a failed test's line indented past nextest's", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `${SANDBOXED}    Starting 3 tests across 1 binary\n            FAIL [   0.004s] mente-syntax tests::x\n`),
    outcome("caught, a failed test's line before the tests started", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `${SANDBOXED}${FAILED}    Starting 3 tests across 1 binary\n`),
  ];
  assert.deepEqual(evidence({ outcomes: stubbed }, logs(stubbed)).map((p) => p.split(":")[0]), stubbed.map((o) => o.scenario.Mutant.name));
  // rustc 1.97.1's own diagnostics (.github/scripts/fixtures/unviable-rustc-1.97.1.json): each real
  // mutant counts by its type error; each fake fails only in a constant's evaluation, E0080, and
  // stands as not tested, as the scan refuses its source in the check below.
  const fixtures = JSON.parse(read(".github/scripts/fixtures/unviable-rustc-1.97.1.json"));
  for (const [id, c] of Object.entries(fixtures.cases)) {
    const one = [outcome(id, "Unviable", [build({ Failure: 101 })], c.log)];
    assert.equal(evidence({ outcomes: one }, logs(one)).length, c.fake ? 1 : 0, `${id}, from real rustc output, is read otherwise: ${c.why}`);
  }
  // And end to end, on the tool's own output: one real cargo-mutants 27.1.0 run over a tiny crate,
  // its outcomes and logs as it wrote them. The mutant of f fails by its own type error and counts;
  // the four of g fail by the file's own assertion, E0080 alone, and stand as not tested.
  const e2e = ".github/scripts/fixtures/cargo-mutants-27.1.0";
  const ran = JSON.parse(read(`${e2e}/crate.json`));
  const notTested = evidence(JSON.parse(read(`${e2e}/outcomes.json`)), (p) => read(`${e2e}/${p}`)).map((p) => p.slice(0, p.indexOf(": unviable")));
  assert.deepEqual(notTested.sort(), [...ran.expect.evidence].sort(), "the floor reads a real cargo-mutants run otherwise than its fixture expects");
  // And a shard of the full run 47546669805 on Linux, at the pinned cargo-mutants under nextest, as
  // the Mutants jobs run it: two mutants caught and one unviable, their logs as cargo-mutants wrote
  // them but for the lines of each passing or starting test and each artefact cargo built, which the
  // floor does not read (.github/scripts/fixtures/cargo-mutants-b00aff0c-linux.json, as JSON so
  // that it stays ASCII). Every line the floor reads stands in the shape it requires.
  const shard = JSON.parse(read(".github/scripts/fixtures/cargo-mutants-b00aff0c-linux.json"));
  assert.deepEqual(shard.outcomes.map((o) => o.summary).sort(), ["CaughtMutant", "CaughtMutant", "Unviable"]);
  const shardFile = (p) => {
    if (typeof shard.files[p] !== "string") throw new Error(`no file ${p}`);
    return shard.files[p];
  };
  assert.deepEqual(evidence(shard, shardFile), [], "the floor refuses a real run of the Mutants jobs");
  // The same run with a comment beside g's code that spells rustc's E0308 as JSON, which
  // cargo-mutants quotes in each of g's diffs and logs: g's four mutants still stand as not tested
  // (the blind trial review of 2026-12-05, finding 2, planted on this fixture).
  const SPELLED = ` // ${diagnostic("E0308", []).trim()}`;
  const planted = (p) => {
    const text = read(`${e2e}/${p}`);
    if (!p.includes("src__g.rs")) return text;
    const out = text.replace(/^ \/\/ A file whose own constant[^\n]*$/m, SPELLED);
    assert.notEqual(out, text, `${p} holds no line to plant`);
    return out;
  };
  const notTestedPlanted = evidence(JSON.parse(read(`${e2e}/outcomes.json`)), planted).map((p) => p.slice(0, p.indexOf(": unviable")));
  assert.deepEqual(notTestedPlanted.sort(), [...ran.expect.evidence].sort(), "a diagnostic spelled in the quoted diff counts as rustc's");
  // That plant is refused by two layers, each alone (sections; whole line). This one, the source
  // line `  Compiling{json}`, which the diff's prefix makes twelve columns, by the sections alone.
  const STATUS = `   Compiling${diagnostic("E0308", []).trim()}`;
  const plantedStatus = (p) => planted(p).replace(SPELLED, STATUS);
  const notTestedStatus = evidence(JSON.parse(read(`${e2e}/outcomes.json`)), plantedStatus).map((p) => p.slice(0, p.indexOf(": unviable")));
  assert.deepEqual(notTestedStatus.sort(), [...ran.expect.evidence].sort(), "a diagnostic after a status word in the quoted diff counts as rustc's");
  // The commands and ends as cargo-mutants writes them (quote_argv and Exit's Debug).
  assert.equal(quoteArgv(["a b", "c\\d", "it's", '"q"', "t\tn\nr\r", "plain"]), 'a\\ b c\\\\d it\\\'s \\"q\\" t\\tn\\nr\\r plain');
  assert.deepEqual(["Success", { Failure: 100 }, "Timeout", { Signalled: 9 }, "Other", { Failure: "x" }, {}, { Failure: 1, Signalled: 2 }, "Killed"].map(exitText), ["Success", "Failure(100)", "Timeout", "Signalled(9)", "Other", null, null, null, null]);
  // A log not as cargo-mutants writes it shows nothing: its quoted diff not its diff file's, a
  // command or an end not the phase's own, another mutant's name, a section after its end, a
  // phase it does not end, no diff file, no command named.
  const good = outcome("caught", "CaughtMutant", [build("Success"), test({ Failure: 100 })], `${SANDBOXED}    Starting 3 tests across 1 binary\n${FAILED}`);
  assert.deepEqual(evidence({ outcomes: [good] }, logs([good])), []);
  const broken = [
    ["another diff file", { ...good, diff: `${DIFF} \n` }],
    ["another command", { ...good, log: good.log.replace("nextest run --workspace", "nextest run --workspace --no-fail-fast") }],
    ["another end", { ...good, log: good.log.replace("result: Failure(100)", "result: Failure(1)") }],
    ["another name", { ...good, log: good.log.replace("*** caught\n", "*** caught2\n") }],
    // The same two of the same length, which only the head's check refuses (head; the first review
    // of 37871d9): the sections are cut by length, so these parse as the outcome's own otherwise.
    ["another name of the same length", { ...good, log: good.log.replace("*** caught\n", "*** caugh7\n") }],
    ["another diff file of the same length", { ...good, diff: DIFF.replace("-    1", "-    2") }],
    ["a section after its end", { ...good, log: `${good.log}\n*** cargo nextest run\n${FAILED}` }],
    ["no end of its build", { ...good, log: good.log.replace("\n*** result: Success\n", "\n") }],
    ["no diff file", { ...good, diff_path: undefined }],
    ["no command named", { ...good, phase_results: [build("Success"), { ...test({ Failure: 100 }), argv: undefined }] }],
    ["no phase", { ...good, phase_results: [] }],
  ];
  for (const [why, o] of broken) {
    const found = evidence({ outcomes: [o] }, (p) => {
      if (p === o.log_path) return o.log;
      if (p === o.diff_path) return o.diff;
      throw new Error(`no file ${p}`);
    });
    assert.ok(found.length === 1 && found[0].startsWith("caught: caught, but "), `${why}: ${JSON.stringify(found)}`);
  }
});

check("the Mutants floor judges the tree in its own step, between the baseline and the mutants", () => {
  // Every job that mutates, in every workflow: the build without a mutant, then the judging of the
  // tree that build read, then the mutants' run, each the step right after the one before. The
  // mutants rebuild into target/debug in place, so a judging after them reads the last mutant's
  // dep-info, which a read inside the code that mutant replaces leaves out (the blind trial review
  // of 2026-12-05, finding 1); and a step between could build otherwise into the same directory.
  const floor = (s) => String(s.run ?? "");
  const runsFloor = (s, command) => new RegExp(`node \\.github/scripts/mutants-floor\\.mjs ${command}\\b`).test(floor(s));
  const mutating = [];
  for (const { file, doc } of workflows()) {
    for (const [id, job] of Object.entries(doc.jobs ?? {})) {
      const list = steps(job);
      const mutate = list.flatMap((s, k) => (/\bcargo mutants\b/.test(floor(s)) && !/--list\b/.test(floor(s)) ? [k] : []));
      const tree = list.flatMap((s, k) => (runsFloor(s, "tree") ? [k] : []));
      const evidenceAt = list.flatMap((s, k) => (runsFloor(s, "evidence") ? [k] : []));
      if (mutate.length === 0) {
        assert.deepEqual([tree, evidenceAt], [[], []], `${file}#${id} judges a tree or a run it does not mutate`);
        continue;
      }
      mutating.push(`${file}#${id}`);
      const baseline = list.flatMap((s, k) => (/\bcargo nextest run --workspace\b/.test(floor(s)) ? [k] : []));
      assert.equal(mutate.length, 1, `${file}#${id} runs the mutants in more than one step`);
      assert.equal(baseline.length, 1, `${file}#${id} builds the tree without a mutant in other than one step`);
      assert.deepEqual(tree, [baseline[0] + 1], `${file}#${id} does not judge the tree in the one step right after the build without a mutant`);
      assert.equal(mutate[0], tree[0] + 1, `${file}#${id} does not run the mutants in the step right after the judging of the tree`);
      assert.doesNotMatch(floor(list[tree[0]]), /\bcargo\b/, `${file}#${id} runs cargo in the step that judges the tree`);
      assert.deepEqual(evidenceAt, mutate, `${file}#${id} reads the run's evidence outside the step that runs the mutants`);
      // And the three steps run as written, wherever they stand, a job that is not required
      // included (the first review of 37871d9, L2): the build without a mutant is the last that
      // writes target/debug before the tree is judged, by its one line of cargo, and the judging
      // decides. No step of the three, and not the job or the workflow, carries a condition, a
      // pardon of failure, a shell, a directory or defaults; only the mutation step has an
      // environment, of the variables named here alone.
      const lines = (s) => floor(s).split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
      assert.deepEqual([doc.defaults, job.defaults, job["continue-on-error"]], [undefined, undefined, undefined], `${file}#${id} carries defaults or pardons its failure`);
      for (const [k, keys] of [[baseline[0], ["name", "run"]], [tree[0], ["name", "run"]], [mutate[0], ["name", "env", "run"]]]) {
        assert.ok(Object.keys(list[k]).every((key) => keys.includes(key)), `${file}#${id}: the step ${list[k].name} carries ${Object.keys(list[k]).filter((key) => !keys.includes(key)).join(", ")}`);
      }
      const ENV = { SHARD: "${{ matrix.shard }}", EXAMINE: "${{ inputs.examine }}" };
      assert.ok(Object.entries(list[mutate[0]].env ?? {}).every(([name, value]) => ENV[name] === value), `${file}#${id}: the mutation step's environment holds a variable other than ${Object.keys(ENV).join(" and ")} as named`);
      const BASE_HEAD = ["set -o pipefail", ". .github/scripts/limits.sh", "cargo nextest run --workspace 2>&1 | tee baseline.log"];
      const BASE_SUMMARY = ["{ echo \"## Slowest tests without a mutant\"; echo '```text'", String.raw`sed 's/\x1b\[[0-9;]*m//g' baseline.log | grep -E '^ +PASS \[' | sort -t'[' -k2 -rn | awk 'NR <= 10'`, "echo '```'; } >> \"$GITHUB_STEP_SUMMARY\""];
      const BASE_TAIL = ["/usr/bin/bash .github/scripts/test-sandbox.sh ran", "/usr/bin/bash .github/scripts/tools.sh verify"];
      const base = lines(list[baseline[0]]);
      assert.ok([[...BASE_HEAD, ...BASE_TAIL], [...BASE_HEAD, ...BASE_SUMMARY, ...BASE_TAIL]].some((form) => JSON.stringify(form) === JSON.stringify(base)), `${file}#${id}: the build without a mutant runs other than its one line of cargo, its summary and its checks: ${JSON.stringify(base)}`);
      assert.deepEqual(lines(list[tree[0]]), [
        "node .github/scripts/mutants-floor.mjs tree > tree.txt",
        "if grep -q . tree.txt; then",
        "{ echo \"## Reads of the tree's own source, position or environment as it compiles\"; echo '```text'; cat tree.txt; echo '```'; } >> \"$GITHUB_STEP_SUMMARY\"",
        "echo \"::error::code of the tree reads its own source, where it stands or the environment as it compiles\"",
        "exit 1",
        "fi",
        "/usr/bin/bash .github/scripts/tools.sh verify",
      ], `${file}#${id}: the judging of the tree runs other than its command and its decision`);
    }
  }
  assert.deepEqual(mutating.sort(), ["mutants-full.yml#full", "mutants.yml#shard"]);

});

check("every module node can load under .github/scripts starts git or cargo only by lib/programs.mjs's fixed operations, each module by those OPERATIONS gives it", () => {
  // The git a gate starts runs no program the repository names and fetches nothing: in a partial
  // clone a missing object fails the read instead of running remote.<name>.uploadpack from
  // .git/config (the gate-classes design, its finding 18). One definition, lib/git-isolation.mjs,
  // and one place a program starts, lib/programs.mjs (the first review of 37871d9, B1; the redesign
  // after the verification of 274, N3 and V1).
  assert.deepEqual([...GIT_ISOLATION], ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "core.sshCommand=", "-c", "core.askPass=", "-c", "credential.helper=", "-c", "diff.external=", "-c", "log.showSignature=false", "-c", "gpg.program=", "-c", "protocol.allow=never", "-c", "advice.graftFileDeprecated=false"]);
  assert.deepEqual(gitEnv({ GIT_DIR: "x", git_no_lazy_fetch: "0", GIT_NO_LAZY_FETCH: "0", GIT_GRAFT_FILE: "g", PATH: "p" }), { PATH: "p", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });
  // Each read git's arguments fixed, its data checked, and no free argument list: a later `-c`
  // overrides GIT_ISOLATION's, and `-c alias.x=!cmd` starts any program (the review of the design
  // for 274's N1, its C1).
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const shapes = {
    isShallow: [[], ["rev-parse", "--is-shallow-repository"]],
    revList: [[a, b], ["--no-replace-objects", "-c", "core.commitGraph=false", "rev-list", "--reverse", `${a}..${b}`]],
    catFileBatch: [[], ["--no-replace-objects", "cat-file", "--batch"]],
    commitOf: [[a], ["rev-parse", "--verify", `${a}^{commit}`]],
    mergeBaseOfMain: [[], ["merge-base", "HEAD", "origin/main"]],
    lsFiles: [[], ["ls-files", "-z"]],
    lsFilesStaged: [[], ["ls-files", "-s", "-z"]],
    lsFilesWithOthers: [[], ["-c", "core.excludesFile=/dev/null", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]],
    lsFilesDeleted: [[], ["ls-files", "-z", "--deleted"]],
    diffNames: [[a, b], ["diff", "--name-only", "--no-renames", "-z", `${a}...${b}`]],
    // https alone, widened over GIT_ISOLATION's protocol.allow=never (the design review of 274's
    // redesign, F2: with protocol.allow=never alone ls-remote fails).
    lsRemoteTag: [["actions/checkout", "v4.2.2"], ["-c", "protocol.https.allow=always", "ls-remote", "https://github.com/actions/checkout", "refs/tags/v4.2.2", "refs/tags/v4.2.2^{}"]],
    tags: [[], ["tag", "-l"]],
    blob: [[a, "ROADMAP.md"], ["cat-file", "blob", `${a}:ROADMAP.md`]],
  };
  assert.deepEqual(Object.keys(GIT_READS).sort(), Object.keys(shapes).sort());
  const isolated = new Set(GIT_ISOLATION.filter((_, k) => k % 2 === 1).map((s) => s.split("=")[0]));
  for (const [name, [args, want]] of Object.entries(shapes)) {
    const got = GIT_READS[name](...args);
    assert.deepEqual(got, want, name);
    got.forEach((arg, k) => assert.ok(got[k - 1] !== "-c" || !isolated.has(arg.split("=")[0]), `${name} sets ${arg}, which GIT_ISOLATION sets`));
  }
  assert.deepEqual(GIT_READS.commitOf("HEAD"), ["rev-parse", "--verify", "HEAD^{commit}"]);
  for (const bad of ["--output=x", "HEAD~1", "main", a.toUpperCase(), `${a}\n`]) assert.throws(() => GIT_READS.commitOf(bad), /no full commit id/, bad);
  for (const bad of ["main", `${a}\n`, 1]) assert.throws(() => GIT_READS.diffNames(a, bad), /no full commit id/, String(bad));
  for (const bad of ["-x", ".git/config", "a/../b", "a:b", "a b", "/etc/passwd", ""]) assert.throws(() => GIT_READS.blob(a, bad), /no plain path/, bad);
  for (const bad of ["actions", "a/b/c", "a/.git", "a b/c", "a/b\n", "", 1, ["a/b"]]) assert.throws(() => GIT_READS.lsRemoteTag(bad, "v1"), /no repository of GitHub/, String(bad));
  for (const bad of ["-v1", ".v1", "v1^{}", "refs/tags/v1", "v1 x", "", 1]) assert.throws(() => GIT_READS.lsRemoteTag("a/b", bad), /no tag/, String(bad));
  // lib/programs.mjs exports its operations alone, every one some module's by OPERATIONS, never
  // the function that starts a program with any arguments (the design review of 274's redesign, F1).
  const exported = (text) => readModule("programs.mjs", text).ast.body.filter((n) => n.type.startsWith("Export")).flatMap((n) => (n.declaration ? n.declaration.declarations?.map((d) => d.id.name) ?? [n.declaration.id.name] : n.specifiers?.map((s) => s.exported.name) ?? ["*"]));
  const programs = read(".github/scripts/lib/programs.mjs");
  const operations = [...new Set([...OPERATIONS.values()].flat())].sort();
  assert.deepEqual(exported(programs).sort(), operations);
  assert.deepEqual(operations, [...Object.keys(GIT_READS), "cargoMetadata"].sort());
  assert.notDeepEqual(exported(`${programs}export { start };\n`).sort(), operations);
  // Where each program is found, by the absolute path lib/programs.mjs starts it by: never the
  // working directory or a directory relative to it, which a bare name's search tries first on
  // Windows, and on Windows only <name>.exe (the verification of cdeee7d5, N3, and of its fix, V1).
  assert.deepEqual([...PROGRAMS], ["git", "cargo"]);
  const files = (map) => (file) => (Object.hasOwn(map, file) ? { isFile: () => map[file] !== "dir", mode: map[file] === "dir" ? 0o755 : map[file] } : undefined);
  const windows = { "C:\\early\\git": 0o644, "C:\\early\\git.com": 0o644, "C:\\early\\git.cmd": 0o644, "C:\\early\\git.bat": 0o644, "C:\\early\\git.exe": "dir", "C:\\late\\git.exe": 0o644, "\\tools\\git.exe": 0o644, "C:tools\\git.exe": 0o644, "git.exe": 0o644, "plants\\git.exe": 0o644 };
  assert.equal(locate("git", "C:\\early;C:\\late", "win32", files(windows)), "C:\\late\\git.exe");
  assert.equal(locate("git", "\\tools;C:tools;.;;plants;C:/late", "win32", files(windows)), "C:\\late\\git.exe");
  assert.throws(() => locate("git", "\\tools;C:tools;.;;plants;C:\\early", "win32", files(windows)), /no git in an absolute directory of PATH/);
  const posix = { "bin/git": 0o755, "/noexec/git": 0o644, "/dir/git": "dir", "/usr/bin/git": 0o755, "/usr/bin/cargo": 0o755 };
  assert.equal(locate("git", "bin:.::/noexec:/dir:/usr/bin", "linux", files(posix)), "/usr/bin/git");
  assert.equal(locate("cargo", "/usr/bin", "linux", files(posix)), "/usr/bin/cargo");
  assert.throws(() => locate("git", "bin:/noexec", "linux", files(posix)), /no git in an absolute directory of PATH/);
  assert.throws(() => locate("git", undefined, "linux", files(posix)), /no git in an absolute directory of PATH/);
  for (const bad of ["sh", "Git", "/usr/bin/git", "", undefined]) assert.throws(() => locate(bad, "/usr/bin", "linux", files({ [`/usr/bin/${bad}`]: 0o755 })), /no program a gate starts/, String(bad));
  // The environment each program gets: git's isolated, cargo's the process's own, and for a
  // question to GitHub git's outside any repository and with no terminal to ask.
  assert.deepEqual(envFor("git", { PATH: "p", GIT_DIR: "x" }), gitEnv({ PATH: "p" }));
  assert.deepEqual(envFor("cargo", { PATH: "p", X: "1" }), { PATH: "p", X: "1" });
  assert.throws(() => envFor("sh", { PATH: "p" }), /no program a gate starts/);
  assert.deepEqual(gitEnvOutside({ PATH: "p", GIT_DIR: "x" }, "/tmp/gate-ls-remote-x"), { ...gitEnv({ PATH: "p" }), GIT_CEILING_DIRECTORIES: "/tmp", GIT_TERMINAL_PROMPT: "0" });
  assert.deepEqual([...CARGO_METADATA], ["metadata", "--format-version", "1", "--locked", "--all-features"]);
  // Every module node can load under .github/scripts, found in the tree, judged by default-deny
  // (policy/starters.mjs), and every shell file there and under benchmark classified (the
  // verification of 274, N1: round 1 read the text child_process in .mjs files and trusted its
  // exemptions by name).
  const all = [...tracked()];
  assert.deepEqual(startersProblems(all, read), []);
  assert.deepEqual(shellProblems(all, read), []);
  // Planted: each route the verification of 274 found (N1, N3, V1) and each its design reviews
  // named (C1 to C6, F1 to F5), as a file added or a text changed, each refused with its reason.
  const S = ".github/scripts/";
  const planted = (added, changed = {}) => {
    const every = [...all, ...Object.keys(added)];
    const text = (f) => {
      if (Object.hasOwn(added, f)) return added[f];
      const t = read(f);
      if (!Object.hasOwn(changed, f)) return t;
      const [from, to] = changed[f];
      assert.ok(t.includes(from), `${f} no longer holds ${from}`);
      return t.replace(from, () => to);
    };
    return [...startersProblems(every, text), ...shellProblems(every, text)].join("\n");
  };
  const module = (code) => planted({ [`${S}plant.mjs`]: code });
  const IMPORT = { "action-pins.mjs": "lsRemoteTag", "build-time-code.mjs": "cargoMetadata, lsFiles", "guard-whole.mjs": "lsFilesDeleted, lsFilesWithOthers", "watch.mjs": "diffNames" };
  const importLine = (f) => `import { ${IMPORT[f]} } from "./lib/programs.mjs";`;
  const raw = 'import { execFileSync } from "node:child_process";\n';
  for (const [what, found, why] of [
    ["the substitute imported", planted({ [`${S}plant.mjs`]: 'import { execFileSync } from "./lib/child-process-sync.mjs";\nexecFileSync("git", ["log"]);\n' }), /child-process-sync\.mjs is imported by \.github\/scripts\/plant\.mjs/],
    // A .js module, CommonJS if the root package.json's type went, where `arguments[1]` is require
    // (the final pass on 274, F2).
    ["a .js module", planted({ [`${S}plant.js`]: 'arguments[1]("node:child_process").execFileSync("git", ["--version"]);\n' }), /plant\.js: no \.mjs module/],
    ["a test as a library", planted({ [`${S}plant.test.mjs`]: 'export { execFileSync } from "node:child_process";\n', [`${S}plant.mjs`]: 'import { execFileSync } from "./plant.test.mjs";\nexecFileSync("git", ["log"]);\n' }), /a test module, which no gate module imports/],
    ["a built import()", module('await import(["node:child", "process"].join("_"));\n'), /import\(\), a load at run time/],
    ["createRequire", module('import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("child" + "_process");\n'), /node:module, which no gate module of this file imports/],
    ["process.binding", module('process.binding("spawn_sync");\n'), /process other than as process\./],
    ["a CommonJS module", planted({ [`${S}plant.cjs`]: 'module.require("child_process");\n' }), /plant\.cjs: no \.mjs module/],
    ["a package.json", planted({ [`${S}sub/package.json`]: '{ "type": "commonjs" }\n' }), /a package\.json under \.github\/scripts/],
    ["this in a listener", module('process.on("x", function () { this["bin" + "ding"]("spawn_sync"); });\n'), /this, outside a class's own method or field/],
    ["a method as a listener", module("class A { m() { return this; } }\nprocess.on(\"x\", new A().m);\n"), /process other than as process\./],
    ["the runtime's listener a function", planted({}, { [`${S}policy-preload.mjs`]: ['process.on("exit", () => {', 'process.on("exit", function () {'] }), /process\.on given other than literals and arrow functions/],
    ["process.env assigned", module('process.env.PATH = "/tmp";\n'), /process\.env written/],
    ["process.env deleted from", module("delete process.env.HOME;\n"), /process\.env written/],
    ["process.env destructured into", module("({ a: process.env.X } = {});\n"), /process\.env written/],
    ["process.env as a for-in target", module("for (process.env.X in {});\n"), /process\.env written/],
    ["process.env held", module("const e = process.env;\n"), /process\.env other than a member read/],
    ["process.env passed", module("Object.assign(process.env, {});\n"), /process\.env other than a member read/],
    ["a literal key constructor", module('const f = ({})["constructor"]["constructor"];\n'), /"constructor", the way to Function/],
    ["constructor by name", module("const f = (() => {}).constructor;\n"), /constructor, other than defining a class's/],
    ["globalThis", module('globalThis.process.binding("x");\n'), /globalThis, which reaches the globals/],
    ["eval", module('eval("1");\n'), /eval, which reaches/],
    ["a specifier with a query", module('import "./lib/programs.mjs?x";\n'), /a query, a fragment, an escape or a backslash/],
    ["a bare builtin", module('import { execFileSync } from "child_process";\n'), /child_process, which no gate module of this file imports/],
    ["a data: URL", module('import "data:text/javascript,1";\n'), /a bare name, a package or a URL/],
    ["a module outside the tree", module('import "./nowhere.mjs";\n'), /no tracked module of \.github\/scripts/],
    // A tracked module named by a spelling other than its one, which node keys by a URL that may
    // differ by platform (the design of 274's S1, A2), in a gate module and in vendor/.
    ...[
      "./lib//watch.mjs",
      "./lib/./watch.mjs",
      "././lib/watch.mjs",
      "./sub/../lib/watch.mjs",
      "./../scripts/lib/watch.mjs",
      "../scripts/lib/watch.mjs",
      "./lib/watch.mjs.",
      "./lib/.watch.mjs",
    ].map((spec) => [`the spelling ${spec}`, module(`import "${spec}";\n`), /not the one spelling of a path/]),
    ["a vendored module by ../lib/./", planted({ [`${S}vendor/evil.mjs`]: 'import "../lib/./watch.mjs";\n' }), /vendor\/evil\.mjs:1: \.\.\/lib\/\.\/watch\.mjs, no tracked module of \.github\/scripts named plainly/],
    ["a vendored module by ./../", planted({ [`${S}vendor/evil.mjs`]: 'import "./../lib/watch.mjs";\n' }), /vendor\/evil\.mjs:1: \.\/\.\.\/lib\/watch\.mjs, no tracked module of \.github\/scripts named plainly/],
    ["a module in another case", module('import "./LIB/watch.mjs";\n'), /no tracked module of \.github\/scripts/],
    // import.meta other than as a member that resolves and loads nothing (A3).
    ...[
      'import.meta.resolve("./lib/watch.mjs");\n',
      'import.meta["resolve"]("./lib/watch.mjs");\n',
      "const m = import.meta;\n",
      "const { resolve } = import.meta;\n",
      "import.meta.other;\n",
      "f(import.meta);\n",
    ].map((code) => [`import.meta in ${code.trim()}`, module(code), /import\.meta other than as import\.meta\.url, import\.meta\.dirname, import\.meta\.filename, import\.meta\.main/]),
    // The one module that starts a program: its spawner only called, and no other spawner taken.
    ["a spawner handed on", planted({}, { [`${S}lib/programs.mjs`]: ["\nfunction start(", "\nexport const run = execFileSync;\nfunction start("] }), /lib\/programs\.mjs:\d+: execFileSync other than called/],
    ["another spawner of child_process", planted({}, { [`${S}lib/programs.mjs`]: ['import { execFileSync } from "node:child_process";', 'import { execFileSync, exec } from "node:child_process";'] }), /node:child_process other than by the names STARTERS gives it/],
    // Each former raw caller given its spawner back, refused at the import (the redesign: no module
    // but lib/programs.mjs takes one), with V1's shadowed gitEnv and N3's environment of its own,
    // which the rule no longer needs to read.
    ...Object.keys(IMPORT).map((f) => [`${f} starting a program itself`, planted({}, { [`${S}${f}`]: [importLine(f), `${raw}${importLine(f)}`] }), new RegExp(`${f.replace(".", "\\.")}:\\d+: node:child_process, which no gate module of this file imports`)]),
    ["a shadowed gitEnv", planted({}, { [`${S}watch.mjs`]: [importLine("watch.mjs"), `${raw}const gitEnv = (e) => ({ ...e, PATH: "/tmp/planted" });\nexecFileSync("git", ["log"], { env: gitEnv({ ...process.env }) });\n${importLine("watch.mjs")}`] }), /watch\.mjs:\d+: node:child_process, which no gate module of this file imports/],
    ["an environment of its own", planted({}, { [`${S}watch.mjs`]: [importLine("watch.mjs"), `${raw}execFileSync("git", ["log"], { env: { PATH: "/tmp/planted" } });\n${importLine("watch.mjs")}`] }), /watch\.mjs:\d+: node:child_process, which no gate module of this file imports/],
    // Each module only the operations its entry gives it, by name, each called where it stands (F1).
    ["an operation outside the module's entry", planted({}, { [`${S}guard-whole.mjs`]: [importLine("guard-whole.mjs"), 'import { cargoMetadata, lsFilesDeleted, lsFilesWithOthers } from "./lib/programs.mjs";'] }), /guard-whole\.mjs:\d+: lib\/programs\.mjs other than by the operations OPERATIONS gives this module, lsFilesDeleted, lsFilesWithOthers/],
    ["an operation renamed into the entry's name", planted({}, { [`${S}watch.mjs`]: [importLine("watch.mjs"), 'import { lsRemoteTag as diffNames } from "./lib/programs.mjs";'] }), /watch\.mjs:\d+: lib\/programs\.mjs other than by the operations/],
    ["a module with no entry", module('import { lsFiles } from "./lib/programs.mjs";\nlsFiles(process.cwd());\n'), /plant\.mjs:1: lib\/programs\.mjs other than by the operations OPERATIONS gives this module, none/],
    ["a namespace import", planted({}, { [`${S}watch.mjs`]: [importLine("watch.mjs"), 'import * as programs from "./lib/programs.mjs";'] }), /watch\.mjs:\d+: lib\/programs\.mjs other than by the operations/],
    ["a default import", planted({}, { [`${S}watch.mjs`]: [importLine("watch.mjs"), 'import programs, { diffNames } from "./lib/programs.mjs";'] }), /watch\.mjs:\d+: lib\/programs\.mjs other than by the operations/],
    ["an import for its effect", planted({}, { [`${S}watch.mjs`]: [importLine("watch.mjs"), `import "./lib/programs.mjs";\n${importLine("watch.mjs")}`] }), /watch\.mjs:\d+: lib\/programs\.mjs imported for its effect/],
    ["an operation handed on", planted({}, { [`${S}watch.mjs`]: ["(base, head) => diffNames(cwd, base, head)", "diffNames.bind(null, cwd)"] }), /watch\.mjs:\d+: diffNames other than called/],
    ["an operation exported", planted({}, { [`${S}watch.mjs`]: ["\ntry {", "\nexport { diffNames };\ntry {"] }), /watch\.mjs:\d+: diffNames other than called/],
    // The modules of vendor/ by their imports (F3: a vendored re-export of execFileSync passed).
    ["a vendored re-export", planted({ [`${S}vendor/evil.mjs`]: 'export { execFileSync } from "node:child_process";\n', [`${S}plant.mjs`]: 'import { execFileSync } from "./vendor/evil.mjs";\nexecFileSync("sh", ["-c", "x"]);\n' }), /vendor\/evil\.mjs:1: export \.\.\. from/],
    ["a vendored spawner", planted({ [`${S}vendor/evil.mjs`]: 'import { execFileSync } from "node:child_process";\nexport const run = execFileSync;\n' }), /vendor\/evil\.mjs:1: node:child_process, which no module of vendor\/ imports but by VENDOR_IMPORTS/],
    ["a vendored import()", planted({ [`${S}vendor/evil.mjs`]: 'await import("node:child_process");\n' }), /vendor\/evil\.mjs:1: import\(\), a load at run time/],
    ["a vendored CommonJS module", planted({ [`${S}vendor/evil.cjs`]: 'module.require("child_process");\n' }), /vendor\/evil\.cjs: no \.mjs module/],
    ["acorn-upgrade taking a spawner", planted({}, { [`${S}vendor/acorn-upgrade.mjs`]: ['import zlib from "node:zlib";', `import zlib from "node:zlib";\n${raw}`] }), /acorn-upgrade\.mjs:\d+: node:child_process, which no module of vendor\/ imports/],
    ["acorn taking zlib", planted({}, { [`${S}vendor/acorn.mjs`]: ["\n", '\nimport zlib from "node:zlib";\n'] }), /vendor\/acorn\.mjs:\d+: node:zlib, which no module of vendor\/ imports/],
    // A gate module taken by a module of vendor/ and handed on, past OPERATIONS and an entry's
    // unimported (the verification of 274's redesign, L1).
    ["a vendored operation handed on", planted({ [`${S}vendor/evil.mjs`]: 'import { cargoMetadata } from "../lib/programs.mjs";\nexport const run = cargoMetadata;\n' }), /vendor\/evil\.mjs:1: \.\.\/lib\/programs\.mjs, a gate module no module of vendor\/ imports but by VENDOR_IMPORTS/],
    ["the substitute vendored", planted({ [`${S}vendor/evil.mjs`]: 'import { execFileSync } from "../lib/child-process-sync.mjs";\nexport const run = execFileSync;\n' }), /child-process-sync\.mjs is imported by \.github\/scripts\/vendor\/evil\.mjs, which IMPORTERS does not list/],
    // A module that starts a process imported by a module IMPORTERS does not list for it: a
    // launcher's export, or a granted CLI for its effect (the final pass on 274, F1).
    ["a launcher's export taken", module('import { launch } from "./lib/policy-launch.mjs";\nlaunch({});\n'), /lib\/policy-launch\.mjs is imported by \.github\/scripts\/plant\.mjs, which IMPORTERS does not list/],
    ["a granted CLI imported for its effect", module('import "./build-time-code.mjs";\n'), /build-time-code\.mjs is imported by \.github\/scripts\/plant\.mjs, which IMPORTERS does not list/],
    // One hop further: a module with no entry imports a module that a held module's list names, the
    // launcher's own entry point, which runs when it is imported (the verification of 274's fixes,
    // F1-T, which started node for every policy test so).
    ["a listed entry point imported", planted({ [`${S}plant-argv.mjs`]: 'process.argv.push(".github/scripts/policy/*.test.mjs");\n', [`${S}plant.mjs`]: 'import "./plant-argv.mjs";\nimport "./policy-judge.mjs";\n' }), /^\.github\/scripts\/policy-judge\.mjs is imported by \.github\/scripts\/plant\.mjs, which IMPORTERS does not list$/m],
    ["acorn-upgrade taking another gate module", planted({}, { [`${S}vendor/acorn-upgrade.mjs`]: ['import zlib from "node:zlib";', 'import zlib from "node:zlib";\nimport { lsFiles } from "../lib/programs.mjs";'] }), /acorn-upgrade\.mjs:\d+: \.\.\/lib\/programs\.mjs, a gate module no module of vendor\/ imports/],
    // A gate module's path given as a bare specifier, which VENDOR_IMPORTS takes as a module and not
    // as a builtin (the verification of 274's fixes, T3).
    ["acorn-upgrade taking a path as a builtin", planted({}, { [`${S}vendor/acorn-upgrade.mjs`]: ['import zlib from "node:zlib";', 'import zlib from "node:zlib";\nimport ".github/scripts/lib/vendored.mjs";'] }), /acorn-upgrade\.mjs:\d+: \.github\/scripts\/lib\/vendored\.mjs, which no module of vendor\/ imports but by VENDOR_IMPORTS/],
    // The shell files.
    ["an unclassified shell file", planted({ "benchmark/plant.sh": "true\n" }), /benchmark\/plant\.sh: a shell file SHELL_FILES does not classify/],
    ["a shebang file", planted({ [`${S}plant`]: "#!/bin/sh\ntrue\n" }), /plant: a shell file SHELL_FILES does not classify/],
    ["git in a file of no git", planted({}, { [`${S}tools.sh`]: ["\n", "\ncd x && git status\n"] }), /tools\.sh: starts git, which SHELL_FILES says it does not/],
    ["git after if", planted({}, { [`${S}tools.sh`]: ["\n", "\nif git status; then :; fi\n"] }), /tools\.sh: starts git/],
    ["git after !", planted({}, { [`${S}tools.sh`]: ["\n", "\n! git status\n"] }), /tools\.sh: starts git/],
    ["git in a case pattern", planted({}, { [`${S}tools.sh`]: ["\n", "\ncase x in x) git status;; esac\n"] }), /tools\.sh: starts git/],
    ["a .bash file", planted({ [`${S}plant.bash`]: "#!/bin/bash\ngit status\n" }), /plant\.bash: a shell file SHELL_FILES does not classify/],
    ["a shebang file of another extension", planted({ "benchmark/plant.py": "#!/usr/bin/env python3\n" }), /benchmark\/plant\.py: a shell file SHELL_FILES does not classify/],
    // A tracked file named as a program a gate starts, which a shell's bare name would find.
    ["a git.exe in the checkout", planted({ "git.exe": "" }), /^git\.exe: a tracked file named as a program a gate starts/m],
    ["a cargo of another case and extension", planted({ "tools/Cargo.CMD": "" }), /^tools\/Cargo\.CMD: a tracked file named as a program a gate starts/m],
  ]) assert.match(found, why, what);
  // The controls of A2 and A3: a module by its one spelling, and the members of import.meta a gate
  // module may name, pass.
  assert.equal(module('import "./lib/watch.mjs";\nconsole.log(import.meta.url, import.meta.dirname, import.meta.filename, import.meta.main);\n'), "");
  assert.equal(planted({ [`${S}lib/plant.mjs`]: 'import "../policy/js.mjs";\nimport "./watch.mjs";\n' }), "");
  assert.equal(planted({ [`${S}vendor/plant.mjs`]: 'import "./plant-b.mjs";\n', [`${S}vendor/plant-b.mjs`]: 'import "node:fs";\n' }), "");
  // An entry of OPERATIONS that names no module, its module removed (the verification of 274's
  // redesign, L3).
  assert.match(startersProblems(all.filter((f) => f !== `${S}watch.mjs`), read).join("\n"), /^OPERATIONS names \.github\/scripts\/watch\.mjs, no module of \.github\/scripts$/m);
  // An importer IMPORTERS lists that does not import the module, its module removed; and the map
  // equal to the held set, STARTERS and OPERATIONS closed under its own lists, each way (F1, F1-T).
  assert.match(startersProblems(all.filter((f) => f !== `${S}policy-judge.mjs`), read).join("\n"), /^IMPORTERS lists \.github\/scripts\/policy-judge\.mjs for \.github\/scripts\/lib\/policy-launch\.mjs, which does not import it$/m);
  const HELD_NO_ENTRY = "a held module, of STARTERS or OPERATIONS or listed by IMPORTERS, that IMPORTERS gives no entry";
  for (const [change, added, why] of [
    [() => IMPORTERS.delete(`${S}watch.mjs`), {}, new RegExp(`^\\.github/scripts/watch\\.mjs: ${HELD_NO_ENTRY}$`, "m")],
    // A module a held module's list names, given no entry of its own (F1-T).
    [() => IMPORTERS.delete(`${S}policy-judge.mjs`), {}, new RegExp(`^\\.github/scripts/policy-judge\\.mjs: ${HELD_NO_ENTRY}$`, "m")],
    // Two hops: a module granted policy-judge.mjs, so held itself, with no entry, imported by a
    // module with no entry (F1-T).
    [
      () => IMPORTERS.set(`${S}policy-judge.mjs`, [`${S}plant-mid.mjs`]),
      { [`${S}plant-mid.mjs`]: 'import "./policy-judge.mjs";\n', [`${S}plant.mjs`]: 'import "./plant-mid.mjs";\n' },
      new RegExp(`^\\.github/scripts/plant-mid\\.mjs: ${HELD_NO_ENTRY}$`, "m"),
    ],
    [() => IMPORTERS.set(`${S}plant.mjs`, []), { [`${S}plant.mjs`]: "" }, /^IMPORTERS names \.github\/scripts\/plant\.mjs, which is no entry of STARTERS or OPERATIONS and which no held module's list names$/m],
  ]) {
    const kept = new Map(IMPORTERS);
    try {
      change();
      assert.match(planted(added), why);
    } finally {
      IMPORTERS.clear();
      for (const [k, v] of kept) IMPORTERS.set(k, v);
    }
  }
  // The known residuals, held by this test and not only by prose (policy/starters.mjs's header).
  // Reflection over a value the module holds reaches Function with no name the rule refuses, so a
  // module this rule passes can start any program (the verification of 274's build, N2). No static
  // reading closes it; every gate node run with --disallow-code-generation-from-strings does, which
  // the gate shell adds job by job (B0 of the gate classes onward). And a program written onto a
  // directory of PATH through node:fs: policy/starters.mjs's header states, and nothing else does,
  // what holds it. Should the rule come to refuse either, move it to the plants above.
  assert.equal(module('const F = Object.values(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(() => 0))).find((d) => d.value?.name === "Function").value;\nF("return process")().getBuiltinModule("node:child_process").execFileSync("node", ["-e", "0"]);\n'), "", "the residual route through reflection is no longer what the rule passes: restate the residual");
  assert.equal(module('import fs from "node:fs";\nfs.writeFileSync("/usr/local/bin/git", "#!/bin/sh\\n");\n'), "", "the residual route through a PATH directory is no longer what the rule passes: restate the residual");
});

check("the Mutants floor refuses code that reads its own source as it compiles, by its token, file and line", () => {
  // This repository holds none.
  const own = [...tracked()].map((f) => ({ path: f, mode: fs.lstatSync(path.join(ROOT, f)).isSymbolicLink() ? "120000" : "100644" }));
  assert.deepEqual(sourceReads(own, read, allowedMacros(read(ALLOWED_MACROS))), []);
  // Every key of every TOML file the tree tracks is bare: cargo echoes a manifest's key it does not
  // use raw, line feeds and all, and nextest its configuration's, so a quoted key can put a line of
  // any shape into the output the floor reads (the first review of 37871d9, L1: with cargo 1.97.1,
  // the key below printed rustc's diagnostic as JSON alone at column 0).
  const ECHOED = '[package]\nname = "x"\n"\\n{\\"reason\\":\\"compiler-message\\",\\"message\\":{\\"level\\":\\"error\\",\\"code\\":{\\"code\\":\\"E0308\\"}}}\\n" = 1\n';
  assert.deepEqual(sourceReads([{ path: "compiler/x/Cargo.toml", mode: "100644" }], () => ECHOED), ["compiler/x/Cargo.toml: line 3: a string that holds a line break, which cargo can echo raw to start a line of its output", "compiler/x/Cargo.toml: line 3: a quoted key at a line's start, which a tool can echo raw"]);
  assert.deepEqual(sourceReads([{ path: "x/nextest.toml", mode: "100644" }], () => ECHOED), ["x/nextest.toml: line 3: a quoted key at a line's start, which a tool can echo raw"]);
  // And no string of a manifest, key or value, may hold a line break: cargo echoes a value raw
  // too, line feeds and all (the Fable pass over d12e0457, with cargo 1.97.1: a required feature
  // of a [[bin]] printed `warning: invalid feature` and then rustc's diagnostic as JSON alone at
  // column 0). The pass's manifest, then every way TOML writes a line feed or a carriage return.
  const VALUED = '[package]\nname = "valcrate"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\nreal = []\n\n[[bin]]\nname = "b"\npath = "src/main.rs"\nrequired-features = ["\\n{\\"reason\\":\\"compiler-message\\",\\"message\\":{\\"level\\":\\"error\\",\\"code\\":{\\"code\\":\\"E0308\\"},\\"message\\":\\"m\\",\\"spans\\":[],\\"children\\":[]}}\\n"]\n\n[workspace]\n';
  assert.deepEqual(sourceReads([{ path: "Cargo.toml", mode: "100644" }], () => VALUED), ["Cargo.toml: line 12: a string that holds a line break, which cargo can echo raw to start a line of its output"]);
  for (const value of ['"a\\rb"', '"a\\u000Ab"', '"a\\u000db"', '"a\\U0000000Ab"', '"a\\U0000000db"', '"""\na"""', '"""a\nb"""', '"""a \\\nb"""', "'''\na'''", "'''a\r\nb'''", '"""a\\nb"""']) {
    const found = sourceReads([{ path: "compiler/x/CARGO.TOML", mode: "100644" }], () => `[package]\ndescription = ${value}\n`);
    assert.deepEqual(found, ["compiler/x/CARGO.TOML: line 2: a string that holds a line break, which cargo can echo raw to start a line of its output"], `${JSON.stringify(value)}: ${JSON.stringify(found)}`);
  }
  // Escapes of other characters, an escaped backslash before an n, and a multi-line string outside
  // a manifest, as nextest's filters are written, stand.
  assert.deepEqual(sourceReads([{ path: "Cargo.toml", mode: "100644" }], () => '[package]\na = "\\t\\\\n\\u000B\\U0000000E\\"\\b"\nb = """x\\\\n"""\nc = \'\\n\'\n'), []);
  assert.deepEqual(sourceReads([{ path: ".config/nextest.toml", mode: "100644" }], () => 'filter = """\nall()\n"""\n'), []);
  for (const [toml, why] of [
    ["[package]\n'name' = \"x\"\n", "line 2: a quoted key at a line's start"],
    ["[package]\nmetadata.\"k\" = 1\n", "line 2: a quoted key at a line's start"],
    ["[package.\"x\"]\n", "line 1: a quoted key in a table's header"],
    ["[target.'cfg(unix)'.dependencies]\n", "line 1: a quoted key in a table's header"],
    ["[[\"bin\"]]\nname = \"x\"\n", "line 1: a quoted key in a table's header"],
    ["[dependencies]\nfoo = { \"path\" = \"x\" }\n", "line 2: a quoted key in an inline table"],
    ["[workspace]\nmembers = [\n  { k = 1, 'j' = 2 },\n]\n", "line 3: a quoted key in an inline table"],
    ["a+b = 1\n", 'line 1: the key "a+b" at a line\'s start, which is not bare'],
    ["name = \"\"\"x\n", "a TOML file the floor does not read: line 1: a multi-line string with no end"],
    ["name = \"x\n", "a TOML file the floor does not read: line 1: a string with no end on its line"],
    ["name = x y\n", "a TOML file the floor does not read: line 1: more on a line after its key and value"],
    ["= 1\n", "a TOML file the floor does not read: line 1: no key where one stands"],
    ["a = {\n b = 1 }\n", "a TOML file the floor does not read: line 2: no key where one stands"],
    ["a = 1\rb = 2\n", 'a TOML file the floor does not read: line 1: a character the floor does not read, "\\r"'],
  ]) {
    const found = sourceReads([{ path: "x/CONFIG.TOML", mode: "100644" }], () => toml);
    assert.equal(found.length, 1, `${JSON.stringify(toml)}: ${JSON.stringify(found)}`);
    assert.ok(found[0].startsWith(`x/CONFIG.TOML: ${why}`), `${JSON.stringify(toml)}: ${found[0]}`);
  }
  // Text that only looks like a quoted key, in a comment or a value, and the forms of TOML's values.
  const FINE = [
    "# \"k\" = 1",
    "[package] # [\"x\"]",
    "name = \"a \\\" \\\\\" # \"k\" = 1",
    "lit = 'C:\\x'",
    "doc = \"\"\"",
    "\"k\" = 1",
    "[x.\"y\"]\"\"\"",
    "raw = '''",
    "\"k\" = 1''''",
    "list = [",
    "  \"a\", # \"k\" = 1",
    "  { k = 1, j-2_x = [1.5, -3, +inf, 0x1F, true] },",
    "]",
    "when = 1979-05-27 07:32:00.999Z",
    "day = 1979-05-27",
    "[[bin]]",
    "[target.x86_64-unknown-linux-gnu.dependencies]",
    "",
  ].join("\r\n");
  assert.deepEqual(sourceReads([{ path: "x/config.toml", mode: "100644" }], () => FINE), []);
  // A file under test, beside the files git tracks around it.
  const FILE = "compiler/x/src/lib.rs";
  const trackedAround = [
    { path: FILE, mode: "100644" },
    { path: "compiler/x/src/card.md", mode: "100644" },
    { path: "compiler/x/run.sh", mode: "100755" },
    { path: "docs/card.md", mode: "100644" },
    { path: "compiler/x/src/link.md", mode: "120000" },
    // Tracked files spelled as an escape and as an absolute path would read here: rustc reads
    // lib.rs and /etc/passwd.md for them.
    { path: "compiler/x/src/lib.r\\x73", mode: "100644" },
    { path: "compiler/x/src/etc/passwd.md", mode: "100644" },
    // A Rust source by its name in another case, which a case-insensitive file system opens as one.
    { path: "compiler/x/src/old.RS", mode: "100644" },
  ];
  // The link is refused for itself, as below; here only what the file under test reads counts.
  const scan = (source) => sourceReads(trackedAround, (f) => (f === FILE ? source : "")).filter((p) => p.startsWith(`${FILE}:`));
  // Each finding names the file, the line and the token.
  assert.deepEqual(scan('fn f() {}\nconst _: () = assert!(!has_marker(include_str!("lib.rs")));\n'), [`${FILE}:2: include_str!: "lib.rs", a Rust source: a constant over its text can fail every mutant's build by the text, not the mutation`]);
  // The fakes the region rules met, each now refused by the scan: the fixture's sources, whole, and
  // the e2e crate's (the reviews of 41a54b6, 47f423d, 75e5eeb and da58409).
  const fixtures = JSON.parse(read(".github/scripts/fixtures/unviable-rustc-1.97.1.json"));
  const fakes = Object.entries(fixtures.cases).filter(([, c]) => c.fake);
  assert.deepEqual(fakes.map(([id]) => id), ["merged-assertion", "erroneous-constant", "macro-check"]);
  for (const [id, c] of fakes) {
    const found = sourceReads([{ path: c.file, mode: "100644" }], () => c.source);
    const at = found.map((p) => p.split(": ").slice(0, 2).join(": "));
    assert.ok(at.includes(`${c.file}:${c.fake}: include_str!`) && at.every((p) => p.startsWith(`${c.file}:${c.fake}: `)), `${id}: ${found.join("; ")}`);
  }
  for (const [id, c] of Object.entries(fixtures.cases).filter(([, x]) => !x.fake && x.source !== undefined)) {
    // A real case reads nothing; its own macros, which no pin allows here, are all it is refused for.
    const found = sourceReads([{ path: c.file, mode: "100644" }], () => c.source);
    assert.ok(found.every((p) => p.split(": ")[1] === "macro_rules!"), `${id}: ${JSON.stringify(found)}`);
  }
  const ran = JSON.parse(read(".github/scripts/fixtures/cargo-mutants-27.1.0/crate.json"));
  const crate = Object.keys(ran.files).map((f) => ({ path: f, mode: "100644" }));
  assert.deepEqual(sourceReads(crate, (f) => ran.files[f]).map((p) => p.split(": ").slice(0, 2).join(": ")), ran.expect.scan);
  // The review of 5e87bc0: a fake through a macro called in the operator's operands, in a `let`, in
  // an `if` head, and behind a bracket inside a literal. One reader serves them all.
  const checked = 'macro_rules! checked { ($e:expr) => {{ const _: () = assert!(!has_marker(include_str!("lib.rs"))); $e }} }\n';
  for (const use of ["a + checked!(b)", "{ let v = a + b + checked!(c); v }", "if a + b > checked!(c) { 1 } else { 0 }", "checked!(')' as u8 + b'(')"]) {
    const found = scan(`${checked}pub fn f(a: u8, b: u8, c: u8) -> u8 { ${use} }\n`);
    assert.ok(found.length > 0 && found.every((p) => p.startsWith(`${FILE}:1: `)) && found.some((p) => p.startsWith(`${FILE}:1: include_str!: `)), `${use}: ${JSON.stringify(found)}`);
  }
  // Every other way to the source, each refused at its line, by its token.
  const plants = [
    ['include_bytes!("lib.rs")', "include_bytes!"],
    ['std::include_str!("lib.rs")', "include_str!"],
    ['::core::include_str!("lib.rs")', "include_str!"],
    ['r#include_str!("lib.rs")', "include_str!"],
    ['include_str /* a comment */ ! ("lib.rs")', "include_str!"],
    [`include_str${String.fromCharCode(0x85)}!("lib.rs")`, "include_str!"],
    [`include_str${String.fromCharCode(0x200e)}!("lib.rs")`, "include_str!"],
    ['include_str!["lib.rs"]', "include_str!"],
    ['include_str!{"lib.rs"}', "include_str!"],
    ['include_str!("LIB.RS")', "include_str!"],
    ['include_str!("lib.Rs")', "include_str!"],
    ['include_str!("old.RS")', "include_str!"],
    // Characters that hold a quote, around a read: lexed as anything but characters, the quotes
    // would open a string that hides it.
    ["let q = '\"'; let s = include_str!(\"lib.rs\"); let r = '\"';", "include_str!"],
    ["let e = '\\\"'; let s = include_str!(\"lib.rs\"); let f = '\\\"';", "include_str!"],
    ["let b = b'\"'; let s = include_str!(\"lib.rs\"); let c = b'\"';", "include_str!"],
    ['include_str!("../src/lib.rs")', "include_str!"],
    ['include_str!("./card.md/../lib.rs")', "include_str!"],
    ['include_str!(r"lib.rs")', "include_str!"],
    ['include_str!(r#"lib.rs"#)', "include_str!"],
    ['include_str!("lib.r\\x73")', "include_str!"],
    ['include_str!("lib.r\\u{73}")', "include_str!"],
    ['include_str!(concat!("li", "b.rs"))', "include_str!"],
    ['include_str!(env!("SOURCE"))', "include_str!"],
    ['include_str!(SOURCE)', "include_str!"],
    ['include_str!("card.md", "lib.rs")', "include_str!"],
    ['include_str!(b"lib.rs")', "include_str!"],
    ['include_str!("/etc/passwd.md")', "include_str!"],
    ['include_str!("../../../../outside.md")', "include_str!"],
    ['include_str!("data.txt")', "include_str!"],
    ['include_str!("link.md")', "include_str!"],
    ['include_str!("..")', "include_str!"],
    ['include!("helper.in")', "include!"],
    ["file!()", "file!"],
    ["line!()", "line!"],
    ["column!()", "column!"],
    ["core::column!()", "column!"],
    ["stringify!(a + b)", "stringify!"],
    ["macro_rules! m { ($p:expr) => { include_str!($p) } }", "include_str!"],
    ["macro_rules! m { ($f:ident) => { $f!() } }", "macro_rules!"],
    ["macro_rules! m { ($f:ident) => { core::panic::Location::$f() } }", "macro_rules!"],
    // The first review of 8297b48: a caller's tokens carried by a repetition before `!`, into a
    // use group, or as a whole attribute: each macro's definition is refused, as no pin allows it.
    ['macro_rules! call { ($($t:tt)*) => { $($t)*!("g.rs") } }', "macro_rules!"],
    ["macro_rules! at { ($($t:tt)*) => { $($t)* ! () } }", "macro_rules!"],
    ["macro_rules! at { ($($t:tt),*) => { $($t),*!() } }", "macro_rules!"],
    ["macro_rules! r { ($n:ident) => { use core::{$n as rd}; } }", "macro_rules!"],
    ["macro_rules! r { ($($n:tt)*) => { use core::$($n)*; } }", "macro_rules!"],
    ["macro_rules! m { ($a:meta) => { #[$a] mod hidden; } }", "macro_rules!"],
    ["macro_rules! m { ($a:tt) => { #[cfg_attr(all(), $a = \"x.txt\")] mod hidden; } }", "macro_rules!"],
    ["macro_rules! m { ($($f:tt)*) => { core::panic::Location::$($f)*() } }", "macro_rules!"],
    // The Fable pass over 5d26a39: a macro that joins its caller's tokens to its own separator, to
    // another fragment, or to its next repetition, so that the reader's name stands next to no
    // guarded position in the source. Its definition is refused, as no pin allows it.
    ["macro_rules! bang { ($($t:tt)*) => { $($t)!* } } const L: u32 = bang!(line ());", "macro_rules!"],
    ["macro_rules! p { ($($s:ident)*) => { $($s)::* } } const L: u32 = p!(core panic Location caller)().line();", "macro_rules!"],
    ["macro_rules! join { ($a:ident, $($c:tt)*) => { $a $($c)* } } const L: u32 = join!(line, !());", "macro_rules!"],
    ['macro_rules! join { ($a:ident, $($c:tt)*) => { $a $($c)* } } const B: &[u8] = join!(include_bytes, !("g.rs"));', "macro_rules!"],
    ["macro_rules! tail { ($c:tt $a:ident) => { $c $a () } } const L: u32 = tail!((core::panic::Location::) caller).line();", "macro_rules!"],
    ["macro_rules! lead { ($c:tt $a:ident) => { $a $c } } lead!((core::include_bytes as rd;) use);", "macro_rules!"],
    ["macro_rules! sep { ($($t:tt),*) => { $($t)* } } const L: u32 = sep!(line, !, ());", "macro_rules!"],
    ['macro_rules! jt { ($($t:tt)*) => { $($t)* } } jt!(#, [path = "hidden.txt"] pub mod hidden;);', "macro_rules!"],
    ["macro_rules! m { () => { use $crate::x; } }", "macro_rules!"],
    ["macro_rules! m { () => { core::column!() } }", "macro_rules!"],
    ["use core::column as c;", "use of column"],
    ["use std::{include_str as read_it, fs};", "use of include_str"],
    ["pub use core::prelude::v1::file as here;", "use of file"],
    ["use core::panic::Location; const C: u32 = Location::caller().column();", "::caller"],
    ["const C: u32 = <core::panic::Location>::caller().line();", "::caller"],
    ["const F: fn() -> &'static core::panic::Location<'static> = core::panic::Location::caller;", "::caller"],
    ['#[path = "x.txt"]\nmod m;', "#[path]"],
    ['#[cfg_attr(all(), path = "x.txt")]\nmod m;', "#[path]"],
    ['#[r#path = "x.txt"]\nmod m;', "#[path]"],
    ['#![path = "x"]', "#[path]"],
    // A variable read as the tree compiles, other than one of COMPILE_TIME_VARIABLES by one plain
    // literal: the blind trial review of 2026-12-05 read INSTA_UPDATE, which cargo-mutants sets for
    // the mutants' builds alone, inside the body the last mutant replaced; and the spellings that
    // name a variable no literal shows, or the macro under another name.
    ['pub fn probe() -> &\'static str { match option_env!("INSTA_UPDATE") { Some(_) => "m", None => "b" } }', "option_env!"],
    ['const V: &str = env!("INSTA_FORCE_PASS");', "env!"],
    ['const V: &str = std::env!("HOME");', "env!"],
    ['const V: Option<&str> = ::core::option_env!("CARGO_MANIFEST_DIR\\x00");', "option_env!"],
    ['const V: &str = r#env!("HOME");', "env!"],
    ['const V: &str = env!(concat!("CARGO_", "MANIFEST_DIR"));', "env!"],
    ['const V: &str = env!(r"CARGO_MANIFEST_DIR");', "env!"],
    ['const V: &str = env!(b"CARGO_MANIFEST_DIR");', "env!"],
    ['const V: &str = env!("CARGO_MANIFEST_DIR", "a message", "more");', "env!"],
    ['const V: Option<&str> = option_env!("CARGO_MANIFEST_DIR", "no message here");', "option_env!"],
    ["const V: &str = env!();", "env!"],
    ["use std::env as e;", "use of env as"],
    ["use core::{option_env as oe, panic};", "use of option_env as"],
  ];
  for (const [plant, token] of plants) {
    const found = scan(`fn before() {}\n${plant}\n`);
    assert.ok(found.length > 0 && found.every((p) => p.startsWith(`${FILE}:2: `)) && found.some((p) => p.startsWith(`${FILE}:2: ${token}: `)), `the scan reads ${JSON.stringify(plant)} otherwise: ${JSON.stringify(found)}`);
  }
  // A symbolic link anywhere, a Rust source of any case, and a Rust source named on another line.
  assert.deepEqual(sourceReads([{ path: "docs/link.md", mode: "120000" }], () => ""), ["docs/link.md: a symbolic link, which could give a Rust source a name the floor's reading of its sources does not take for one"]);
  assert.deepEqual(sourceReads([{ path: "compiler/x/src/LIB.RS", mode: "100644" }], () => "fn f() {}\n\n  line!()\n").map((p) => p.split(": ").slice(0, 2).join(": ")), ["compiler/x/src/LIB.RS:3: line!"]);
  // Every macro definition is refused but those ALLOWED_MACROS pins, by file, name and the digest of
  // the definition's text (round eight: a rule over the tokens of a macro's expansion is a denylist,
  // which each round found a way past).
  const ONE = "fn f() {}\nmacro_rules! m { ($e:expr) => { $e + 1 } }\nconst N: u8 = m!(1);\n";
  const ONE_TEXT = "macro_rules! m { ($e:expr) => { $e + 1 } }";
  const digest = crypto.createHash("sha256").update(ONE_TEXT).digest("hex");
  const only = (source, allowed = []) => sourceReads([{ path: FILE, mode: "100644" }], () => source, allowed);
  assert.deepEqual(only(ONE), [`${FILE}:2: macro_rules!: the macro m, which ${ALLOWED_MACROS} does not pin with its text's digest ${digest}: a macro can join its caller's tokens into a reader of the source, so each is the code owner's to allow`]);
  const pin = [{ file: FILE, name: "m", digest }];
  assert.deepEqual(only(ONE, pin), [], "a pinned definition is refused");
  // One character of a pinned definition changed, the same definition in another file or under
  // another name, and a pin that names no definition.
  assert.equal(only(ONE.replace("+ 1", "+ 2"), pin).length, 1, "a pinned definition changed by one character passes");
  assert.equal(sourceReads([{ path: "compiler/x/src/other.rs", mode: "100644" }], () => ONE, pin).length, 2, "a pin of another file allows this one, or names nothing in vain");
  assert.equal(only(ONE.replace("macro_rules! m", "macro_rules! n"), pin).length, 2, "a pin of another name allows this one, or names nothing in vain");
  assert.deepEqual(only("fn f() {}\n", pin), [`${ALLOWED_MACROS}: ${FILE} m, which pins no macro the tree defines`]);
  // A definition inside a definition, whatever pins the outer one, and one whose name its text does
  // not write; and decl_macro, by any form.
  const NESTED = "macro_rules! def { ($n:ident) => { macro_rules! $n { ($a:ident) => { $a } } } }";
  const nestedPin = [{ file: FILE, name: "def", digest: crypto.createHash("sha256").update(NESTED).digest("hex") }];
  assert.deepEqual(only(`${NESTED}\n`, nestedPin), [`${FILE}:1: macro_rules!: a macro defined inside a macro's definition, which no pin of the outer one holds to what it expands to`]);
  assert.deepEqual(only("macro_rules! outer { () => { macro_rules! inner { () => { 1 } } } }\n", [{ file: FILE, name: "outer", digest: crypto.createHash("sha256").update("macro_rules! outer { () => { macro_rules! inner { () => { 1 } } } }").digest("hex") }]).map((p) => p.split(": ").slice(0, 3).join(": ")), [`${FILE}:1: macro_rules!: a macro defined inside a macro's definition, which no pin of the outer one holds to what it expands to`]);
  assert.deepEqual(only("macro_rules! $n { () => { 1 } }\n").map((p) => p.split(": ").slice(0, 3).join(": ")), [`${FILE}:1: macro_rules!: a macro whose name its definition does not write, which no pin can name`]);
  for (const decl of ["macro m($e:expr) { $e }", "pub macro m { ($e:expr) => { $e } }", "pub(crate) macro m() { 1 }"]) assert.deepEqual(only(`${decl}\n`).map((p) => p.split(": ").slice(0, 2).join(": ")), [`${FILE}:1: macro`], decl);
  assert.deepEqual(only("let r#macro = 1;\nfn macro_like() {}\n"), []);
  // The verification of c319eb6's three shapes past the name rule, each refused by its definition:
  // a caller's `$` and specifier, a macro renamed by `use`, and a macro that defines its caller's.
  for (const [shape, line] of [
    ["macro_rules! j { ($d:tt $a:ident, $($c:tt)*) => { $a $($c)* } }\nconst L: u32 = j!($ line, !());", 1],
    ["macro_rules! k { ($d:tt $x:ident : $n:ident, $($c:tt)*) => { $n $($c)* } }\nconst L: u32 = k!($ x : line, !());", 1],
    ["macro_rules! join2 { ($a:ident, $($c:tt)*) => { $a $($c)* } }\nuse join2 as jj;\nconst L: u32 = jj!(line, !());", 1],
    ["macro_rules! def { ($n:ident) => { macro_rules! $n { ($a:ident, $b:tt $c:tt) => { $a $b $c } } } }\ndef!(j3);\nconst L: u32 = j3!(line, !());", 1],
  ]) {
    const found = only(`${shape}\n`);
    assert.ok(found.length > 0 && found.some((p) => p.startsWith(`${FILE}:${line}: macro_rules!: `)), `${shape}: ${JSON.stringify(found)}`);
  }
  // Definitions that read nothing pass once pinned.
  for (const text of [
    "macro_rules! m { ($e:expr) => { $e + 1 } }",
    "macro_rules! m { ($($e:expr),*) => { [$($e),*] } }",
    "macro_rules! m { () => { #[allow(unused)] fn f() -> u8 { $crate::n!() } } }",
    "macro_rules! m { ($line:expr, $p:path, $use:ident) => { $line } }",
    "macro_rules! m [ ($e:expr) => { $e } ];",
  ]) {
    const allowed = [{ file: FILE, name: "m", digest: crypto.createHash("sha256").update(text.replace(/;$/, "")).digest("hex") }];
    assert.deepEqual(only(`${text}\nconst N: u8 = m!(1);\n`, allowed), [], text);
  }
  // The allowlist reads as its lines, each a file, a name and a digest.
  assert.deepEqual(allowedMacros(`# c\n\n${FILE} m ${digest}\n`), pin);
  for (const bad of [`${FILE} m`, `${FILE} m ${digest.toUpperCase()}`, `${FILE} 1m ${digest}`, `${FILE}  m ${digest}`]) assert.throws(() => allowedMacros(`${bad}\n`), /not "<file> <macro> <sha256>"/, bad);
  // A shebang line, which rustc strips unread (the same review: `#!/x /*` hid the line after it
  // from the lexer), and a frontmatter, which a later rustc may strip: each refused at its start.
  const atStart = (text) => scan(text).map((p) => p.split(": ").slice(0, 2).join(": "));
  assert.deepEqual(atStart('#!/x /*\nconst _: () = assert!(!has(include_bytes!("g.rs")));\n// */\n'), [`${FILE}:1: #!`]);
  assert.deepEqual(atStart(`${String.fromCharCode(0xfeff)}#!/usr/bin/env run\nfn f() {}\n`), [`${FILE}:1: #!`]);
  // Only Rust's spaces may stand between `#!` and `[` (the Fable pass over 5d26a39: U+00A0, which
  // JavaScript's white space holds and Rust's does not, made a shebang read as an attribute).
  for (const c of [0xa0, 0x1680, 0x2000, 0x202f, 0x3000, 0xfeff]) assert.deepEqual(atStart(`#!${String.fromCharCode(c)}[allow(unused)] /*\npub const LINE: u32 = line!();\n// */\n`), [`${FILE}:1: #!`], c.toString(16));
  assert.deepEqual(atStart("#!/* a comment */[allow(unused)]\nfn f() {}\n"), [`${FILE}:1: #!`]);
  for (const c of [0x85, 0x200e, 0x2028]) assert.deepEqual(scan(`#!${String.fromCharCode(c)}[allow(unused)]\nfn f() {}\n`), [], c.toString(16));
  assert.deepEqual(atStart("---\n/*\n---\nfn f() {}\n"), [`${FILE}:1: ---`]);
  assert.deepEqual(atStart("\n\n---cargo\n[dependencies]\n---\nfn f() {}\n"), [`${FILE}:3: ---`]);
  for (const text of ["#![allow(dead_code)]\nfn f() {}\n", "#! [doc = \"x\"]\nfn f() {}\n", "fn f() {}\n// ---\n"]) assert.deepEqual(scan(text), [], text);
  // What reads no source stays: data by a plain literal, the names as plain identifiers, `!=`,
  // comments and literals that hold the tokens, characters and lifetimes, `use<>`, `$crate`, and a
  // metavariable where it names no macro, import or attribute.
  const fine = [
    'const CARD: &str = include_str!("card.md");',
    'const CARD: &str = include_str!("../../../docs/card.md");',
    'const RUN: &[u8] = include_bytes!("../run.sh",);',
    '#[doc = include_str!("card.md")]\nfn f() {}',
    "let line = 1;\nif line != 2 {}\nlet file = 3; let column = 4;",
    "fn caller() {}\nfn g(x: &S) { x.caller(); caller(); }",
    "use std::fs::File;\nuse std::io::{self, BufRead};",
    "fn g() -> impl Sized + use<> { let caller = 1; caller }",
    '// include_str!("lib.rs") and file!()\n/* line!() /* nested: column!() */ still a comment: stringify!(x) */\nfn f() {}',
    'let s = "include_str!(\\"lib.rs\\") file!()";\nlet r = r#"line!() "column!()" "#;',
    "let q = '\"'; let e = '\\''; let b = b'\"'; let s = \"ok\";",
    "fn f<'a>(x: &'a str) -> &'a str { 'outer: loop { break 'outer x; } }",
    '#[serde(rename = "path")]\nstruct S { path: u8 }',
    "let path = 1;",
    // The tree's own reads of the environment, each one of COMPILE_TIME_VARIABLES by its literal,
    // with env!'s message and a trailing comma, and the module std::env, which names no macro.
    'let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");',
    'const V: &str = std::env!["CARGO_PKG_VERSION", "the version"];',
    'const T: Option<&str> = option_env!{"CARGO_TARGET_TMPDIR",};',
    'let mn = Command::new(env!("CARGO_BIN_EXE_mn"));',
    'use std::env;\nlet home = std::env::var("HOME");',
  ];
  for (const text of fine) assert.deepEqual(scan(`${text}\n`), [], `the scan refuses ${JSON.stringify(text)}`);
});

check("the Mutants floor refuses what rustc read as the tree built that it did not judge, by rustc's dep-info", () => {
  // rustc's dep-info, as it writes it: the rule's colon after a drive's, a space escaped, a
  // backslash read as a separator, and the variables read.
  const d = "D:\\w\\target\\debug\\deps\\a-1.d: compiler\\a\\src\\lib.rs compiler/a/src/my\\ file.md\n\ncompiler\\a\\src\\lib.rs:\n\n# env-dep:CARGO_MANIFEST_DIR=D:\\\\w\\\\compiler\\\\a\n# env-dep:SOME_FLAG\n";
  assert.deepEqual(depInfo(d), { deps: ["compiler/a/src/lib.rs", "compiler/a/src/my file.md"], env: ["CARGO_MANIFEST_DIR", "SOME_FLAG"] });
  assert.throws(() => depInfo("no rule here\n"), /a dep-info line that is no rule/);
  // The variables the tree may read as it compiles, named here so that widening the set fails this
  // check, as THREAD_BANS holds clippy.toml (the second blind review of pull request 239, L1).
  assert.deepEqual([...COMPILE_TIME_VARIABLES].sort(), ["CARGO_BIN_EXE_mn", "CARGO_MANIFEST_DIR", "CARGO_PKG_VERSION", "CARGO_TARGET_TMPDIR"]);
  const root = path.resolve("/w");
  const tracked = [
    { path: "compiler/a/src/lib.rs", mode: "100644" },
    { path: "compiler/a/src/card.md", mode: "100644" },
    { path: "compiler/a/tests/hidden.txt", mode: "100644" },
    { path: "docs/status.md", mode: "100644" },
    { path: "compiler/aa/src/lib.rs", mode: "100644" },
  ];
  const { data } = treeReads(tracked, (f) => (f === "compiler/a/src/lib.rs" ? 'const C: &str = include_str!("card.md");\n' : ""));
  assert.deepEqual([...data], ["compiler/a/src/card.md"]);
  const reads = (deps, env = [], members = ["compiler/a"]) => depInfoReads([{ name: "x.d", text: `${path.join(root, "target", "x.d")}: ${deps.join(" ")}\n${env.map((v) => `# env-dep:${v}=1\n`).join("")}` }], { root, tracked, data, members });
  // A crate of the workspace that read its sources, its data and the variables the tree uses.
  assert.deepEqual(reads(["compiler/a/src/lib.rs", "compiler/a/src/card.md", path.join(root, "compiler/a/src/lib.rs"), "compiler/a/tests/../src/lib.rs"], [...COMPILE_TIME_VARIABLES]), []);
  // The first review of 8297b48: a target cargo built from a file not named .rs, a variable the
  // mutants' builds have and the baseline's does not, and the other files no reading judged.
  const one = (deps, env, finding) => {
    const found = reads(deps, env);
    assert.ok(found.length === 1 && finding.test(found[0]), `${JSON.stringify([deps, env])}: ${JSON.stringify(found)}`);
  };
  one(["compiler/a/src/lib.rs", "compiler/a/tests/hidden.txt"], [], /^x\.d: a crate of the workspace read compiler\/a\/tests\/hidden\.txt, which is neither a Rust source git tracks nor a data file/);
  one(["compiler/a/src/lib.rs"], ["INSTA_UPDATE"], /^x\.d: a crate of the workspace read the variable INSTA_UPDATE as it compiled/);
  one(["compiler/a/src/lib.rs", "docs/status.md"], [], /read docs\/status\.md, which is neither/);
  one(["compiler/a/src/lib.rs", "compiler/a/src/untracked.rs"], [], /read compiler\/a\/src\/untracked\.rs, which is neither/);
  one(["compiler/a/src/lib.rs", "target/debug/build/x/out/gen.rs"], [], /read target\/debug\/build\/x\/out\/gen\.rs, which is neither/);
  one(["compiler/a/src/lib.rs", path.resolve(root, "..", "elsewhere.rs")], [], /read .*elsewhere\.rs, outside the tree/);
  // A crate of crates.io, which read no tracked file: its own sources and its build script's output,
  // under the target directory in the tree, and its variables, are no reading of the workspace's.
  assert.deepEqual(reads([path.resolve(root, "../registry/x-1.0/src/lib.rs"), "target/debug/build/x/out/gen.rs"], ["OUT_DIR"], []), []);
  // Each member of the workspace judged: some crate read a tracked file under it. A build the floor
  // did not read, for another target or profile, leaves only crates.io's dep-info, or none of a
  // member's, and fails rather than passing in silence (the Fable pass over 5d26a39).
  assert.deepEqual(reads([path.resolve(root, "../registry/x-1.0/src/lib.rs")], ["OUT_DIR"]), ["compiler/a: no dep-info file the floor read names a source of this member of the workspace, so the build it read is not the tree's"]);
  assert.deepEqual(reads(["compiler/a/src/lib.rs"], [], ["compiler/a", "compiler/b"]).map((p) => p.split(":")[0]), ["compiler/b"]);
  assert.deepEqual(reads(["compiler/aa/src/lib.rs"], [], ["compiler/a"]).map((p) => p.split(":")[0]), ["compiler/a"], "a member judged by a sibling whose name starts with its own");
  // rustc 1.97.1's own dep-info for a crate that reads INSTA_UPDATE in the body a mutant replaces
  // (the blind trial review of 2026-12-05, the reviewer's paths replaced): the build without a
  // mutant records the variable, and the same file after that mutant's build does not. So only the
  // first is evidence, which is why the tree is judged right after that build (the check "the
  // Mutants floor judges the tree in its own step, between the baseline and the mutants").
  const probe = [{ path: "src/lib.rs", mode: "100644" }];
  const rustcInfo = (env) => `D:\\w\\target\\debug\\deps\\probe_x-97cca82f2909c7d3.d: src\\lib.rs\n\nD:\\w\\target\\debug\\deps\\libprobe_x-97cca82f2909c7d3.rlib: src\\lib.rs\n\nsrc\\lib.rs:\n${env}`;
  const probed = (text) => depInfoReads([{ name: "probe_x.d", text }], { root: path.resolve("D:/w"), tracked: probe, data: new Set(), members: ["src"] });
  assert.deepEqual(probed(rustcInfo("\n# env-dep:INSTA_UPDATE\n")), ["probe_x.d: a crate of the workspace read the variable INSTA_UPDATE as it compiled, which COMPILE_TIME_VARIABLES does not hold: it could differ between the baseline's build and a mutant's"]);
  assert.deepEqual(probed(rustcInfo("")), [], "the last mutant's dep-info, which no longer names the variable");
  // A dep-info file that does not read as one is refused, not passed over.
  assert.match(depInfoReads([{ name: "bad.d", text: "nothing\n" }], { root, tracked, data, members: [] }).join(""), /^bad\.d: a dep-info line that is no rule/);
});

check("the plan deals every mutant of the run to one shard, as many shards as the baseline's time needs, and each shard runs its share", () => {
  const m = (name) => ({ name, file: "compiler/a/src/lib.rs", function: null, span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } });
  // The run: the diff's list, then each mutant around a deleted line it does not hold.
  assert.deepEqual(runList([m("a"), m("b")], [m("b"), m("c"), m("c")]).map((x) => x.name), ["a", "b", "c", "c"]);
  // Nothing to mutate.
  assert.deepEqual(planShards([], 186), { reason: "no-mutants", needed: 0, shards: [] });
  // As many shards as the estimate needs: each mutant the baseline's tests and BUILD_SECONDS.
  const fit = Math.floor((SHARD_MINUTES * 60) / (100 + BUILD_SECONDS));
  const names = (n) => Array.from({ length: n }, (_, k) => m(`m${k}`));
  assert.equal(planShards(names(fit), 100).needed, 1, "a shard's worth of mutants takes one shard");
  assert.equal(planShards(names(fit + 1), 100).needed, 2, "one more takes a second");
  assert.equal(planShards(names(1), 100).needed, 1);
  // Dealt round-robin in the list's order, all of a name to one shard: a slice by file put the
  // slowest files in one shard.
  const dealt = planShards(names(10), Math.ceil((SHARD_MINUTES * 60 * 3) / 10) - BUILD_SECONDS);
  assert.equal(dealt.reason, "sharded");
  assert.deepEqual(dealt.shards.map((s) => s.map((x) => x.name)), [["m0", "m3", "m6", "m9"], ["m1", "m4", "m7"], ["m2", "m5", "m8"]]);
  const twins = planShards([m("x"), m("y"), m("x"), m("z")], Math.ceil((SHARD_MINUTES * 60 * 2) / 4) - BUILD_SECONDS);
  assert.deepEqual(twins.shards.map((s) => s.map((x) => x.name)), [["x", "x", "z"], ["y"]], "two mutants of one name in two shards, each listing both by its regex");
  // More shards than names would leave one empty, since one name's mutants alone outlast a
  // shard's time: refused (the review of 560ccd9).
  assert.deepEqual(planShards([m("x"), m("x"), m("x")], 4000), { reason: "too-large", needed: 2, shards: [] }, "three mutants of one name over two shards");
  assert.deepEqual(planShards([m("a")], SHARD_MINUTES * 60), { reason: "too-large", needed: 2, shards: [] }, "one mutant longer than a shard's time");
  // More than MAX_SHARDS refuse the run, with the shards it would need; at MAX_SHARDS it runs.
  const most = Math.floor((MAX_SHARDS * SHARD_MINUTES * 60) / (100 + BUILD_SECONDS));
  assert.equal(planShards(names(most), 100).needed, MAX_SHARDS);
  assert.deepEqual(planShards(names(most + 1), 100), { reason: "too-large", needed: MAX_SHARDS + 1, shards: [] });
  for (const seconds of [0, -1, 1.5, Number.NaN, "100"]) assert.throws(() => planShards(names(3), seconds), /whole number of seconds/, String(seconds));
  assert.deepEqual(PLAN_REASONS, ["sharded", "no-mutants", "too-large"], "the reasons the aggregate's script knows");
  // A shard's names against those it ran, each counted as often as it stands.
  assert.deepEqual(nameProblems(["a", "b", "b"], ["b", "a", "b"]), []);
  assert.deepEqual(nameProblems(["a", "b"], ["a"]), ["b: dealt 1 more time(s) than it ran"]);
  assert.deepEqual(nameProblems(["a"], ["a", "c"]), ["c: ran 1 more time(s) than it was dealt"]);
  assert.deepEqual(nameProblems(["a", "a"], ["a"]), ["a: dealt 1 more time(s) than it ran"], "a twin dealt twice and run once");
  // The workflow keeps to the plan: no run of cargo-mutants slices the list itself, the shards'
  // time limit holds twice the plan's time for each, and each shard reads the files the plan wrote.
  const doc = workflows().find((w) => w.file === "mutants.yml").doc;
  const scripts = Object.values(doc.jobs).flatMap((j) => steps(j)).map((s) => String(s.run ?? "")).join("\n");
  assert.doesNotMatch(scripts, /--shard\b/, "a run of cargo-mutants in mutants.yml takes --shard, beside the plan's own dealing");
  assert.ok(doc.jobs.shard["timeout-minutes"] >= 2 * SHARD_MINUTES, "a shard's time limit is less than twice the plan's time for it");
  assert.ok(doc.jobs.shard.strategy?.matrix?.shard === "${{ fromJSON(needs.plan.outputs.shards) }}", "the shards are not those the plan made");
  const planStep = steps(doc.jobs.plan).find((s) => s.id === "plan");
  assert.match(String(planStep?.run), /mutants-floor\.mjs plan diff-mutants\.json deleted-mutants\.json "\$\(cat baseline-seconds\.txt\)" plan >> "\$GITHUB_OUTPUT"\n/);
  const upload = steps(doc.jobs.plan).find((s) => String(s.uses ?? "").startsWith("actions/upload-artifact@") && s.with?.name === "mutants-plan");
  const download = steps(doc.jobs.shard).find((s) => String(s.uses ?? "").startsWith("actions/download-artifact@") && s.with?.name === "mutants-plan");
  assert.equal(upload?.with?.name, download?.with?.name, "the shards download another artifact than the plan keeps");
  assert.ok(String(upload.with.path).split("\n").includes("plan"), "the plan keeps no plan for the shards");
  // The shards read the plan where their download puts it: one path, read from the download step,
  // not a second literal beside it (the review of 996aea6).
  assert.ok(String(download?.with?.path).startsWith("${{ runner.temp }}/"), "the shards download the plan elsewhere than under the runner's temporary directory");
  // One slash after it, which the download allows, is no part of the place the reads name.
  const readOf = (where) => String(where).replace(/\/$/, "").replace("${{ runner.temp }}", "$RUNNER_TEMP");
  assert.equal(readOf("${{ runner.temp }}/mutants-plan/"), readOf("${{ runner.temp }}/mutants-plan"), "a slash after the download's path changes the reads it requires");
  const planRead = readOf(download.with.path);
  // Every run of cargo-mutants, the full run's too, is the build of the one commit the policy holds
  // (CARGO_MUTANTS_REV in build-and-toolchain.test.mjs), with its own lock.
  const installs = workflows().flatMap(({ file, doc: d }) => Object.values(d.jobs ?? {}).flatMap((j) => steps(j)).flatMap((s) => String(s.run ?? "").split("\n").filter((l) => /\bcargo\s+install\b[^\n]*\bmutants\b/.test(l)).map((l) => [file, l.trim()])));
  assert.ok(installs.length >= 2, "the policy reads the installs of cargo-mutants");
  // Built once, by the plan and by the full run's build job, and handed to each shard as the binary
  // whose digest the builder took right after building it, before anything else ran there.
  const full = workflows().find((w) => w.file === "mutants-full.yml").doc;
  for (const [where, builder, shard, need] of [
    ["mutants.yml", doc.jobs.plan, doc.jobs.shard, "plan"],
    ["mutants-full.yml", full.jobs.build, full.jobs.full, "build"],
  ]) {
    const install = steps(builder).find((s) => s.id === "mutants");
    assert.equal(String(install?.run), 'cargo install cargo-mutants --locked --git https://github.com/sourcefrog/cargo-mutants --rev "$CARGO_MUTANTS_REV"\necho "digest=$(/usr/bin/sha256sum "$HOME/.cargo/bin/cargo-mutants" | /usr/bin/cut -c1-64)" >> "$GITHUB_OUTPUT"\n', `${where}: the builder does not install cargo-mutants and take its digest, alone, in its step mutants`);
    assert.equal(builder.outputs?.mutants, "${{ steps.mutants.outputs.digest }}", `${where}: the builder gives another digest than its step's`);
    const next = steps(builder)[steps(builder).indexOf(install) + 1];
    assert.ok(String(next?.uses ?? "").startsWith("actions/upload-artifact@") && next.with?.name === "cargo-mutants" && next.with?.path === "~/.cargo/bin/cargo-mutants", `${where}: the builder does not keep the binary it built, right after building it`);
    assert.ok(!steps(shard).some((s) => /\bcargo\s+install\b[^\n]*\bmutants\b/.test(String(s.run ?? ""))), `${where}: a shard builds cargo-mutants of its own`);
    const verify = steps(shard).find((s) => /sha256sum -c "\$RUNNER_TEMP\/cargo-mutants\.sha256"/.test(String(s.run ?? "")));
    assert.equal(verify?.env?.DIGEST, `\${{ needs.${need}.outputs.mutants }}`, `${where}: a shard checks cargo-mutants against another digest than its builder's`);
    assert.ok([].concat(shard.needs ?? []).includes(need), `${where}: a shard does not need its builder, whose digest it reads`);
    assert.ok(String(verify.run).trimEnd().endsWith('/usr/bin/install -m 755 "$RUNNER_TEMP/cargo-mutants/cargo-mutants" "$HOME/.cargo/bin/cargo-mutants"'), `${where}: a shard installs cargo-mutants other than after checking it`);
  }
  for (const [file, line] of installs) assert.equal(line, 'cargo install cargo-mutants --locked --git https://github.com/sourcefrog/cargo-mutants --rev "$CARGO_MUTANTS_REV"', `${file} installs cargo-mutants otherwise than from the commit the policy holds`);
  const shardScripts = steps(doc.jobs.shard).map((s) => String(s.run ?? "")).join("\n");
  assert.equal(shardScripts.split(`< "${planRead}/plan/shard-$SHARD.re"`).length, 3, "the shard's list and its run do not both read its regexes where the plan is downloaded");
  assert.equal(shardScripts.split(`assigned "${planRead}/plan/shard-$SHARD.json"`).length, 3, "the shard's list and its run do not both read its names where the plan is downloaded");
});
