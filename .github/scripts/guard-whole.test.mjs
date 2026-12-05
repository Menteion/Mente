// The tests of .github/scripts/guard-whole.mjs, which fails when a rule written in a document reads
// as in force but spec-guard did not run it (docs/design-review.md, spec-guard-status-cannot-disable).
// Each plant below is a route by which a directive went unrun while spec-guard still passed; the
// last group runs the installed spec-guard itself, so that the schema the check holds is the one
// the pinned release writes.
//
//   node --test .github/scripts/guard-whole.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commentProblems, inUniverse, listedPaths, problems, reportProblems } from "./lib/guard-whole.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).devDependencies["@spec-family/spec-guard"];

const DIRECTIVE = '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" reason="r" -->';

/// A result of spec-guard's for an `@assert-count` at `file:line:column`, as the pinned release
/// writes one that passed.
function count(file, line, column, extra = {}) {
  return {
    ok: true,
    kind: "assert-count",
    spec: { file, line, column },
    description: '"fn test_x" must appear at least 1 time in a.rs',
    message: "expected at least 1 match, found 1",
    reason: "r",
    symbol: "fn test_x",
    targets: ["a.rs"],
    files: [],
    bounds: { min: 1 },
    actual: 1,
    matches: [{ file: "a.rs", line: 1, column: 1, text: "fn test_x() {}", count: 1 }],
    warnings: [],
    commentMatches: 0,
    unclassifiedFiles: 0,
    baselinedMatches: 0,
    staleBaseline: [],
    fileMatches: [{ file: "a.rs", count: 1 }],
    skipped: [],
    engine: "javascript",
    durationMs: 1,
    ...extra,
  };
}

/// spec-guard's report of a run whose every directive passed, as the pinned release writes it.
function report(results, extra = {}) {
  return {
    tool: "spec-guard",
    toolVersion: VERSION,
    command: "check",
    schemaVersion: 1,
    formatVersion: 1,
    ok: true,
    root: "/r",
    engine: "javascript",
    durationMs: 1,
    summary: { specs: 1, total: results.length, passed: results.length, failed: 0, skipped: 0, inactive: 0 },
    specFiles: ["d.md"],
    results,
    errors: [],
    warnings: [],
    specWarnings: [],
    maskedDirectives: [],
    inactiveSpecs: [],
    exclude: [],
    config: { file: ".spec-guard.json", applied: ["ignoreStatus", "comments"], overridden: [] },
    ...extra,
  };
}

const doc = (text, file = "d.md") => [{ path: file, text }];

/// The problems of a document `text` whose directives spec-guard ran are `results`.
const of = (text, results = [], file = "d.md") => problems(report(results), doc(text, file), VERSION);

test("a document whose every comment spec-guard ran or the list allows passes", () => {
  const text = [
    "# D",
    "",
    DIRECTIVE,
    "     " + DIRECTIVE,
    '<!-- @spec-item id="any-id" -->',
    "<!-- spec-brief:banner -->",
    "<!-- /spec-brief:banner -->",
    "<!-- final pass -->",
    "<!-- end of the final pass -->",
    "A mention of `@assert-count` in prose, and `@spec-item` too, carries no attribute.",
    "",
  ].join("\n");
  assert.deepEqual(of(text, [count("d.md", 3, 1), count("d.md", 4, 6)]), []);
  const absence = '<!-- @assert-absence target="examples" symbol=".unwrap()" glob="*.mn" reason="r" -->';
  const present = "<!-- @assert-present file='LICENSE-MIT' reason='r' -->";
  const results = [
    { ...count("d.md", 1, 1), kind: "assert-absence", bounds: { max: 0 }, actual: 0, matches: [], fileMatches: [] },
    { ...count("d.md", 2, 1), kind: "assert-present", bounds: { min: 1, max: 1 } },
  ];
  delete results[1].symbol;
  delete results[1].engine;
  assert.deepEqual(of(`${absence}\n${present}\n`, results), []);
});

