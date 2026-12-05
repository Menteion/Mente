// The tests of .github/scripts/guard-whole.mjs, which fails when a rule written in a document reads
// as in force but spec-guard did not run it (docs/design-review.md, spec-guard-status-cannot-disable).
// Each plant below is a route by which a directive went unrun, or ran otherwise than its text says,
// while spec-guard still passed; the last group runs the installed spec-guard itself, so that the
// schema the check holds is the one the pinned release writes, and so that the guard's reading of a
// directive is held to the tool's.
//
//   node --test .github/scripts/guard-whole.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bytesProblem, commentProblems, guard, inUniverse, isAccounted, listed, problems, readDirective, reportProblems } from "./lib/guard-whole.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).devDependencies["@spec-family/spec-guard"];

/// A backslash, the one character on which the guard's grammar and spec-guard's could part.
const BS = String.fromCharCode(92);

/// `text` in UTF-16, little-endian or big-endian, with its byte order mark or none, as an editor
/// or Windows PowerShell 5.1 saves it.
function utf16(text, { big = false, mark = true } = {}) {
  const bytes = Buffer.from(`${mark ? String.fromCharCode(0xfeff) : ""}${text}`, "utf16le");
  return big ? bytes.swap16() : bytes;
}

const DIRECTIVE = '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" reason="r" -->';

/// A result of spec-guard's for DIRECTIVE at `file:line:column`, as the pinned release writes one
/// that passed.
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

/// A copy of `result` without the keys named.
const without = (result, ...keys) => Object.fromEntries(Object.entries(result).filter(([k]) => !keys.includes(k)));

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
    "[A link]: https://example.com and [an anchor]: #anchor are no hidden comments.",
    "",
  ].join("\n");
  assert.deepEqual(of(text, [count("d.md", 3, 1), count("d.md", 4, 6)]), []);
  const absence = '<!-- @assert-absence target="examples" symbol=".unwrap()" glob="*.mn" reason="r" -->';
  const present = "<!-- @assert-present file='LICENSE-MIT' reason='r' -->";
  const listed = '<!-- @assert-count target="a.rs, b.rs" symbol="fn test_x" max="2" -->';
  const results = [
    { ...count("d.md", 1, 1), kind: "assert-absence", symbol: ".unwrap()", targets: ["examples"], bounds: { max: 0 }, actual: 0, matches: [], fileMatches: [] },
    { ...without(count("d.md", 2, 1), "symbol", "engine"), kind: "assert-present", targets: [], files: ["LICENSE-MIT"], bounds: { min: 1, max: 1 } },
    { ...without(count("d.md", 3, 1), "reason"), targets: ["a.rs", "b.rs"], bounds: { max: 2 } },
  ];
  assert.deepEqual(of(`${absence}\n${present}\n${listed}\n`, results), []);
  // Lines that end in CRLF, and bounds the report writes in another order than the text.
  const both = '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" max="2" reason="r" -->';
  assert.deepEqual(of(`# D\r\n\r\n${both}\r\n`, [{ ...count("d.md", 3, 1), bounds: { max: 2, min: 1 } }]), []);
});

test("a comment's text is read whole: nothing before its opener or after its closer is part of a form", () => {
  assert.equal(isAccounted('<!-- @spec-item id="a" -->'), true);
  for (const text of ['x <!-- @spec-item id="a" -->', '<!-- @spec-item id="a" --> x', "x <!-- final pass -->"]) assert.equal(isAccounted(text), false, text);
  assert.deepEqual(Object.keys(readDirective(DIRECTIVE)), ["kind", "attributes"]);
  for (const text of [`x ${DIRECTIVE}`, `${DIRECTIVE} x`]) assert.ok(readDirective(text).problem, text);
  // A bound is a run of digits, whole.
  for (const bound of [" 1", "1x", "x1", "-1", ""]) {
    const text = `<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" max="${bound}" -->`;
    assert.match(readDirective(text).problem ?? "", /run of digits/, text);
  }
  // An item inside a comment that opens before it: the outer comment is refused, at its place.
  const found = of('x <!-- note <!-- @spec-item id="a" -->\n');
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0], /^d\.md:1:3: /);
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

