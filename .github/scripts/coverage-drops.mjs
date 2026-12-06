// The CLI of lib/coverage-drops.mjs: the Coverage job (ci.yml) runs it twice, as
//
//   node .github/scripts/coverage-drops.mjs plant <first merge's standard error> <profile directory>
//   node .github/scripts/coverage-drops.mjs judge <first merge's standard error> <second merge's standard error> <profile directory> <source> <lcov>
//
// `plant` cuts a profile the first merge kept (plantSource) at half its size into the plant, and
// prints that profile's path. `judge` writes the dropped and the empty profiles to the step summary
// (GITHUB_STEP_SUMMARY, or the standard output where none is set), and fails with an error line for
// each problem. The file system is read here alone; what is read from it is judged by the lib.
import fs from "node:fs";
import path from "node:path";
import { PLANT, dropProblems, dropSummary, droppedProfiles, emptyProfiles, plantSource } from "./lib/coverage-drops.mjs";

const usage = () => {
  console.error("usage: coverage-drops.mjs plant <first merge's standard error> <profile directory>\n       coverage-drops.mjs judge <first merge's standard error> <second merge's standard error> <profile directory> <source> <lcov>");
  process.exit(2);
};
/// The profile directory's files, as pairs of a path and a size in bytes.
const entries = (dir) => fs.readdirSync(dir).map((n) => path.join(dir, n)).map((p) => [p, fs.statSync(p).size]);
const dropped = (file) => droppedProfiles(fs.readFileSync(file, "utf8"));

const [command, ...args] = process.argv.slice(2);
if (command === "plant" && args.length === 2) {
  const [errFile, dir] = args;
  const source = plantSource(entries(dir), dropped(errFile));
  if (source === null) {
    console.error("error: no profile the first merge kept is left to cut the plant from");
    process.exit(1);
  }
  const bytes = fs.readFileSync(source);
  fs.writeFileSync(path.join(dir, PLANT), bytes.subarray(0, Math.floor(bytes.length / 2)));
  process.stdout.write(`${source}\n`);
} else if (command === "judge" && args.length === 5) {
  const [errFile, plantErrFile, dir, source, lcov] = args;
  const facts = { dropped: dropped(errFile), empty: emptyProfiles(entries(dir)), planted: dropped(plantErrFile), source, lcovBytes: fs.statSync(lcov).size };
  const text = `${dropSummary(facts).join("\n")}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  else process.stdout.write(text);
  const problems = dropProblems(facts);
  for (const p of problems) console.log(`::error title=Coverage::${p.replace(/%/g, "%25")}`);
  process.exitCode = problems.length > 0 ? 1 : 0;
} else {
  usage();
}