test("a directive spec-guard did not run is refused, whatever kept it from running", () => {
  // A status line, an unclosed fence above it, a file outside the script's globs: in each the
  // directive stands in the text and is in no result.
  for (const text of [`**Status:** draft\n\n${DIRECTIVE}\n`, `\`\`\`\n${DIRECTIVE}\n`]) {
    const found = of(text);
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.match(found[0], /^d\.md:\d+:1: /);
  }
  assert.match(of(`${DIRECTIVE}\n`, [], "briefs/x.md").join("\n"), /^briefs\/x\.md:1:1: /);
  // Inside a code span, spec-guard masks it.
  assert.match(of(`See \`${DIRECTIVE}\`.\n`).join("\n"), /^d\.md:1:6: /);
});

test("a misspelled directive, a pragma of another tool and a hint of a template are refused", () => {
  for (const comment of [
    '<!-- @asert-count target="a.rs" symbol="fn test_x" min="1" -->',
    "<!-- @spec-ignore -->",
    "<!-- @spec-history -->",
    "<!--@spec-ignore-->",
    '<!-- @spec-ignore reason="x" -->',
    "<!-- @spec-node -->",
    "<!-- one check -->",
    "<!-- The state of the tree when this round is done. -->",
    "<!-- @assert-* -->",
    '<!-- @spec-item id="a" extra="b" -->',
    "<!-- spec-brief:banner  -->",
    "<!-- final pass-->",
  ]) {
    assert.equal(of(`x ${comment}\n`).length, 1, comment);
  }
});

test("a directive spec-guard ran is refused unless its whole text is its kind's one form", () => {
  const at = (text, kind = "assert-count") => of(`${text}\n`, [{ ...count("d.md", 1, 1), kind }]);
  for (const text of [
    // Flags spec-guard reads and its report leaves out: a bare flag is true.
    '<!-- @assert-count target="a.rs" symbol="FN TEST_X" min="1" ignore-case="true" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" ignore-case -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_.*" min="1" regex=true -->',
    '<!-- @assert-count target="a.rs" symbol="test_x" min="1" word="true" -->',
    // An unquoted value, an escape, junk between attributes, a repeated attribute, an attribute of
    // another kind, and spacing other than the one form's.
    '<!-- @assert-count target=a.rs symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn \\"test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" ; symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" target="b.rs" symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" glob="*.rs" min="1" -->',
    '<!--  @assert-count target="a.rs" symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1"-->',
  ]) {
    assert.equal(at(text).length, 1, text);
  }
  // The text says one kind and the result another.
  assert.equal(at(DIRECTIVE, "assert-absence").length >= 1, true);
});

test("a comment that does not close on its line is refused", () => {
  const text = '<!-- @assert-count target="a.rs"\n  symbol="fn test_x" min="1" -->\n';
  assert.match(of(text, [count("d.md", 1, 1)]).join("\n"), /d\.md:1:1: /);
});

test("a result at a place where the text holds no comment is refused", () => {
  assert.match(of("# D\n", [count("d.md", 1, 1)]).join("\n"), /no comment/);
  assert.match(of(`${DIRECTIVE}\n`, [count("d.md", 1, 1), count("e.md", 1, 1)]).join("\n"), /e\.md:1:1/);
});

test("directive text with an attribute outside a comment spec-guard ran is refused, in any wrapper", () => {
  for (const text of [
    '[//]: # (@assert-count target="a.rs" symbol="fn test_x" min="1")',
    '@spec-ignore reason="x"',
    '@assert-count\n  target="a.rs" symbol="fn test_x" min="1"',
    "`@anything-new attr=1`",
  ]) {
    assert.equal(of(`${text}\n`).length, 1, text);
  }
  // A mention names no attribute.
  assert.deepEqual(of("The `@assert-count` directive and an `@spec-item` comment.\n"), []);
});