test("a directive spec-guard ran is refused unless its whole text is its kind's one form, with no backslash", () => {
  const at = (text, kind = "assert-count") => of(`${text}\n`, [{ ...count("d.md", 1, 1), kind }]);
  for (const text of [
    // Flags spec-guard reads and its report leaves out: a bare flag is true.
    '<!-- @assert-count target="a.rs" symbol="FN TEST_X" min="1" ignore-case="true" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" ignore-case -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_.*" min="1" regex=true -->',
    '<!-- @assert-count target="a.rs" symbol="test_x" min="1" word="true" -->',
    // An unquoted value, an escape, junk between attributes, a repeated attribute, an attribute of
    // another kind, a kind of no form, and spacing other than the one form's.
    '<!-- @assert-count target=a.rs symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn \\"test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" ; symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" target="b.rs" symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" glob="*.rs" min="1" -->',
    '<!-- @assert-structure target="a.rs" symbol="fn test_x" min="1" -->',
    '<!--  @assert-count target="a.rs" symbol="fn test_x" min="1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1"-->',
    // A value that ends in a backslash, which spec-guard reads as an escaped quote and not the
    // value's end, so that it reads on into the next value: an attribute moved, flags smuggled
    // (the review of pull request 243). And a backslash anywhere else in a value.
    `<!-- @assert-count target="a.rs" symbol="fn test_missing" min="1" reason="r${BS}" max=" symbol=fn" -->`,
    `<!-- @assert-count target="a.rs" symbol="FN TEST_X|${BS}" max=" regex=true ignore-case" min="1" reason="r" -->`,
    `<!-- @assert-count target='a.rs' symbol='fn test_x${BS}' min='1' max=' regex=true' -->`,
    `<!-- @assert-count target="a.rs" symbol="fn${BS}test_x" min="1" -->`,
    `<!-- @assert-count target="a.rs" symbol="fn test_x${BS}${BS}" min="1" -->`,
    // A bound other than a run of digits, which spec-guard would trim, or refuse.
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min=" 1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1x" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="x1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="-1" -->',
    '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" max="" -->',
  ]) {
    assert.equal(at(text).length, 1, text);
  }
  // The text says one kind and the result another, with attributes both kinds allow.
  const found = at('<!-- @assert-count target="a.rs" symbol="fn test_x" reason="r" -->', "assert-absence");
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0], /says @assert-count, where spec-guard ran an assert-absence/);
});

test("spec-guard's report of a directive says what its text says, field by field, or the directive is refused", () => {
  const at = (text, result) => of(`${text}\n`, [result]);
  const base = count("d.md", 1, 1);
  assert.deepEqual(at(DIRECTIVE, base), []);
  const plants = {
    "another symbol": { symbol: "fn" },
    "another reason": { reason: "other" },
    "another target": { targets: ["b.rs"] },
    "a target more": { targets: ["a.rs", "b.rs"] },
    "another minimum": { bounds: { min: 0 } },
    "a maximum the text does not give": { bounds: { min: 1, max: 1 } },
    "a file, on a count": { files: ["a.rs"] },
  };
  for (const [name, plant] of Object.entries(plants)) {
    const found = at(DIRECTIVE, { ...base, ...plant });
    assert.equal(found.length, 1, `${name}: ${found.join("\n")}`);
    assert.match(found[0], /read the directive differently/, name);
  }
  // A reason the text does not give, and none where it gives one.
  const unreasoned = '<!-- @assert-count target="a.rs" symbol="fn test_x" min="1" -->';
  assert.deepEqual(at(unreasoned, without(base, "reason")), []);
  assert.equal(at(unreasoned, base).length, 1);
  assert.equal(at(DIRECTIVE, without(base, "reason")).length, 1);
  // A path is compared in the form spec-guard normalises it to.
  for (const [target, targets] of [["./a.rs", ["a.rs"]], ["sub/", ["sub"]], ["sub/../a.rs, ./b.rs", ["a.rs", "b.rs"]], [".", ["."]]]) {
    const text = `<!-- @assert-count target="${target}" symbol="fn test_x" min="1" reason="r" -->`;
    assert.deepEqual(at(text, { ...base, targets }), [], target);
    assert.equal(at(text, { ...base, targets: [target] }).length, target === "." ? 0 : 1, target);
  }
  // A target list that names nothing is the root.
  const rooted = '<!-- @assert-count symbol="fn test_x" min="1" reason="r" -->';
  assert.deepEqual(at(rooted, { ...base, targets: ["."] }), []);
  assert.equal(at(rooted, base).length, 1);
  // An absence is bounded by 0, and a present by its files.
  const absence = '<!-- @assert-absence target="a.rs" symbol="x" reason="r" -->';
  const ran = { ...base, kind: "assert-absence", symbol: "x", bounds: { max: 0 }, actual: 0, matches: [], fileMatches: [] };
  assert.deepEqual(at(absence, ran), []);
  assert.equal(at(absence, { ...ran, bounds: { max: 1 } }).length, 1);
  const present = '<!-- @assert-present file="a.rs, b.rs" reason="r" -->';
  const exists = { ...without(base, "symbol", "engine"), kind: "assert-present", targets: [], files: ["a.rs", "b.rs"], bounds: { min: 2, max: 2 }, actual: 2 };
  assert.deepEqual(at(present, exists), []);
  assert.equal(at(present, { ...exists, files: ["a.rs"] }).length, 1);
  assert.equal(at(present, { ...exists, bounds: { min: 1, max: 1 }, actual: 1 }).length, 1);
  // A symbol on a present is outside the schema too: the comparison names it on its own.
  assert.match(at(present, { ...exists, symbol: "x" }).join(" | "), /ran it with symbol "x", where its text reads symbol absent/);
  assert.deepEqual(at('<!-- @assert-present file="./a.rs, sub/b.rs" reason="r" -->', { ...exists, files: ["a.rs", "sub/b.rs"] }), []);
});

