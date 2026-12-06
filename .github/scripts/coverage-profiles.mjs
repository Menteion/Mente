// The CLI of lib/coverage-profiles.mjs: the Coverage job (ci.yml) runs it between its tests and its
// report, as
//
//   node .github/scripts/coverage-profiles.mjs <profile directory> <llvm-profdata> <directory for the dropped>
//
// It asks llvm-profdata to read each profile, moves each it cannot read to the last directory, and
// names each in a warning.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { report, sortProfiles } from "./lib/coverage-profiles.mjs";

const [dir, profdata, droppedDir, ...rest] = process.argv.slice(2);
if (droppedDir === undefined || rest.length > 0) {
  console.error("usage: coverage-profiles.mjs <profile directory> <llvm-profdata> <directory for the dropped>");
  process.exit(2);
}
const check = (name) => {
  const r = spawnSync(profdata, ["show", path.join(dir, name)], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.error) throw new Error(`cannot run ${profdata}: ${r.error.message}`);
  return r.status === 0 ? null : `${r.stderr}`.trim() || `status ${r.status}`;
};
const sorted = sortProfiles(fs.readdirSync(dir), check);
fs.mkdirSync(droppedDir, { recursive: true });
for (const [name] of sorted.dropped) fs.renameSync(path.join(dir, name), path.join(droppedDir, name));
const { lines, status } = report(sorted);
for (const line of lines) console.log(line);
process.exitCode = status;
