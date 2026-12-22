// The first run step of a job under GATE_SHELL (.github/scripts/policy/gate-shell.mjs). It fails the
// job unless the step's environment, as gate-shell.sh built it, is exactly the job's pinned file
// (each name with its value), the names gate-shell.sh sets with their values (SHELL_SETS), the
// passed families and the three names bash itself exports (PWD, SHLVL, _); unless no directory of
// PATH is one the job's user may write, where a program written would run as one the step names;
// and unless the shell that started it is the process the runner started, reached by an exec at
// every hop (the gate-classes design, C-3 and D4-2): a fork anywhere in gate-shell.sh would leave a
// shell between the runner and the step, and a root half's watcher, the `--caller` the harness
// hands, and the runner's signals follow that pid.
import fs from "node:fs";
import { PASSED_FAMILIES, SHELL_SETS, envFile, parseEnvFile } from "./lib/tool-env.mjs";

if (process.argv.slice(2).length > 0) {
  console.error("usage: node .github/scripts/gate-env.mjs, which takes no arguments");
  process.exit(2);
}
const BASH_OWN = new Set(["PWD", "SHLVL", "_"]);
const problems = [];
const env = { ...process.env };
const workflow = (env.GITHUB_WORKFLOW_REF ?? "").split("@")[0].split("/").pop().replace(/\.yml$/, "");
const file = envFile(`${workflow}.yml#${env.GITHUB_JOB}`, env.RUNNER_OS, env.RUNNER_ARCH);
const pinned = new Map([...parseEnvFile(fs.readFileSync(file, "utf8")), ...SHELL_SETS]);
for (const [name, value] of pinned) {
  if (env[name] !== value) problems.push(`${name} is not the value ${file} or gate-shell.sh gives it`);
}
for (const name of Object.keys(env)) {
  if (pinned.has(name) || BASH_OWN.has(name) || [...PASSED_FAMILIES.keys()].some((f) => name.startsWith(f))) continue;
  problems.push(`${name} reached the step, which neither ${file} pins nor a passed family holds`);
}
for (const dir of (env.PATH ?? "").split(":")) {
  let writable = true;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    writable = false;
  }
  if (writable) problems.push(`${dir}, a directory of PATH, is one the job's user may write`);
}
// The chain: this process's parent is the inner bash, which runs the step's script, and that bash's
// parent is the runner's worker; a fork would put gate-shell.sh's bash or env between them.
const stat = (pid) => {
  const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = text.lastIndexOf(")");
  return { comm: text.slice(text.indexOf("(") + 1, close), ppid: Number(text.slice(close + 2).split(" ")[1]) };
};
const parent = stat("self").ppid;
const cmdline = fs.readFileSync(`/proc/${parent}/cmdline`, "utf8").split("\0").filter((w) => w !== "");
if (JSON.stringify(cmdline.slice(0, 5)) !== JSON.stringify(["/usr/bin/bash", "--noprofile", "--norc", "-euo", "pipefail"])) {
  problems.push(`the shell that started the step is ${JSON.stringify(cmdline)}, not the inner bash`);
}
const worker = stat(stat(parent).ppid).comm;
if (worker !== "Runner.Worker") problems.push(`the step's shell is a child of ${worker}, not of the runner's worker: a hop of gate-shell.sh forked`);
if (problems.length > 0) {
  for (const p of problems) console.log(`::error::${p}`);
  process.exit(1);
}
console.log(`The step's environment is ${file}, the passed families and bash's own, and its shell is the runner's child.`);
