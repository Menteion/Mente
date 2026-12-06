// The CLI of lib/coverage-drops.mjs: the Coverage job (ci.yml) runs it after its report, as
//
//   node .github/scripts/coverage-drops.mjs <merge's standard error> <profile directory> <plant> <source> <lcov>
//
// It writes the dropped and the empty profiles to the step summary (GITHUB_STEP_SUMMARY, or the
// standard output where none is set), and fails with an error line for each problem.
import fs from "node:fs";
import path from "node:path";
import { dropProblems, dropSummary, droppedProfiles } from "./lib/coverage-drops.mjs";

const [errFile, dir, plant, source, lcov, ...rest] = process.argv.slice(2);
if (lcov === undefined || rest.length > 0) {
  console.error("usage: coverage-drops.mjs <merge's standard error> <profile directory> <plant> <source> <lcov>");
  process.exit(2);
}
const dropped = droppedProfiles(fs.readFileSync(errFile, "utf8"));
const empty = fs
  .readdirSync(dir)
  .filter((n) => n.endsWith(".profraw"))
  .sort()
  .map((n) => path.join(dir, n))
  .filter((p) => fs.statSync(p).size === 0);
const text = `${dropSummary({ dropped, empty, plant }).join("\n")}\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else process.stdout.write(text);
const problems = dropProblems({ dropped, empty, plant, source, lcovBytes: fs.statSync(lcov).size });
for (const p of problems) console.log(`::error title=Coverage::${p.replace(/%/g, "%25")}`);
process.exitCode = problems.length > 0 ? 1 : 0;
