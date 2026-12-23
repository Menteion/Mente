// What .github/scripts/gate-env.mjs, the first run step of a job under GATE_SHELL, judges, as
// functions of what it read, so that a test holds each refusal (.github/scripts/policy-run.test.mjs).
// This module starts no process and reads no file.
import { HOP_SETS, MSYS_GIVES, PASSED_FAMILIES, SHELL_SETS, envFile, nodeForms, parseEnvFile } from "./tool-env.mjs";

/// The names bash itself exports to what it starts.
const BASH_OWN = new Set(["PWD", "SHLVL", "_"]);
/// The inner bash's command line, as gate-shell.sh starts it, before the step's script.
const INNER_BASH = ["/usr/bin/bash", "--noprofile", "--norc", "-euo", "pipefail"];

/// The platform the runner's names in `env` stand for, as the table of values writes it.
export const gatePlatform = (env) => `${env.RUNNER_OS}-${env.RUNNER_ARCH}`;
/// The pinned file of the job the runner's names in `env` stand for.
export function gateEnvFile(env) {
  const workflow = (env.GITHUB_WORKFLOW_REF ?? "").split("@")[0].split("/").pop().replace(/\.yml$/, "");
  return envFile(`${workflow}.yml#${env.GITHUB_JOB}`, env.RUNNER_OS, env.RUNNER_ARCH);
}
/// A process's name and its parent's pid, from the text of its /proc/<pid>/stat: the name stands in
/// parentheses and may hold any character, a `)` or a space too.
export function readStat(text) {
  const close = text.lastIndexOf(")");
  return { comm: text.slice(text.indexOf("(") + 1, close), ppid: Number(text.slice(close + 2).split(" ")[1]) };
}
/// Why `env` is not the environment gate-shell.sh builds from the pinned file `file` of the text
/// `text`, each value one that the table `allowed` lists for the runner: a name it pins or gate-shell.sh
/// sets (SHELL_SETS and, on Windows, HOP_SETS) at another value or missing, or a name neither gives, no
/// passed family holds and bash does not export. A value of the file is compared in the form node
/// reads it in, where the table gives one, and on Windows what msys adds is held at its values too.
/// No message holds a value.
export function environmentProblems(env, file, text, allowed) {
  const platform = gatePlatform(env);
  const forms = nodeForms(allowed);
  const pinned = parseEnvFile(text, { platform, allowed }).map(([name, value]) => [name, forms.get(`${platform} ${name}=${value}`) ?? value]);
  const windows = env.RUNNER_OS === "Windows" ? [...HOP_SETS, ...MSYS_GIVES] : [];
  const given = new Map([...pinned, ...(SHELL_SETS.get(env.RUNNER_OS) ?? []), ...windows]);
  const found = [];
  for (const [name, value] of given) {
    if (env[name] !== value) found.push(`${name} is not the value ${file} or gate-shell.sh gives it`);
  }
  for (const name of Object.keys(env)) {
    if (given.has(name) || BASH_OWN.has(name) || [...PASSED_FAMILIES.keys()].some((f) => name.startsWith(f))) continue;
    found.push(`${name} reached the step, which neither ${file} pins nor a passed family holds`);
  }
  return found;
}
/// Why the step's shell is not the process the runner started, from the words of the command line of
/// this process's parent and the name of that one's parent: the parent is the inner bash, which runs
/// the step's script, and its parent is the runner's worker; a fork in gate-shell.sh or
/// gate-stage.sh would put its bash between them.
export function chainProblems(cmdline, worker) {
  const found = [];
  if (JSON.stringify(cmdline.slice(0, INNER_BASH.length)) !== JSON.stringify(INNER_BASH)) found.push(`the shell that started the step is ${JSON.stringify(cmdline)}, not the inner bash`);
  if (worker !== "Runner.Worker") found.push(`the step's shell is a child of ${worker}, not of the runner's worker: a hop of gate-shell.sh or gate-stage.sh forked`);
  return found;
}
