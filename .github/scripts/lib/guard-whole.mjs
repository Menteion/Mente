// Fails when a rule written in a document reads as in force but spec-guard did not run it
// (docs/design-review.md, spec-guard-status-cannot-disable).
//
// spec-guard runs a directive only where it reads one, and passes over everything else without a
// word: a document whose status line says draft, a directive under an unclosed fence or in a code
// span, a misspelled opener, a document outside its script's globs, and a flag such as
// `ignore-case` that its report leaves out. Listing those routes would be a denylist, which leaks
// as the tools grow, so this check reads the result instead:
//
// - Every comment opener in every Markdown file git lists is accounted for: a directive spec-guard
//   ran, at the place its report gives, whose whole text is its kind's one form, with no backslash
//   in a value, and whose reported symbol, reason, targets, files and bounds are what that text
//   says, so that the guard and spec-guard never read one text two ways; a `@spec-item` of the one
//   form; or one of the exact texts LISTED holds. Directive text with an attribute anywhere else,
//   its `@` written plain or as a character reference, whatever renders it or hides it, is refused.
// - A Markdown file git lists whose name is not UTF-8, that cannot be read, or whose bytes are not
//   exactly UTF-8, with no byte order mark and no NUL byte, is refused: the guard judges only text
//   every reader decodes one way. So is a file of any extension GitHub renders as Markdown other
//   than `.md` and `.markdown`, so that the guard's universe is every Markdown file.
// - spec-guard's report is a closed schema: every key at every level and its allowed value, so a
//   release that adds an outcome is read again before it is trusted.
//
// Held by review only: rules written in a file that is not Markdown; directive text spelled
// otherwise, such as a character reference or an escape inside its name, or a look-alike of its
// `@`; the value of `comments` in .spec-guard.json, which the report shows applied and not what it
// says; and these files, which a pull request that changes them runs in its own checks, held by
// code-owner review and the policy's pins.
//
// The checks are here, as functions of git's list, the files' bytes and the report, so that the
// tests run them on planted input; ../guard-whole.mjs reads those and runs the checks, decoding
// nothing itself.

import { posix } from "node:path";

/// Whether `file`, a path git lists, is a Markdown file: `.md` or `.markdown`, in any case.
export const inUniverse = (file) => /\.(md|markdown)$/i.test(file);

/// The names of git's list, written `-z`, each split at its NUL byte and read as UTF-8, with whether
/// the text read is the name's bytes again. Latin-1 maps each byte to one character and back, so
/// the split keeps every byte of every name.
function names(buffer) {
  return buffer
    .toString("latin1")
    .split("\0")
    .filter((s) => s !== "")
    .map((s) => {
      const bytes = Buffer.from(s, "latin1");
      const name = bytes.toString("utf8");
      return { name, whole: Buffer.from(name, "utf8").equals(bytes) };
    });
}

/// The names GitHub renders as Markdown other than `.md` and `.markdown`: the extensions and the
/// file name its language list (github-linguist) gives Markdown, and the extensions of the languages
/// written in Markdown, Literate CoffeeScript, R Markdown and MDX. Refused wherever git lists one,
/// so that Markdown here is `.md` or `.markdown` alone and the guard reads every Markdown file.
const OTHER_MARKDOWN = /(?:\.(?:livemd|mdown|mdwn|mkd|mkdn|mkdown|ronn|scd|workbook|litcoffee|rmd|qmd|mdx)|(?:^|\/)contents\.lr)$/i;

/// The Markdown files of git's list, written `-z`, as `{ paths, problems }`: each path whole,
/// whatever its characters; a problem for each name that is not UTF-8, which no reader here opens
/// as the path git means; and one for each file GitHub renders as Markdown by another extension,
/// which the guard does not read. One reading gives both, so that no caller takes the paths and
/// leaves such a file out of scope unreported.
export function listed(buffer) {
  const all = names(buffer);
  const markdown = all.filter((n) => inUniverse(n.name));
  return {
    paths: markdown.filter((n) => n.whole).map((n) => n.name),
    problems: [
      ...markdown
        .filter((n) => !n.whole)
        .map((n) => `${JSON.stringify(n.name)}: a Markdown file git lists by a name that is not UTF-8, which the guard cannot open as the file git means: rename it`),
      ...all
        .filter((n) => OTHER_MARKDOWN.test(n.name))
        .map((n) => `${JSON.stringify(n.name)}: a file git lists that GitHub renders as Markdown, by an extension other than .md or .markdown, which the guard does not read: rename it to .md`),
    ],
  };
}

