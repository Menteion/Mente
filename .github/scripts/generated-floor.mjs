// The floor of work done by the generated programs of generated.yml: three in four of the programs
// asked for pass every check, Tier 1 included, and so run on the three paths. About 88% did on
// 2026-11-12 (354 of 400 on Linux, 133 of 150 on Windows); fewer means the generator, the checker or
// the count went wrong, and the run compared too little to mean anything. GATE_IN_PROGRAMS holds how
// many the step before it asked for. The seeds and the counts go to the log and to the run's summary.
//
//   node .github/scripts/generated-floor.mjs <the output of generated_programs_run_alike_on_the_three_paths>
import fs from "node:fs";

const [file, ...more] = process.argv.slice(2);
if (file === undefined || more.length > 0) {
  console.error("usage: generated-floor.mjs <the comparison's output>");
  process.exit(2);
}
const asked = process.env.GATE_IN_PROGRAMS ?? "";
if (!/^[1-9][0-9]{0,8}$/.test(asked)) {
  console.log(`::error::GATE_IN_PROGRAMS is ${JSON.stringify(asked)}, not how many programs were asked for`);
  process.exit(1);
}
const programs = Number(asked);
const text = fs.readFileSync(file, "utf8");
/// The count `pattern` reads, or undefined unless exactly one line gives it.
const count = (pattern) => {
  const all = [...text.matchAll(pattern)];
  return all.length === 1 ? all[0][1] : undefined;
};
const accepted = count(/^[0-9]+ programs, ([0-9]+) pass every check/gm);
const calls = count(/^([0-9]+) calls compared /gm);
const floor = Math.floor((programs * 3) / 4);
const lines = [`Seeds 0 ..= ${programs - 1}`, `Programs that pass every check: ${accepted ?? "none"}, floor ${floor}; calls compared: ${calls ?? "none"}`];
for (const l of lines) console.log(l);
fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.map((l) => `${l}\n`).join(""));
if (accepted === undefined || calls === undefined || Number(accepted) < floor || Number(calls) === 0) {
  console.log(`::error::${accepted ?? "no"} programs passed every check and ${calls ?? "no"} calls were compared, below the floor of ${floor} programs`);
  process.exit(1);
}
