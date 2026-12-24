// The summary of generated.yml: of each output it is given, the lines that count what the comparison
// did. A file that is not there is passed over: its test did not run, and its step says so.
//
//   node .github/scripts/generated-summary.mjs <output>... >> "$GITHUB_STEP_SUMMARY"
import fs from "node:fs";
import path from "node:path";

const COUNTS = /^(seeds|[0-9]+ programs|discarded|[0-9]+ calls|[0-9]+ obligations|unfinished|in [0-9])/;
const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: generated-summary.mjs <output>...");
  process.exit(2);
}
for (const file of files) {
  if (!fs.existsSync(file)) continue;
  const counts = fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => COUNTS.test(l));
  console.log([`## ${path.basename(file, ".txt")}`, "```text", ...counts, "```"].join("\n"));
}
