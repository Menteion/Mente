// The summary of mir-mutants.yml: the gate's own report, without the survivors of the agent programs,
// which are counted here and named in the uploaded log.
//
//   node .github/scripts/mir-mutants-summary.mjs <the gate's output> >> "$GITHUB_STEP_SUMMARY"
import fs from "node:fs";

const [file, ...more] = process.argv.slice(2);
if (file === undefined || more.length > 0) {
  console.error("usage: mir-mutants-summary.mjs <the gate's output>");
  process.exit(2);
}
console.log("## MIR mutation gate on lowered code\n");
const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
if (text === "") {
  console.log("The gate printed nothing.");
} else {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith("MIR mutation gate"));
  const survives = (l) => l.startsWith("  survives: ");
  const report = start < 0 ? [] : lines.slice(start).filter((l) => !survives(l));
  console.log(["```text", ...report, "```", "", `Survivors of the agent programs, reported: ${lines.filter(survives).length} (in the uploaded log)`].join("\n"));
}