/// The byte order marks of UTF-8, of UTF-16 big-endian and of UTF-16 little-endian (which UTF-32
/// little-endian's begins with).
const MARKS = [
  [0xef, 0xbb, 0xbf],
  [0xfe, 0xff],
  [0xff, 0xfe],
].map((mark) => Buffer.from(mark));

/// Why the bytes of a Markdown file are not text that every reader decodes one way, as a clause
/// after "a Markdown file that", or null. spec-guard and editors decode a file by its byte order
/// mark, as UTF-16 or with the mark stripped, where UTF-8 alone would read it otherwise; UTF-16
/// without a mark holds NUL bytes; and a byte UTF-8 does not decode becomes another character. So
/// the guard judges only bytes that UTF-8 decodes and encodes back as they are, with no mark and no
/// NUL byte (the final pass of pull request 243).
export function bytesProblem(bytes) {
  if (MARKS.some((mark) => bytes.subarray(0, mark.length).equals(mark))) return "starts with a byte order mark";
  if (bytes.includes(0)) return "holds a NUL byte, as UTF-16 text does";
  if (!Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) return "is not UTF-8";
  return null;
}

/// The exact texts of a comment spec-guard does not run that a document may hold, each a mark a
/// tool reads: the markers spec-brief writes around an archived brief's banner, and the marks around
/// the final pass's own section of `.claude/agents/reviewer-final.md`, which the records test reads
/// (FINAL_PASS in compiler/mente-cli/tests/records.rs). A list of texts, not of shapes, so that no
/// one-word pragma of a tool, `<!-- @spec-ignore -->` say, passes for one.
export const LISTED = ["<!-- spec-brief:banner -->", "<!-- /spec-brief:banner -->", "<!-- final pass -->", "<!-- end of the final pass -->"];

/// Each kind of directive spec-guard runs, with the attributes its one form may hold.
export const ATTRIBUTES = {
  "assert-count": ["target", "symbol", "min", "max", "reason"],
  "assert-present": ["file", "reason"],
  "assert-absence": ["target", "symbol", "glob", "reason"],
};