test("a comment that does not close on its line is refused", () => {
  const text = '<!-- @assert-count target="a.rs"\n  symbol="fn test_x" min="1" -->\n';
  assert.match(of(text, [count("d.md", 1, 1)]).join("\n"), /d\.md:1:1: /);
});

test("a result at a place where the text holds no comment is refused", () => {
  assert.match(of("# D\n", [count("d.md", 1, 1)]).join("\n"), /no comment/);
  assert.match(of(`${DIRECTIVE}\n`, [count("d.md", 1, 1), count("e.md", 1, 1)]).join("\n"), /e\.md:1:1/);
});

test("directive text with an attribute outside a comment spec-guard ran is refused, in a hidden comment too", () => {
  for (const text of [
    '[//]: # (@assert-count target="a.rs" symbol="fn test_x" min="1")',
    '[//]: # (@assert-count target = "a.rs" symbol = "fn test_missing" min = "1")',
    '[//]: # (&#64;assert-count target="a.rs" symbol="fn test_missing" min="1")',
    '   [note]: <> (@assert-count target="a.rs" min="1")',
    '> [//]: # (@assert-count target="a.rs" min="1")',
    '@spec-ignore reason="x"',
    '@assert-count\n  target="a.rs" symbol="fn test_x" min="1"',
    "`@anything-new attr=1`",
    '@assert-count target ="a.rs"',
    '&#64;assert-count target="a.rs"',
    '&#0064;assert-count target="a.rs"',
    '&#x40;assert-count target="a.rs"',
    '&#X0040;spec-ignore reason="x"',
    '&commat;assert-count target="a.rs"',
  ]) {
    const found = of(`${text}\n`);
    assert.equal(found.length, 1, `${text}: ${found.join("\n")}`);
  }
  // A mention names no attribute, and an address or a link is no directive.
  assert.deepEqual(of("The `@assert-count` directive and an `@spec-item` comment.\n"), []);
  assert.deepEqual(of("Write to a@b.c.\n\n[x]: https://example.com\n[y]: #anchor\n"), []);
  assert.deepEqual(of("Prose with [a]: # (inside it) is shown as it is.\n"), []);
  // Prose that renders as nothing holds no directive, so it is no rule left unrun.
  assert.deepEqual(of("[//]: # (a note)\n   [note]: <> (anything)\n[x]: <#>\n"), []);
});

test("every Markdown file git lists is read, in any spelling of its extension, a name that is not UTF-8 is refused, and so is Markdown by another extension", () => {
  for (const f of ["a.md", "b/c.MD", "d.markdown", "e.Markdown", "README.md"]) assert.ok(inUniverse(f), f);
  for (const f of ["a.mdx", "a.md.txt", "a.txt", "md", "a.rs"]) assert.ok(!inUniverse(f), f);
  const accented = `b/${String.fromCharCode(0xe9)}.md`;
  assert.deepEqual(listed(Buffer.from(`a.md\0${accented}\0c.rs\0`, "utf8")), { paths: ["a.md", accented], problems: [] });
  // d/<0xe9>.md, a name in Latin-1, which UTF-8 reads as another name.
  const latin = Buffer.from([0x64, 0x2f, 0xe9, 0x2e, 0x6d, 0x64, 0, 0x61, 0x2e, 0x6d, 0x64, 0, 0xe9, 0x2e, 0x72, 0x73, 0]);
  const { paths, problems: found } = listed(latin);
  assert.deepEqual(paths, ["a.md"]);
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0], /not UTF-8/);
  assert.match(commentProblems(report([]), [{ path: "x.MARKDOWN", text: "<!-- @spec-ignore -->\n" }]).join("\n"), /^x\.MARKDOWN:1:1: /);
  // A file GitHub renders as Markdown by an extension other than .md or .markdown is refused, so
  // that no Markdown file stands outside the guard's universe.
  const others = ["docs/a.mdown", "b.MKD", "c.mkdn", "d.mdwn", "e.mkdown", "f.ronn", "g.livemd", "h.workbook", "i.scd", "j.litcoffee", "k.Rmd", "l.qmd", "m.mdx", "site/contents.lr", "contents.lr"];
  const listing = listed(Buffer.from([...others, "a.md", "notes.txt", "a.mdownx", "xcontents.lr", "a.md.bak"].join("\0"), "utf8"));
  assert.deepEqual(listing.paths, ["a.md"]);
  assert.equal(listing.problems.length, others.length, listing.problems.join("\n"));
  others.forEach((name, i) => assert.match(listing.problems[i], new RegExp(`^"${name.replace(/\./g, "[.]")}": a file git lists that GitHub renders as Markdown`)));
});

