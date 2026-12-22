// Throwaway, never for main: gate-env.mjs's judgment, over the trial's files.
import fs from "node:fs";
import { chainProblems, readStat } from "../../../.github/scripts/lib/gate-env.mjs";
const e = { ...process.env };
const want = new Map(fs.readFileSync(`spikes/tier1-latency/b1a/spike-tier1.${e.GITHUB_JOB}.Linux-X64.env`, "utf8").split("\n").filter((l) => l !== "").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
want.set("NODE_OPTIONS", "--disallow-code-generation-from-strings");
const problems = [];
for (const [n, v] of want) if (e[n] !== v) problems.push(`${n} is ${JSON.stringify(e[n])}`);
for (const n of Object.keys(e)) if (!want.has(n) && !/^(GITHUB_|RUNNER_|GATE_IN_)/.test(n) && !["PWD", "SHLVL", "_"].includes(n)) problems.push(`${n} is no name of the file`);
const stat = (pid) => readStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
const parent = stat("self").ppid;
problems.push(...chainProblems(fs.readFileSync(`/proc/${parent}/cmdline`, "utf8").split("\0").filter((x) => x !== ""), stat(stat(parent).ppid).comm));
console.log(process.execPath, process.version, Object.keys(e).filter((n) => !/^(GITHUB_|RUNNER_)/.test(n)).join(" "));
for (const p of problems) console.log(`::error::${p}`);
process.exit(problems.length > 0 ? 1 : 0);