test("every Markdown file git lists is read, in any spelling of its extension", () => {
  for (const f of ["a.md", "b/c.MD", "d.markdown", "e.Markdown", "README.md"]) assert.ok(inUniverse(f), f);
  for (const f of ["a.mdx", "a.md.txt", "a.txt", "md", "a.rs"]) assert.ok(!inUniverse(f), f);
  assert.deepEqual(listedPaths(Buffer.from("a.md\0b/\u00e9.md\0c.rs\0")), ["a.md", "b/\u00e9.md"]);
  assert.match(commentProblems(report([]), [{ path: "x.MARKDOWN", text: "<!-- @spec-ignore -->\n" }]).join("\n"), /^x\.MARKDOWN:1:1: /);
});

test("spec-guard's report is a closed schema: any other key or value fails", () => {
  const good = () => report([count("d.md", 1, 1)]);
  assert.deepEqual(reportProblems(good(), VERSION), []);
  const plants = {
    "an unknown key": (r) => (r.extra = 1),
    "nothingVerified, even false": (r) => (r.nothingVerified = false),
    "a document no rule matched": (r) => (r.unmatchedSpecs = ["d.md"]),
    "an error": (r) => r.errors.push({ message: "x" }),
    "a warning": (r) => r.warnings.push("x"),
    "a document warning": (r) => r.specWarnings.push({ kind: "unclosed-block" }),
    "an inactive document": (r) => r.inactiveSpecs.push({ file: "d.md", status: "draft" }),
    "an exclusion": (r) => r.exclude.push("x"),
    "a command-line override": (r) => r.config.overridden.push("ignoreStatus"),
    "ignoreStatus not applied": (r) => (r.config.applied = ["comments"]),
    "another key applied": (r) => r.config.applied.push("exclude"),
    "another configuration file": (r) => (r.config.file = "package.json"),
    "another release": (r) => (r.toolVersion = "0.0.1"),
    "another tool": (r) => (r.tool = "spec-graph"),
    "another command": (r) => (r.command = "prove"),
    "another format": (r) => (r.formatVersion = 2),
    "another schema": (r) => (r.schemaVersion = 2),
    "a failed run": (r) => (r.ok = false),
    "another engine": (r) => (r.engine = "ripgrep"),
    "a summary key": (r) => (r.summary.deferred = 0),
    "a total other than the results": (r) => (r.summary.total = 2),
    "a failure counted": (r) => (r.summary.failed = 1),
    "a skip counted": (r) => (r.summary.skipped = 1),
    "an inactive document counted": (r) => (r.summary.inactive = 1),
    "documents miscounted": (r) => (r.summary.specs = 2),
    "a result key": (r) => (r.results[0].extra = 1),
    "a result missing a key": (r) => delete r.results[0].reason,
    "a result that failed": (r) => (r.results[0].ok = false),
    "a result's warning": (r) => r.results[0].warnings.push("x"),
    "a file too large to read": (r) => r.results[0].skipped.push({ file: "big.rs", reason: "too-large" }),
    "a stale baseline": (r) => r.results[0].staleBaseline.push("x"),
    "an unclassified file": (r) => (r.results[0].unclassifiedFiles = 1),
    "a baselined match": (r) => (r.results[0].baselinedMatches = 1),
    "a file not in UTF-8": (r) => (r.results[0].notUtf8Files = ["x.rs"]),
    "a blind spot": (r) => (r.results[0].blindSpots = ["x"]),
    "a count outside its bounds": (r) => (r.results[0].actual = 0),
    "a kind of no form": (r) => (r.results[0].kind = "assert-import-cycle"),
    "no bounds": (r) => (r.results[0].bounds = {}),
    "a place that is no place": (r) => (r.results[0].spec = { file: "d.md", line: "1", column: 1 }),
    "a match of another shape": (r) => (r.results[0].matches = [{ file: "a.rs" }]),
    "a masked directive of another shape": (r) => r.maskedDirectives.push({ spec: { file: "d.md", line: 1, column: 1 } }),
    "results that are no list": (r) => (r.results = {}),
  };
  for (const [name, plant] of Object.entries(plants)) {
    const r = good();
    plant(r);
    assert.notDeepEqual(reportProblems(r, VERSION), [], name);
  }
  // Present and empty is allowed where the release writes the key only sometimes.
  const r = good();
  r.unmatchedSpecs = [];
  r.results[0].notUtf8Files = [];
  r.results[0].blindSpots = [];
  assert.deepEqual(reportProblems(r, VERSION), []);
  assert.notDeepEqual(reportProblems(null, VERSION), []);
});