test("a Markdown file's bytes are judged only when every reader decodes them one way", () => {
  // The final pass of pull request 243: spec-guard decodes a UTF-16 file by its byte order mark,
  // where UTF-8 shows the guard no comment at all.
  const text = `# D\n\n${DIRECTIVE}\n`;
  for (const [name, bytes, why] of [
    ["UTF-16LE with a byte order mark", utf16(text), /starts with a byte order mark/],
    ["UTF-16BE with a byte order mark", utf16(text, { big: true }), /starts with a byte order mark/],
    ["UTF-16LE with none", utf16(text, { mark: false }), /holds a NUL byte/],
    ["UTF-16BE with none", utf16(text, { big: true, mark: false }), /holds a NUL byte/],
    ["UTF-8 with a byte order mark", Buffer.from(`${String.fromCharCode(0xfeff)}${text}`, "utf8"), /starts with a byte order mark/],
    ["UTF-8 with a NUL byte", Buffer.from(`${text}\0`, "utf8"), /holds a NUL byte/],
    ["Latin-1", Buffer.from(`${text}${String.fromCharCode(0xe9)}\n`, "latin1"), /is not UTF-8/],
  ]) {
    assert.match(bytesProblem(bytes) ?? "", why, name);
  }
  for (const ok of ["", text, `${String.fromCodePoint(0x2014)} ${String.fromCodePoint(0x1d400)} ${text}`]) assert.equal(bytesProblem(Buffer.from(ok, "utf8")), null, ok);
  // A1: a document outside spec-guard's globs, UTF-16 with a mark, holding a directive that would
  // fail; A3: the same with no mark; C1: a misspelled opener. Each is refused for its bytes, at its
  // path, and the same text in UTF-8 is read.
  const missing = '<!-- @assert-count target="a.rs" symbol="fn test_missing" min="1" -->';
  const misspelled = '<!-- @asert-count target="a.rs" symbol="fn test_missing" min="1" -->';
  for (const [name, path, plain, mark, why] of [
    ["A1", "SECURITY.md", `# S\n\n${missing}\n`, true, /^SECURITY\.md: a Markdown file that starts with a byte order mark/],
    ["A3", "SECURITY.md", `# S\n\n${missing}\n`, false, /^SECURITY\.md: a Markdown file that holds a NUL byte/],
    ["C1", "d.md", `# D\n\n${misspelled}\n`, true, /^d\.md: a Markdown file that starts with a byte order mark/],
  ]) {
    const found = guard(report([]), [{ path, bytes: utf16(plain, { mark }) }], VERSION);
    assert.equal(found.length, 1, `${name}: ${found.join("\n")}`);
    assert.match(found[0], why, name);
    assert.match(guard(report([]), [{ path, bytes: Buffer.from(plain, "utf8") }], VERSION).join("\n"), /^(SECURITY|d)\.md:3:1: /, `${name} in UTF-8`);
  }
  // A file read is judged with the rest: one in UTF-8 beside one refused.
  assert.deepEqual(guard(report([]), [{ path: "a.md", bytes: Buffer.from("# A\n") }], VERSION), []);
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
    "a root that is no path": (r) => (r.root = 1),
    "a report with no duration": (r) => (r.durationMs = "1"),
    "no document read": (r) => {
      r.specFiles = [];
      r.summary.specs = 0;
    },
    "a summary key": (r) => (r.summary.deferred = 0),
    "a total other than the results": (r) => (r.summary.total = 2),
    "a failure counted": (r) => (r.summary.failed = 1),
    "a skip counted": (r) => (r.summary.skipped = 1),
    "an inactive document counted": (r) => (r.summary.inactive = 1),
    "documents miscounted": (r) => (r.summary.specs = 2),
    "a result key": (r) => (r.results[0].extra = 1),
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
    "a match whose file is no path": (r) => (r.results[0].matches[0].file = 1),
    "a match whose text is no text": (r) => (r.results[0].matches[0].text = 1),
    "a match whose line is no count": (r) => (r.results[0].matches[0].line = "1"),
    "a place at line 0": (r) => (r.results[0].spec.line = 0),
    "a place at column 0": (r) => (r.results[0].spec.column = 0),
    "a result that is no object": (r) => (r.results[0] = null),
    "a file match whose file is no path": (r) => (r.results[0].fileMatches[0].file = 1),
    "a file match whose count is no count": (r) => (r.results[0].fileMatches[0].count = -1),
    "a masked directive inside nothing named": (r) => r.maskedDirectives.push({ spec: { file: "d.md", line: 1, column: 1 }, inside: 1 }),
    "a masked directive at no place": (r) => r.maskedDirectives.push({ spec: { file: "d.md", line: 0, column: 1 }, inside: "code-span" }),
    "a result's engine": (r) => (r.results[0].engine = "ripgrep"),
    "a result with no duration": (r) => (r.results[0].durationMs = "1"),
    "a description that is no text": (r) => (r.results[0].description = 1),
    "a message that is no text": (r) => (r.results[0].message = null),
    "a reason that is no text": (r) => (r.results[0].reason = 1),
    "a symbol that is no text": (r) => (r.results[0].symbol = ["fn"]),
    "targets that are no list": (r) => (r.results[0].targets = "a.rs"),
    "files that are no list of paths": (r) => (r.results[0].files = [1]),
    "comment matches that are no count": (r) => (r.results[0].commentMatches = -1),
    "a file match of another shape": (r) => (r.results[0].fileMatches = [{ file: "a.rs" }]),
    "a masked directive of another shape": (r) => r.maskedDirectives.push({ spec: { file: "d.md", line: 1, column: 1 } }),
    "results that are no list": (r) => (r.results = {}),
  };
  // Each plant breaks one check alone, so that every check is seen to fail on its own.
  const other = [];
  for (const [name, plant] of Object.entries(plants)) {
    const r = good();
    plant(r);
    const found = reportProblems(r, VERSION);
    if (found.length !== 1) other.push(`${name}: ${found.length}: ${found.join(" | ")}`);
  }
  assert.deepEqual(other, []);
  // A key missing fails the key set, and the check of its value as well.
  for (const key of ["message", "spec", "actual"]) {
    const r = good();
    delete r.results[0][key];
    assert.match(reportProblems(r, VERSION).join(" | "), /holds the keys/, key);
  }
  // Present and empty is allowed where the release writes the key only sometimes, and a reason
  // only where the text gives one.
  const r = good();
  r.unmatchedSpecs = [];
  r.maskedDirectives.push({ spec: { file: "d.md", line: 2, column: 5 }, inside: "code-span" });
  r.results[0].notUtf8Files = [];
  r.results[0].blindSpots = [];
  delete r.results[0].reason;
  assert.deepEqual(reportProblems(r, VERSION), []);
  assert.notDeepEqual(reportProblems(null, VERSION), []);
  // A result with no place, or none at all, is refused, never a crash of the guard.
  for (const results of [[null], [{ ...count("d.md", 1, 1), spec: null }], [without(count("d.md", 1, 1), "spec")]]) {
    assert.notDeepEqual(problems(report(results), doc(`${DIRECTIVE}\n`), VERSION), [], JSON.stringify(results[0]?.spec));
  }
});

