// The guard of spec-guard-status-cannot-disable (docs/design-review.md), run by verify:docs:
//
//   npm run -s spec-guard -- --json | node .github/scripts/guard-whole.mjs
//
// It reads spec-guard's report on standard input and every Markdown file git lists, and fails on a
// report it cannot read, so that no change of the report's shape leaves it passing on nothing. The
// checks are in lib/guard-whole.mjs; this file only runs them, unconditionally, however it is
// started.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { listedPaths, problems } from "./lib/guard-whole.mjs";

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