/// A directive's one form, matched against its whole text: the opener, one space, a kind of
/// ATTRIBUTES, then each attribute after one space as `name="value"` or `name='value'`, and one
/// space before the closer. A value holds no backslash: spec-guard reads `\"` inside a value as a
/// quote and not its end, so with one the two would read different attributes from one text (the
/// review of pull request 243). No bare flag, unquoted value or anything between attributes is read.
const FORM = new RegExp(String.raw`^<!-- @(${Object.keys(ATTRIBUTES).join("|")})((?: [a-z]+(?:-[a-z]+)*=(?:"[^"\\]*"|'[^'\\]*'))+) -->$`);
const ATTRIBUTE = / ([a-z]+(?:-[a-z]+)*)=(?:"([^"\\]*)"|'([^'\\]*)')/g;
/// A `@spec-item`, spec-graph's one directive here, with its one attribute; spec-graph judges the id.
const ITEM = /^<!-- @spec-item id="[^"]+" -->$/;
/// Directive text with an attribute, in an open vocabulary: `@`, written plain or as a character
/// reference, and any name, then space, then a name and `=`, with space before it or none, as
/// spec-guard's attributes allow. Searched for in all the text outside the comments accounted for,
/// so that no way of rendering text, or of hiding it, such as a link reference definition to `#`,
/// lets a directive stand unrun.
const ATTRIBUTED = /(?:@|&#0*64;|&#[xX]0*40;|&commat;)[A-Za-z][\w-]*\s+[A-Za-z][\w-]*\s*=/g;

/// Whether the whole text of a comment spec-guard did not run is one it may be: a `@spec-item` of
/// the one form, or a text of LISTED.
export const isAccounted = (text) => ITEM.test(text) || LISTED.includes(text);

/// The kind and the attributes of the text of a comment written in its kind's one form, or why it
/// is not in that form. A bound is a run of digits, which spec-guard reads as the same count; the
/// spacing or sign it would trim or refuse is refused here.
const BOUNDS = ["min", "max"];
export function readDirective(text) {
  const m = FORM.exec(text);
  if (m === null) return { problem: "is not a directive's one form: the opener, the kind and each attribute as name=\"value\" with no backslash in it, each after one space, then the closer, on one line" };
  const kind = m[1];
  const pairs = [...m[2].matchAll(ATTRIBUTE)].map((a) => [a[1], a[2] ?? a[3]]);
  const allowed = ATTRIBUTES[kind];
  const other = pairs.map(([name]) => name).filter((name) => !allowed.includes(name));
  if (other.length > 0) return { problem: `holds ${other.join(", ")}, outside the attributes of an ${kind} (${allowed.join(", ")})` };
  const attributes = Object.fromEntries(pairs);
  if (Object.keys(attributes).length !== pairs.length) return { problem: "holds an attribute twice" };
  const uncounted = BOUNDS.filter((name) => name in attributes && !/^[0-9]+$/.test(attributes[name]));
  if (uncounted.length > 0) return { problem: `gives ${uncounted.join(" and ")} as other than a run of digits` };
  return { kind, attributes };
}

/// What spec-guard's report gives of a directive of `kind` with `attributes`, as the pinned release
/// derives it: a list split into its runs of characters other than a comma or a space, each path
/// normalised to its POSIX form relative to the root, a target list that names nothing read as the
/// root, a bound the count its digits write, an absence bounded by 0 and a present by its files,
/// and a reason only where the text gives one. A path that escapes the root, or is absolute,
/// spec-guard refuses, so no result of it is compared.
export function reportedFields(kind, attributes) {
  const normal = (p) => posix.relative("/root", posix.resolve("/root", p)) || ".";
  const list = (v) => (v === undefined ? [] : (v.match(/[^,\s]+/g) ?? []).map(normal));
  const reason = attributes.reason === undefined ? {} : { reason: attributes.reason };
  if (kind === "assert-present") {
    const files = list(attributes.file);
    return { ...reason, targets: [], files, bounds: { min: files.length, max: files.length } };
  }
  const targets = list(attributes.target);
  const bounds =
    kind === "assert-absence"
      ? { max: 0 }
      : Object.fromEntries(BOUNDS.filter((name) => name in attributes).map((name) => [name, Number(attributes[name])]));
  return { ...reason, symbol: attributes.symbol, targets: targets.length > 0 ? targets : ["."], files: [], bounds };
}

/// The fields of a result that say what spec-guard ran, each compared with what the text says.
const FIELDS = ["symbol", "reason", "targets", "files", "bounds"];
const canonical = (v) => JSON.stringify(v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);

/// Why the text of the comment at the place of `result` is not the directive spec-guard ran there,
/// or null: not its kind's one form, another kind, or a field the report gives otherwise than the
/// text says, which is where the guard and spec-guard read one text two ways.
function ranProblem(comment, result) {
  const read = readDirective(comment);
  if (read.problem !== undefined) return read.problem;
  if (read.kind !== result.kind) return `says @${read.kind}, where spec-guard ran an ${result.kind}`;
  const want = reportedFields(read.kind, read.attributes);
  const differ = FIELDS.filter((f) => canonical(result[f]) !== canonical(want[f]));
  if (differ.length === 0) return null;
  const shown = (fields) => differ.map((f) => `${f} ${canonical(fields[f]) ?? "absent"}`).join(", ");
  return `spec-guard ran it with ${shown(result)}, where its text reads ${shown(want)}: the guard and spec-guard read the directive differently`;
}

/// Each comment opener of `documents` (`{ path, text }`) that is not accounted for, and each
/// directive text with an attribute outside the comments accounted for, as `file:line:column: why`, one for each. A place is counted as
/// spec-guard counts it: lines from 1, and columns from 1 in UTF-16 units.
export function commentProblems(report, documents) {
  const ran = new Map();
  for (const r of Array.isArray(report?.results) ? report.results : []) {
    if (r?.spec !== null && typeof r?.spec === "object") ran.set(`${r.spec.file}:${r.spec.line}:${r.spec.column}`, r);
  }
  const found = [];
  const seen = new Set();
  for (const { path, text } of documents) {
    const lines = text.split(/\r?\n/);
    // The file's text with each comment blanked out once judged, its length kept, for the search of directive text with an attribute outside them.
    const rest = [...lines];
    lines.forEach((line, i) => {
      let at = -1;
      while ((at = line.indexOf("<!--", at + 1)) >= 0) {
        const place = `${path}:${i + 1}:${at + 1}`;
        seen.add(place);
        const end = line.indexOf("-->", at + 4);
        if (end === -1) {
          found.push(`${place}: a comment that does not close on its line, which no form here allows`);
          continue;
        }
        const comment = line.slice(at, end + 3);
        const result = ran.get(place);
        let why;
        if (result !== undefined) why = ranProblem(comment, result);
        else if (isAccounted(comment)) why = null;
        else why = "a comment spec-guard did not run, and none of the texts allowed (a @spec-item with its id, or a mark of LISTED in .github/scripts/lib/guard-whole.mjs). Write the directive so that spec-guard runs it, or delete the comment: a hint `spec-brief new` writes is deleted before the push";
        // A comment refused here is one problem already, so the search below passes over it too.
        rest[i] = rest[i].slice(0, at) + " ".repeat(comment.length) + rest[i].slice(end + 3);
        if (why !== null) found.push(`${place}: ${why}: ${comment.slice(0, 160)}`);
      }
    });
    const blanked = rest.join("\n");
    for (const m of blanked.matchAll(ATTRIBUTED)) {
      const before = blanked.slice(0, m.index).split("\n");
      found.push(`${path}:${before.length}:${before[before.length - 1].length + 1}: directive text with an attribute outside a comment spec-guard ran, which reads as a rule and runs as none: ${m[0]}`);
    }
  }
  for (const place of ran.keys()) {
    if (!seen.has(place)) found.push(`${place}: spec-guard's report gives a directive here, where the text holds no comment`);
  }
  return found;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isPlace = (v) => isObject(v) && sameKeys(v, ["file", "line", "column"]) && typeof v.file === "string" && Number.isInteger(v.line) && v.line > 0 && Number.isInteger(v.column) && v.column > 0;
const strings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");
const empty = (v) => Array.isArray(v) && v.length === 0;
/// Whether an object holds exactly `keys`, and of `optional` none or only those present.
const sameKeys = (v, keys, optional = []) => {
  const have = Object.keys(v);
  return keys.every((k) => have.includes(k)) && have.every((k) => keys.includes(k) || optional.includes(k));
};

/// The keys of a result, by its kind, each always written; the keys the release writes only
/// sometimes, which must then be empty; and `reason`, which it writes where the text gives one.
const RESULT_KEYS = {
  "assert-count": ["ok", "kind", "spec", "description", "message", "symbol", "targets", "files", "bounds", "actual", "matches", "warnings", "commentMatches", "unclassifiedFiles", "baselinedMatches", "staleBaseline", "fileMatches", "skipped", "engine", "durationMs"],
  "assert-present": ["ok", "kind", "spec", "description", "message", "targets", "files", "bounds", "actual", "matches", "warnings", "commentMatches", "unclassifiedFiles", "baselinedMatches", "staleBaseline", "fileMatches", "skipped", "durationMs"],
  "assert-absence": ["ok", "kind", "spec", "description", "message", "symbol", "targets", "files", "bounds", "actual", "matches", "warnings", "commentMatches", "unclassifiedFiles", "baselinedMatches", "staleBaseline", "fileMatches", "skipped", "engine", "durationMs"],
};
const RESULT_SOMETIMES = ["notUtf8Files", "blindSpots"];
const RESULT_WHERE_GIVEN = ["reason"];
const TOP_KEYS = ["tool", "toolVersion", "command", "schemaVersion", "formatVersion", "ok", "root", "engine", "durationMs", "summary", "specFiles", "results", "errors", "warnings", "specWarnings", "maskedDirectives", "inactiveSpecs", "exclude", "config"];
const TOP_SOMETIMES = ["unmatchedSpecs"];
const SUMMARY_KEYS = ["specs", "total", "passed", "failed", "skipped", "inactive"];
/// The configuration's keys a run may apply: the comments of target files and the status read of
/// no document. `claims` applies to `spec-guard claims` alone.
const APPLIED = ["comments", "ignoreStatus"];

/// Why one result of the report is outside the schema, each as a line.
function resultProblems(r, n) {
  const at = `result ${n}${isObject(r) && isPlace(r.spec) ? ` (${r.spec.file}:${r.spec.line}:${r.spec.column})` : ""}`;
  if (!isObject(r)) return [`${at} is no object`];
  const keys = RESULT_KEYS[r.kind];
  if (keys === undefined) return [`${at} is of the kind ${JSON.stringify(r.kind)}, which has no form here`];
  const found = [];
  if (!sameKeys(r, keys, [...RESULT_SOMETIMES, ...RESULT_WHERE_GIVEN])) found.push(`${at} holds the keys ${Object.keys(r).join(", ")}, not those of an ${r.kind}: ${keys.join(", ")}`);
  for (const k of RESULT_SOMETIMES) if (k in r && !empty(r[k])) found.push(`${at} has ${k} ${JSON.stringify(r[k])}: it read less than its scope`);
  if (r.ok !== true) found.push(`${at} did not pass`);
  if (!isPlace(r.spec)) found.push(`${at} gives no place`);
  for (const k of ["description", "message", ...(keys.includes("symbol") ? ["symbol"] : [])]) if (typeof r[k] !== "string") found.push(`${at} has no ${k} that is text`);
  if ("reason" in r && typeof r.reason !== "string") found.push(`${at} has a reason that is no text`);
  for (const k of ["targets", "files"]) if (!strings(r[k])) found.push(`${at} has ${k} that is no list of paths`);
  for (const k of ["warnings", "skipped", "staleBaseline"]) if (!empty(r[k])) found.push(`${at} has ${k} ${JSON.stringify(r[k])}: it read less than its scope, or warned`);
  for (const k of ["unclassifiedFiles", "baselinedMatches"]) if (r[k] !== 0) found.push(`${at} has ${k} ${JSON.stringify(r[k])}, not 0`);
  if (!isCount(r.commentMatches)) found.push(`${at} has commentMatches that is no count`);
  if (keys.includes("engine") && r.engine !== "javascript") found.push(`${at} ran on the engine ${JSON.stringify(r.engine)}`);
  if (typeof r.durationMs !== "number") found.push(`${at} has no duration`);
  const b = r.bounds;
  const bounded = isObject(b) && Object.keys(b).length > 0 && sameKeys(b, [], ["min", "max"]) && Object.values(b).every(isCount);
  if (!bounded) found.push(`${at} has bounds ${JSON.stringify(b)}, not a min, a max or both`);
  else if (!isCount(r.actual) || ("min" in b && r.actual < b.min) || ("max" in b && r.actual > b.max)) found.push(`${at} counted ${JSON.stringify(r.actual)}, outside its bounds`);
  const match = (m) => isObject(m) && sameKeys(m, ["file", "line", "column", "text", "count"]) && typeof m.file === "string" && typeof m.text === "string" && [m.line, m.column, m.count].every(isCount);
  if (!Array.isArray(r.matches) || !r.matches.every(match)) found.push(`${at} has matches of another shape`);
  const fileMatch = (m) => isObject(m) && sameKeys(m, ["file", "count"]) && typeof m.file === "string" && isCount(m.count);
  if (!Array.isArray(r.fileMatches) || !r.fileMatches.every(fileMatch)) found.push(`${at} has fileMatches of another shape`);
  return found;
}

/// Why spec-guard's report is outside the schema the pinned release `version` writes for a run of
/// `check` that ran every directive it found and passed, each as a line.
export function reportProblems(report, version) {
  if (!isObject(report)) return ["spec-guard's report is no JSON object"];
  const found = [];
  if (!sameKeys(report, TOP_KEYS, TOP_SOMETIMES)) found.push(`the report holds the keys ${Object.keys(report).join(", ")}, not ${TOP_KEYS.join(", ")} (and ${TOP_SOMETIMES.join(", ")} when empty)`);
  const expect = { tool: "spec-guard", toolVersion: version, command: "check", schemaVersion: 1, formatVersion: 1, ok: true, engine: "javascript" };
  for (const [k, v] of Object.entries(expect)) if (report[k] !== v) found.push(`the report's ${k} is ${JSON.stringify(report[k])}, not ${JSON.stringify(v)}`);
  if (typeof report.root !== "string") found.push("the report names no root");
  if (typeof report.durationMs !== "number") found.push("the report has no duration");
  if (!strings(report.specFiles) || report.specFiles.length === 0) found.push("the report names no documents it read");
  for (const k of ["errors", "warnings", "specWarnings", "inactiveSpecs", "exclude"]) if (!empty(report[k])) found.push(`the report's ${k} is ${JSON.stringify(report[k])}, not empty`);
  if ("unmatchedSpecs" in report && !empty(report.unmatchedSpecs)) found.push(`the report's unmatchedSpecs is ${JSON.stringify(report.unmatchedSpecs)}, not empty`);
  const masked = (m) => isObject(m) && sameKeys(m, ["spec", "inside"]) && isPlace(m.spec) && typeof m.inside === "string";
  if (!Array.isArray(report.maskedDirectives) || !report.maskedDirectives.every(masked)) found.push("the report's maskedDirectives are of another shape");
  const c = report.config;
  const applied = isObject(c) && strings(c.applied) && c.applied.length === APPLIED.length && APPLIED.every((k) => c.applied.includes(k));
  if (!isObject(c) || !sameKeys(c, ["file", "applied", "overridden"]) || c.file !== ".spec-guard.json" || !applied || !empty(c.overridden)) {
    found.push(`the report's config is ${JSON.stringify(c)}, not .spec-guard.json applying exactly ${APPLIED.join(" and ")}, with nothing overridden on the command line`);
  }
  const s = report.summary;
  const results = report.results;
  if (!Array.isArray(results)) found.push("the report's results are no list");
  if (!isObject(s) || !sameKeys(s, SUMMARY_KEYS) || !SUMMARY_KEYS.every((k) => isCount(s[k]))) found.push(`the report's summary is ${JSON.stringify(s)}, not the counts ${SUMMARY_KEYS.join(", ")}`);
  else {
    // Results that are no list are a problem already, above.
    const n = Array.isArray(results) ? results.length : undefined;
    if (n !== undefined && (s.total !== n || s.passed !== n)) found.push(`the summary counts ${s.total} directives, ${s.passed} passed, where the report gives ${n} results`);
    for (const k of ["failed", "skipped", "inactive"]) if (s[k] !== 0) found.push(`the summary counts ${s[k]} ${k}, not 0`);
    if (strings(report.specFiles) && s.specs !== report.specFiles.length) found.push(`the summary counts ${s.specs} documents, where the report names ${report.specFiles.length}`);
  }
  if (Array.isArray(results)) results.forEach((r, n) => found.push(...resultProblems(r, n)));
  return found;
}

/// Every problem of a run: the report's against the schema of release `version`, then the
/// documents' comments against the report.
export function problems(report, documents, version) {
  return [...reportProblems(report, version), ...commentProblems(report, documents)];
}

/// Every problem of a run of spec-guard over `files`, each `{ path, bytes }`: each file whose bytes
/// are not text every reader decodes one way, and the problems of the report against the rest, read
/// as UTF-8. The command reads the bytes and runs this, so that no file reaches the checks decoded
/// otherwise.
export function guard(report, files, version) {
  const found = [];
  const documents = [];
  for (const { path, bytes } of files) {
    const why = bytesProblem(bytes);
    if (why === null) documents.push({ path, text: bytes.toString("utf8") });
    else found.push(`${path}: a Markdown file that ${why}, which spec-guard may decode otherwise than the guard does: save it as UTF-8 with no byte order mark`);
  }
  return [...found, ...problems(report, documents, version)];
}
