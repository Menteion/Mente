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
//   ran, at the place its report gives, whose whole text is its kind's one form; a `@spec-item` of
//   the one form; or one of the exact texts LISTED holds. Directive text with an attribute anywhere
//   else is refused, whatever wraps it.
// - spec-guard's report is a closed schema: every key at every level and its allowed value, so a
//   release that adds an outcome is read again before it is trusted.
//
//   npm run -s spec-guard -- --json | node .github/scripts/guard-whole.mjs
//
// It reads the report on standard input and the files git lists, and fails on a report it cannot
// read, so that no change of the report's shape leaves it passing on nothing.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

/// Whether `file`, a path git lists, is a Markdown file: `.md` or `.markdown`, in any case.
export const inUniverse = (file) => /\.(md|markdown)$/i.test(file);

/// The Markdown files of git's list, written `-z`: each path whole, whatever its characters.
export const listedPaths = (buffer) => buffer.toString("utf8").split("\0").filter((f) => f !== "" && inUniverse(f));

/// The exact texts of a comment no tool runs that a document may hold: the markers spec-brief writes
/// around an archived brief's banner. A list of texts, not of shapes, so that no one-word pragma of
/// a tool, `<!-- @spec-ignore -->` say, passes for one.
export const LISTED = ["<!-- spec-brief:banner -->", "<!-- /spec-brief:banner -->"];

/// Each kind of directive spec-guard runs, with the attributes its one form may hold.
export const ATTRIBUTES = {
  "assert-count": ["target", "symbol", "min", "max", "reason"],
  "assert-present": ["file", "reason"],
  "assert-absence": ["target", "symbol", "glob", "reason"],
};