/// The repository's configuration of spec-guard, which each run below copies.
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, ".spec-guard.json"), "utf8"));

/// The files a directive of the runs below reads, by default.
const FIXTURES = { "a.rs": "fn test_x() {}\n" };

/// The installed spec-guard's report of `files` in a fresh directory, with `config` as its
/// configuration, `fixtures` beside them and a copy of each file of the repository `copies` names,
/// and the documents it read.
function realReport(files, config = CONFIG, copies = [], fixtures = FIXTURES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-whole-"));
  try {
    for (const [name, text] of Object.entries(fixtures)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    fs.writeFileSync(path.join(dir, ".spec-guard.json"), JSON.stringify(config));
    for (const file of copies) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
    }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    const bin = path.join(ROOT, "node_modules/@spec-family/spec-guard/bin/spec-guard.js");
    const run = spawnSync(process.execPath, [bin, ...Object.keys(files), "--json"], { cwd: dir, encoding: "utf8" });
    assert.ok(run.stdout.trim().startsWith("{"), `spec-guard wrote no report: ${run.stderr}`);
    const bytes = Object.entries(files).map(([p, content]) => ({ path: p, bytes: Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8") }));
    return { report: JSON.parse(run.stdout), files: bytes, documents: bytes.map(({ path: p, bytes: b }) => ({ path: p, text: b.toString("utf8") })) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/// The guard's problems with the installed spec-guard's run of `files`, each text or bytes, as the
/// command finds them.
function realRun(files, config = CONFIG, copies = []) {
  const { report: r, files: bytes } = realReport(files, config, copies);
  return guard(r, bytes, VERSION);
}

test("the installed spec-guard's report of directives that ran passes, at the places it gives", () => {
  // The places are counted as the release counts them, past a character outside ASCII and one
  // outside the Basic Multilingual Plane.
  const text = `# D\n\n${DIRECTIVE}\n${String.fromCodePoint(0x2014)} ${DIRECTIVE}\n${String.fromCodePoint(0x1d400)} ${DIRECTIVE}\n`;
  assert.deepEqual(realRun({ "d.md": text }), []);
});

test("the installed spec-guard, as the repository configures it, runs a document of draft status, and without ignoreStatus the check fails", () => {
  const text = `# D\n\n**Status:** draft\n\n${DIRECTIVE}\n`;
  assert.deepEqual(realRun({ "d.md": text }), []);
  const found = realRun({ "d.md": text }, { ...CONFIG, ignoreStatus: undefined });
  assert.ok(found.some((p) => /inactive/i.test(p)), found.join("\n"));
  assert.ok(found.some((p) => /^d\.md:5:1: /.test(p)), found.join("\n"));
});

test("each route the installed spec-guard leaves unrun, or runs otherwise than its text says, is refused", () => {
  const routes = {
    "an unclosed fence": `# D\n\n\`\`\`\n${DIRECTIVE}\n`,
    "a misspelled opener": '# D\n\n<!-- @asert-count target="a.rs" symbol="fn test_missing" min="1" -->\n',
    "a code span": `# D\n\nSee \`${DIRECTIVE}\`.\n`,
    "a bare flag": '# D\n\n<!-- @assert-count target="a.rs" symbol="FN TEST_X" min="1" ignore-case -->\n',
    "a one-word pragma": "# D\n\n<!-- @spec-ignore -->\n",
    "an attribute moved by an escape": `# D\n\n<!-- @assert-count target="a.rs" symbol="fn test_missing" min="1" reason="r${BS}" max=" symbol=fn" -->\n`,
    "flags smuggled by an escape": `# D\n\n<!-- @assert-count target="a.rs" symbol="FN TEST_X|${BS}" max=" regex=true ignore-case" min="1" reason="r" -->\n`,
    "flags smuggled into a reason by an escape": `# D\n\n<!-- @assert-count target="a.rs" symbol="FN TEST_X|${BS}" reason=" regex=true ignore-case" min="1" -->\n`,
    "a hidden comment": '# D\n\n[//]: # (@assert-count target = "a.rs" symbol = "fn test_missing" min = "1")\n',
    "a misspelled opener in UTF-16 with a byte order mark": utf16('# D\n\n<!-- @asert-count target="a.rs" symbol="fn test_missing" min="1" -->\n'),
    "a code span in UTF-16BE with a byte order mark": utf16('# D\n\nSee `<!-- @assert-count target="a.rs" symbol="fn test_missing" min="1" -->`.\n', { big: true }),
  };
  for (const [name, text] of Object.entries(routes)) {
    assert.notDeepEqual(realRun({ "d.md": text }), [], name);
  }
  // A1 and A3 of the final pass: a document outside spec-guard's globs, which it never reads, in
  // UTF-16 with a byte order mark and with none, holding a directive that would fail. The command
  // reads it beside the installed spec-guard's report of the rest, and the guard refuses it.
  for (const [name, mark] of [["A1", true], ["A3", false]]) {
    const { report: r, files } = realReport({ "d.md": `# D\n\n${DIRECTIVE}\n` });
    const outside = { path: "SECURITY.md", bytes: utf16('# S\n\n<!-- @assert-count target="a.rs" symbol="fn test_missing" min="1" -->\n', { mark }) };
    const found = guard(r, [...files, outside], VERSION);
    assert.equal(found.length, 1, `${name}: ${found.join("\n")}`);
    assert.match(found[0], /^SECURITY\.md: a Markdown file that /, name);
  }
});

test("the review's plants on CLAUDE.md's directive of English text pass spec-guard and are refused", () => {
  // The line of CLAUDE.md as it stands, with the file it names, the two plants the review of pull
  // request 243 made of it, and a third through a reason: each passes spec-guard, which runs
  // another symbol, or a pattern with flags, than the guard reads. The line is taken out of its
  // list item, where its indent would make it a block of code.
  const line = fs.readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8").split("\n").find((l) => l.includes('symbol="fn test_repository_text_is_english"'))?.trim();
  assert.ok(line !== undefined, "CLAUDE.md holds the directive of its English text");
  const symbol = 'symbol="fn test_repository_text_is_english"';
  const reason = 'reason="No CJK character in a file of the working tree"';
  assert.ok(line.includes(`${symbol} min="1" ${reason}`), line);
  const plants = {
    "a symbol moved by an escape": line.replace(symbol, 'symbol="fn test_no_such_test_anywhere"').replace(reason, `${reason.slice(0, -1)}${BS}" max=" symbol=fn"`),
    "flags smuggled by an escape": line.replace(symbol, `symbol="FN TEST_REPOSITORY_TEXT_IS_ENGLISH|${BS}" max=" regex=true ignore-case"`),
    // The same through a reason, which holds free text, so that no rule of bounds catches it.
    "flags smuggled into a reason by an escape": line.replace(`${symbol} min="1" ${reason}`, `symbol="FN TEST_REPOSITORY_TEXT_IS_ENGLISH|${BS}" reason=" regex=true ignore-case" min="1"`),
  };
  const copies = ["compiler/mente-cli/tests/gates.rs"];
  const run = (text) => realReport({ "CLAUDE.md": `# C\n\n${text}\n` }, CONFIG, copies);
  const stands = run(line);
  assert.deepEqual(problems(stands.report, stands.documents, VERSION), [], "the line as it stands");
  for (const [name, planted] of Object.entries(plants)) {
    const { report: r, documents } = run(planted);
    assert.equal(r.ok, true, `${name}: spec-guard passes it`);
    assert.notDeepEqual(problems(r, documents, VERSION), [], name);
  }
});

test("the guard reads each directive it accepts as the installed spec-guard runs it, over random directives", () => {
  // Random directives of each kind in the one form: values drawn from characters that include a
  // backslash and both quotes, and lists of paths in spellings spec-guard normalises. Every one the
  // guard accepts is run by the installed spec-guard, over files that hold no character a symbol
  // can, so that each passes; the guard must find no problem at all, and every field the report
  // gives must be what the test reads in the text itself. A directive the guard refuses is out of
  // the comparison.
  let state = 243;
  const random = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 4294967296;
  };
  const pick = (xs) => xs[Math.floor(random() * xs.length)];
  const CHARS = ["a", "b", "x", "y", "s", "m", "i", "n", " ", "_", ".", "|", "=", "-", ">", BS, '"', "'"];
  const text = (quote, least) => {
    let v = "";
    const length = least + Math.floor(random() * 9);
    while (v.length < length) {
      const c = pick(CHARS);
      if (c !== quote) v += c;
    }
    return v;
  };
  // Each list of paths drawn, with the paths spec-guard reads it as, written out here.
  const TARGETS = {
    "a.rs": ["a.rs"],
    "a.rs, b.rs": ["a.rs", "b.rs"],
    "b.rs a.rs": ["b.rs", "a.rs"],
    "./a.rs": ["a.rs"],
    "sub/": ["sub"],
    sub: ["sub"],
    "./sub/c.rs,a.rs": ["sub/c.rs", "a.rs"],
    "sub/../b.rs": ["b.rs"],
  };
  const FILES = {
    "a.rs": ["a.rs"],
    "a.rs, b.rs": ["a.rs", "b.rs"],
    "./sub/c.rs": ["sub/c.rs"],
    "b.rs a.rs": ["b.rs", "a.rs"],
    "sub/c.rs,./a.rs": ["sub/c.rs", "a.rs"],
  };
  const drawn = [];
  for (let n = 0; n < 600; n++) {
    const kind = pick(["assert-count", "assert-absence", "assert-present"]);
    const parts = [];
    const expect = { files: [], targets: [] };
    const attribute = (name, value) => {
      const quote = pick(['"', "'"]);
      const v = value ?? text(quote, 1);
      parts.push(` ${name}=${quote}${v}${quote}`);
      return v;
    };
    if (kind === "assert-present") {
      const file = pick(Object.keys(FILES));
      attribute("file", file);
      expect.files = FILES[file];
      expect.bounds = { min: expect.files.length, max: expect.files.length };
    } else {
      const target = pick(Object.keys(TARGETS));
      attribute("target", target);
      expect.targets = TARGETS[target];
      expect.symbol = attribute("symbol");
      if (kind === "assert-count") {
        const shape = pick(["both", "max", "min"]);
        expect.bounds = {};
        if (shape !== "max") expect.bounds.min = Number(attribute("min", "0"));
        if (shape !== "min") expect.bounds.max = Number(attribute("max", String(Math.floor(random() * 3))));
      } else {
        expect.bounds = { max: 0 };
        if (random() < 0.5) attribute("glob", "*.rs");
      }
    }
    if (random() < 0.7) expect.reason = attribute("reason");
    parts.sort(() => random() - 0.5);
    drawn.push({ kind, line: `<!-- @${kind}${parts.join("")} -->`, expect });
  }
  // As the guard cuts a comment, at its first closer: a line whose only closer is its end.
  const accepted = drawn.filter(({ line }) => line.endsWith(" -->") && !line.slice(0, -3).includes("-->") && readDirective(line).problem === undefined);
  for (const kind of ["assert-count", "assert-absence", "assert-present"]) {
    const of = accepted.filter((d) => d.kind === kind).length;
    assert.ok(of >= 60, `only ${of} random directives of ${kind} are in the one form`);
  }
  const lists = accepted.filter(({ expect }) => expect.targets.length + expect.files.length > 1).length;
  assert.ok(lists >= 60, `only ${lists} random directives name more than one path`);
  const document = `# D\n\n${accepted.map((d) => d.line).join("\n")}\n`;
  const { report: r, files } = realReport({ "d.md": document }, CONFIG, [], { "a.rs": "0123\n", "b.rs": "4567\n", "sub/c.rs": "89\n" });
  // Keys in one order, so that two objects compare by what they hold.
  const canon = (v) => JSON.stringify(v, (_, x) => (x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
  const disagree = [];
  accepted.forEach(({ line, expect }, i) => {
    const result = r.results.find((x) => x.spec.line === i + 3);
    if (result === undefined) {
      const error = r.errors.find((x) => x.spec.line === i + 3);
      disagree.push(`${line}: spec-guard ran nothing here: ${error?.message}`);
      return;
    }
    const ran = { symbol: result.symbol, reason: result.reason, targets: result.targets, files: result.files, bounds: result.bounds };
    if (canon(ran) !== canon(expect)) disagree.push(`${line}: spec-guard ran ${canon(ran)}, the text reads ${canon(expect)}`);
  });
  assert.deepEqual(disagree.slice(0, 5), [], `${disagree.length} of ${accepted.length} directives read two ways`);
  // And the guard itself, end to end, finds nothing to refuse in what spec-guard ran.
  assert.deepEqual(guard(r, files, VERSION).slice(0, 5), []);
});

/// The environment without git's own variables, so that a run in a repository the test makes reads
/// that repository and no other.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

test("the command fails on a report it cannot read, and on a report of no run, naming why", () => {
  const cli = (input) => spawnSync(process.execPath, [path.join(ROOT, ".github/scripts/guard-whole.mjs")], { cwd: ROOT, input, encoding: "utf8" });
  const garbled = cli("spec-guard: no report");
  assert.equal(garbled.status, 1, garbled.stdout);
  assert.match(garbled.stderr, /not JSON/);
  const empty = cli("{}");
  assert.equal(empty.status, 1, empty.stdout);
  assert.match(empty.stderr, /the report's tool is undefined, not "spec-guard"/);
});

test("the command refuses a Markdown file git lists that it cannot read, unless git lists it as deleted, one whose name or bytes are not UTF-8, and Markdown by another extension", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-whole-cli-"));
  try {
    const git = (...args) => {
      const run = spawnSync("git", args, { cwd: dir, env: ENV, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
    };
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { "@spec-family/spec-guard": VERSION } }));
    for (const f of ["d.md", "e.md", "f.md"]) fs.writeFileSync(path.join(dir, f), "# A document\n");
    git("add", "d.md", "e.md");
    const cli = () => spawnSync(process.execPath, [path.join(ROOT, ".github/scripts/guard-whole.mjs")], { cwd: dir, env: ENV, input: JSON.stringify(report([])), encoding: "utf8" });
    const all = cli();
    assert.equal(all.status, 0, all.stderr);
    // Deleted from the working tree and still in the index: git lists it as deleted.
    fs.rmSync(path.join(dir, "d.md"));
    const deleted = cli();
    assert.equal(deleted.status, 0, deleted.stderr);
    // Gone from the working tree, and not deleted by git's account: refused.
    git("update-index", "--skip-worktree", "e.md");
    fs.rmSync(path.join(dir, "e.md"));
    const unread = cli();
    assert.equal(unread.status, 1, unread.stdout);
    assert.match(unread.stderr, /e\.md: a Markdown file git lists that the guard cannot read/);
    fs.writeFileSync(path.join(dir, "e.md"), "# A document\n");
    assert.equal(cli().status, 0);
    // A file in UTF-16, which the command reads as bytes and the checks refuse.
    fs.writeFileSync(path.join(dir, "u.md"), utf16("# A document\n"));
    const wide = cli();
    assert.equal(wide.status, 1, wide.stdout);
    assert.match(wide.stderr, /u\.md: a Markdown file that starts with a byte order mark/);
    fs.rmSync(path.join(dir, "u.md"));
    // Markdown by another extension, untracked and unignored.
    fs.writeFileSync(path.join(dir, "n.mdown"), "# A document\n");
    const other = cli();
    assert.equal(other.status, 1, other.stdout);
    assert.match(other.stderr, /"n\.mdown": a file git lists that GitHub renders as Markdown/);
    fs.rmSync(path.join(dir, "n.mdown"));
    assert.equal(cli().status, 0);
    // d/<0xe9>.md in the index, a name in Latin-1 that no reader opens as the file git means.
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, env: ENV, input: "# x\n", encoding: "utf8" }).stdout.trim();
    const entry = Buffer.concat([Buffer.from(`100644 ${blob}\t`), Buffer.from([0x64, 0x2f, 0xe9, 0x2e, 0x6d, 0x64]), Buffer.from("\n")]);
    assert.equal(spawnSync("git", ["update-index", "--index-info"], { cwd: dir, env: ENV, input: entry }).status, 0);
    const latin = cli();
    assert.equal(latin.status, 1, latin.stdout);
    assert.match(latin.stderr, /a Markdown file git lists by a name that is not UTF-8/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
