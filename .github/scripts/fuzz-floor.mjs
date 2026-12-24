// The floor of work done by a campaign of mn fuzz (fuzz.yml): one that ran no case found nothing
// because it looked at nothing.
//
//   node .github/scripts/fuzz-floor.mjs <the campaign's summary.txt>
import fs from "node:fs";

const [file, ...more] = process.argv.slice(2);
if (file === undefined || more.length > 0) {
  console.error("usage: fuzz-floor.mjs <the campaign's summary.txt>");
  process.exit(2);
}
const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const counts = [...text.matchAll(/^runs: ([0-9]+)$/gm)];
const runs = counts.length === 1 ? counts[0][1] : undefined;
if (runs === undefined || Number(runs) === 0) {
  console.log(`::error::mn fuzz ran ${runs ?? "no"} cases`);
  process.exit(1);
}
console.log(`mn fuzz ran ${runs} cases`);