/// A directive's one form, matched against its whole text: the opener, one space, the kind, then
/// each attribute after one space as `name="value"` or `name='value'`, and one space before the
/// closer. No bare flag, unquoted value, escape or anything between attributes is read.
const FORM = /^<!-- @(assert-[a-z]+)((?: [a-z]+(?:-[a-z]+)*=(?:"[^"]*"|'[^']*'))+) -->$/;
const ATTRIBUTE = / ([a-z]+(?:-[a-z]+)*)=(?:"[^"]*"|'[^']*')/g;
/// A `@spec-item`, spec-graph's one directive here, with its one attribute; spec-graph judges the id.
const ITEM = /^<!-- @spec-item id="[^"]+" -->$/;
/// Directive text with an attribute, in an open vocabulary: `@` and any name, then space, then a
/// name and `=`. Searched for outside the comments accounted for.
const ATTRIBUTED = /@[A-Za-z][\w-]*\s+[A-Za-z][\w-]*=/g;

/// Why the text of a comment at a place where spec-guard ran a directive of `kind` is not that
/// kind's one form, or null.
function formProblem(text, kind) {
  const m = FORM.exec(text);
  if (m === null) return "is not a directive's one form: the opener, the kind and each attribute as name=\"value\", each after one space, then the closer, on one line";
  if (m[1] !== kind) return `says @${m[1]}, where spec-guard ran an ${kind}`;
  const allowed = ATTRIBUTES[kind];
  if (allowed === undefined) return `is an ${kind}, a kind with no form here`;
  const names = [...m[2].matchAll(ATTRIBUTE)].map((a) => a[1]);
  const other = names.filter((n) => !allowed.includes(n));
  if (other.length > 0) return `holds ${other.join(", ")}, outside the attributes of an ${kind} (${allowed.join(", ")})`;
  if (new Set(names).size !== names.length) return "holds an attribute twice";
  return null;
}

/// Each comment opener of `documents` (`{ path, text }`) that is not accounted for, and each
/// directive text with an attribute outside the comments that are, as `file:line:column: why`. A
/// place is counted as spec-guard counts it: lines from 1, and columns from 1 in UTF-16 units.
export function commentProblems(report, documents) {
  const ran = new Map();
  for (const r of Array.isArray(report?.results) ? report.results : []) {
    if (r?.spec !== null && typeof r?.spec === "object") ran.set(`${r.spec.file}:${r.spec.line}:${r.spec.column}`, r.kind);
  }
  const found = [];
  const seen = new Set();
  for (const { path, text } of documents) {
    const lines = text.split("\n");
    // The file's text with each comment accounted for blanked out, its length kept, for the search
    // of directive text with an attribute outside them.
    const rest = lines.map((l) => l.replace(/\r$/, ""));
    lines.forEach((raw, i) => {
      const line = raw.replace(/\r$/, "");
      let at = -1;
      while ((at = line.indexOf("<!--", at + 1)) >= 0) {
        const place = `${path}:${i + 1}:${at + 1}`;
        seen.add(place);
        const end = line.indexOf("-->", at + 4);
        if (end < 0) {
          found.push(`${place}: a comment that does not close on its line, which no form here allows`);
          continue;
        }
        const comment = line.slice(at, end + 3);
        const kind = ran.get(place);
        let why;
        if (kind !== undefined) why = formProblem(comment, kind);
        else if (ITEM.test(comment) || LISTED.includes(comment)) why = null;
        else why = "a comment spec-guard did not run, and none of the texts allowed (a @spec-item with its id, or spec-brief's banner markers). Write the directive so that spec-guard runs it, or delete the comment: a hint `spec-brief new` writes is deleted before the push";
        // A comment refused here is one problem already, so the search below passes over it too.
        rest[i] = rest[i].slice(0, at) + " ".repeat(comment.length) + rest[i].slice(end + 3);
        if (why !== null) found.push(`${place}: ${why}: ${comment.slice(0, 120)}`);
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
/// sometimes, which must then be empty.
const RESULT_KEYS = {
  "assert-count": ["ok", "kind", "spec", "description", "message", "reason", "symbol", "targets", "files", "bounds", "actual", "matches", "warnings", "commentMatches", "unclassifiedFiles", "baselinedMatches", "staleBaseline", "fileMatches", "skipped", "engine", "durationMs"],
  "assert-present": ["ok", "kind", "spec", "description", "message", "reason", "targets", "files", "bounds", "actual", "matches", "warnings", "commentMatches", "unclassifiedFiles", "baselinedMatches", "staleBaseline", "fileMatches", "skipped", "durationMs"],
  "assert-absence": ["ok", "kind", "spec", "description", "message", "reason", "symbol", "targets", "files", "bounds", "actual", "matches", "warnings", "commentMatches", "unclassifiedFiles", "baselinedMatches", "staleBaseline", "fileMatches", "skipped", "engine", "durationMs"],
};
const RESULT_SOMETIMES = ["notUtf8Files", "blindSpots"];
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
  if (!sameKeys(r, keys, RESULT_SOMETIMES)) found.push(`${at} holds the keys ${Object.keys(r).join(", ")}, not those of an ${r.kind}: ${keys.join(", ")}`);
  for (const k of RESULT_SOMETIMES) if (k in r && !empty(r[k])) found.push(`${at} has ${k} ${JSON.stringify(r[k])}: it read less than its scope`);
  if (r.ok !== true) found.push(`${at} did not pass`);
  if (!isPlace(r.spec)) found.push(`${at} gives no place`);
  for (const k of ["description", "message", "reason", ...(keys.includes("symbol") ? ["symbol"] : [])]) if (typeof r[k] !== "string") found.push(`${at} has no ${k} that is text`);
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
    const n = Array.isArray(results) ? results.length : -1;
    if (s.total !== n || s.passed !== n) found.push(`the summary counts ${s.total} directives, ${s.passed} passed, where the report gives ${n} results`);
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

function main() {
  const fail = (lines) => {
    for (const line of lines) console.error(line);
    process.exit(1);
  };
  let report;
  try {
    report = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch (error) {
    fail([`spec-guard's report on standard input is not JSON: ${error.message}`]);
  }
  const version = JSON.parse(fs.readFileSync("package.json", "utf8")).devDependencies?.["@spec-family/spec-guard"];
  const list = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: 1 << 28 });
  const documents = [];
  for (const path of listedPaths(list)) {
    try {
      documents.push({ path, text: fs.readFileSync(path, "utf8") });
    } catch (error) {
      // A file git still lists but the working tree no longer holds is no document of the tree.
      if (error.code !== "ENOENT") fail([`${path}: ${error.message}`]);
    }
  }
  const found = problems(report, documents, version);
  if (found.length > 0) {
    fail([`spec-guard left ${found.length} thing(s) unrun or unread that a document holds as a rule:`, ...found.map((l) => `  ${l}`)]);
  }
  console.log(`every comment of ${documents.length} Markdown files is a directive spec-guard ran or a text allowed, and spec-guard's report is whole`);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main();
