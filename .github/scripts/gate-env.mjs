// The first run step of a job under GATE_SHELL (.github/scripts/policy/gate-shell.mjs). It fails the
// job unless the step's environment, as gate-shell.sh built it, is exactly the job's pinned file
// (each name with its value), the names gate-shell.sh sets with their values (SHELL_SETS), the
// passed families and the three names bash itself exports (PWD, SHLVL, _); and, on Linux, unless the
// shell that started it is the process the runner started, reached by an exec at every hop (the
// gate-classes design, C-3 and D4-2): a fork anywhere in gate-shell.sh or gate-stage.sh would leave a shell
// between the runner and the step, and a root half's watcher, the `--caller` the harness hands, and
// the runner's signals follow that pid. Windows has no /proc for node, so there the chain is held by
// the shell's text and review only. lib/gate-env.mjs judges what this script reads.
import fs from "node:fs";
import { chainProblems, environmentProblems, gateEnvFile, readStat } from "./lib/gate-env.mjs";
import { ALLOWED_FILE } from "./lib/tool-env.mjs";

if (process.argv.slice(2).length > 0) {
  console.error("usage: node .github/scripts/gate-env.mjs, which takes no arguments");
  process.exit(2);
}
const env = { ...process.env };
const file = gateEnvFile(env);
const windows = process.platform === "win32";
const problems = environmentProblems(env, file, fs.readFileSync(file, "utf8"), fs.readFileSync(ALLOWED_FILE, "utf8"));
if (!windows) {
  const stat = (pid) => readStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  const parent = stat("self").ppid;
  const cmdline = fs.readFileSync(`/proc/${parent}/cmdline`, "utf8").split("\0").filter((w) => w !== "");
  problems.push(...chainProblems(cmdline, stat(stat(parent).ppid).comm));
}
if (problems.length > 0) {
  for (const p of problems) console.log(`::error::${p}`);
  process.exit(1);
}
const chain = windows ? "whether its shell is the runner's child is not read on Windows" : "its shell is the runner's child";
console.log(`The step's environment is ${file}, what gate-shell.sh sets, the passed families and bash's own; ${chain}.`);
