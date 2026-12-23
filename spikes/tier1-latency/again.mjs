// Throwaway, never for main: the two mended tests of benchmark/harness/harness.test.ts, run again and
// again, first alone and then beside two busy loops for each CPU.
//
//   node again.mjs <runs alone> <runs beside the loops>
import { spawn, spawnSync } from "node:child_process";
import { cpus } from "node:os";

const NAMES = "^(a root half's wait ends though|sandbox-root\\.sh gives the working directory back though)";
const runs = (what, n) => {
  let failed = 0;
  let passed = 0;
  let spent = 0;
  for (let i = 0; i < n; i++) {
    const at = Date.now();
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=${NAMES}`, "benchmark/harness/harness.test.ts"], { encoding: "utf8" });
    spent += Date.now() - at;
    const ok = r.stdout.split("\n").filter((l) => /^ok \d+ - (a root half's wait ends though|sandbox-root\.sh gives the working directory back though)/.test(l)).length;
    if (r.status === 0 && ok === 2) passed++;
    else if (failed++ < 3) console.log(r.stdout.slice(0, 6000), r.stderr.slice(0, 1000));
  }
  console.log(`== ${what}: ${passed} of ${n} runs passed both tests, ${failed} did not (${Math.round(spent / n)} ms a run)`);
  return failed;
};
console.log(spawnSync("/usr/bin/bash", ["--version"], { encoding: "utf8" }).stdout.split("\n")[0], process.arch, `${cpus().length} CPUs`);
let bad = runs("alone", Number(process.argv[2]));
const hogs = cpus().flatMap(() => [0, 1].map(() => spawn("/usr/bin/perl", ["-e", "alarm 1800; 1 while 1"], { stdio: "ignore" })));
bad += runs("beside the busy loops", Number(process.argv[3]));
for (const h of hogs) h.kill("SIGKILL");
process.exitCode = bad === 0 ? 0 : 1;