/// The repository's configuration of spec-guard, which each run below copies.
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, ".spec-guard.json"), "utf8"));

/// The installed spec-guard's report of `files` in a fresh directory, with `config` as its
/// configuration, and the documents it read.
function realRun(files, config = CONFIG) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-whole-"));
  try {
    fs.writeFileSync(path.join(dir, "a.rs"), "fn test_x() {}\n");
    fs.writeFileSync(path.join(dir, ".spec-guard.json"), JSON.stringify(config));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    const bin = path.join(ROOT, "node_modules/@spec-family/spec-guard/bin/spec-guard.js");
    const run = spawnSync(process.execPath, [bin, ...Object.keys(files), "--json"], { cwd: dir, encoding: "utf8" });
    assert.ok(run.stdout.trim().startsWith("{"), `spec-guard wrote no report: ${run.stderr}`);
    return problems(JSON.parse(run.stdout), Object.entries(files).map(([p, text]) => ({ path: p, text })), VERSION);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the installed spec-guard's report of directives that ran passes, at the places it gives", () => {
  // The places are counted as the release counts them, past a character outside ASCII and one
  // outside the Basic Multilingual Plane.
  const text = `# D\n\n${DIRECTIVE}\n\u2014 ${DIRECTIVE}\n\u{1D400} ${DIRECTIVE}\n`;
  assert.deepEqual(realRun({ "d.md": text }), []);
});

test("the installed spec-guard, as the repository configures it, runs a document of draft status, and without ignoreStatus the check fails", () => {
  const text = `# D\n\n**Status:** draft\n\n${DIRECTIVE}\n`;
  assert.deepEqual(realRun({ "d.md": text }), []);
  const found = realRun({ "d.md": text }, { ...CONFIG, ignoreStatus: undefined });
  assert.ok(found.some((p) => /inactive/i.test(p)), found.join("\n"));
  assert.ok(found.some((p) => /^d\.md:5:1: /.test(p)), found.join("\n"));
});

test("each route the installed spec-guard leaves unrun is refused", () => {
  const routes = {
    "an unclosed fence": `# D\n\n\`\`\`\n${DIRECTIVE}\n`,
    "a misspelled opener": '# D\n\n<!-- @asert-count target="a.rs" symbol="fn test_missing" min="1" -->\n',
    "a code span": `# D\n\nSee \`${DIRECTIVE}\`.\n`,
    "a bare flag": '# D\n\n<!-- @assert-count target="a.rs" symbol="FN TEST_X" min="1" ignore-case -->\n',
    "a one-word pragma": "# D\n\n<!-- @spec-ignore -->\n",
  };
  for (const [name, text] of Object.entries(routes)) {
    assert.notDeepEqual(realRun({ "d.md": text }), [], name);
  }
});

test("the command fails on a report it cannot read, and on a report of no run, naming why", () => {
  const cli = (input) => spawnSync(process.execPath, [path.join(ROOT, ".github/scripts/guard-whole.mjs")], { cwd: ROOT, input, encoding: "utf8" });
  const garbled = cli("spec-guard: no report");
  assert.equal(garbled.status, 1, garbled.stdout);
  assert.match(garbled.stderr, /not JSON/);
  const empty = cli("{}");
  assert.equal(empty.status, 1, empty.stdout);
  assert.match(empty.stderr, /the report's tool is undefined, not "spec-guard"/);
});
