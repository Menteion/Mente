// The guard of spec-guard-status-cannot-disable (docs/design-review.md), run by verify:docs:
//
//   npm run -s spec-guard -- --json | node .github/scripts/guard-whole.mjs
//
// It reads spec-guard's report on standard input and every Markdown file git lists, and fails on a
// report it cannot read, so that no change of the report's shape leaves it passing on nothing. A
// Markdown file git lists that it cannot read fails it too, unless git lists it as deleted from the
// working tree. The checks are in lib/guard-whole.mjs; this file only runs them, unconditionally,
// however it is started.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { guard, listed } from "./lib/guard-whole.mjs";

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
const git = (...args) => execFileSync("git", args, { maxBuffer: 1 << 28 });
// The paths, and the names it cannot open or does not read, from one reading; the deleted list's names are in the
// first list too, so its problems are those already found.
const { paths, problems: found } = listed(git("ls-files", "-z", "--cached", "--others", "--exclude-standard"));
const deleted = new Set(listed(git("ls-files", "-z", "--deleted")).paths);
// Each file's bytes, which the checks decode, never this command.
const files = [];
for (const path of paths) {
  try {
    files.push({ path, bytes: fs.readFileSync(path) });
  } catch (error) {
    // A file deleted from the working tree, which git still holds in its index, is no document of
    // the tree; any other file the guard cannot read fails it, never passed over.
    if (error.code === "ENOENT" && deleted.has(path)) continue;
    found.push(`${path}: a Markdown file git lists that the guard cannot read: ${error.message}`);
  }
}
found.push(...guard(report, files, version));
if (found.length > 0) {
  fail([`spec-guard left ${found.length} thing(s) unrun or unread that a document holds as a rule:`, ...found.map((l) => `  ${l}`)]);
}
console.log(`every comment of ${files.length} Markdown files is a directive spec-guard ran or a text allowed, and spec-guard's report is whole`);
