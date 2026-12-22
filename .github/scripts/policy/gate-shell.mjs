// Page B of the gate classes' design: every run step of a gate job is its declared line, run by
// GATE_SHELL in an environment built from a list. The jobs come under it one set at a time, as
// GATE_SHELL_JOBS lists them; the register's entry `gate-shell-every-gate-job` holds the step that
// replaces the list with every gate job.
import { ENV_LINE, ENV_NAMES, PASSED_FAMILIES, SHELL_SETS, envFile, parseEnvFile, runnerPlatform } from "../lib/tool-env.mjs";
import { runnersOf } from "./sandbox.mjs";
import { REPORT_FORMS, WATCH_FORMS, normalize, steps } from "./workflows.mjs";

/// The script every run step of a job under the rule runs in.
export const GATE_SHELL_SCRIPT = ".github/scripts/gate-shell.sh";
/// The shell of a job under the rule, its job's `defaults.run.shell` exactly, on a Linux runner:
/// `-p` keeps the outer bash from reading BASH_ENV, imported functions and the option variables.
export const GATE_SHELL = `/usr/bin/bash --noprofile --norc -p ${GATE_SHELL_SCRIPT} {0}`;
/// The jobs under the rule, each with the pull request that put it there. The list only grows,
/// and no pull request loosens a job already in it.
export const GATE_SHELL_JOBS = new Map([["commits.yml#commits", "B0: its one step, the Commits check"]]);
/// The names a step's `env:` may map, per job, beside the passed families: the job's declared
/// outputs (`matrix.*`, `needs.*.outputs.*`), each with its reason. None yet.
export const DECLARED_OUTPUTS = new Map([]);

/// Whether the step of the job `key` may take `name` as its environment gives it: a passed family's,
/// or one of the job's declared outputs; never a name a job's file pins.
export const passes = (key, name) =>
  !ENV_NAMES.has(name) && ([...PASSED_FAMILIES.keys()].some((f) => name.startsWith(f)) || (DECLARED_OUTPUTS.get(key)?.has(name) ?? false));

/// The files of the job `key`'s pinned environment, one per platform its runners have, or null
/// when a runner is one runnerPlatform does not know.
export function jobEnvFiles(key, job) {
  const platforms = (runnersOf(job) ?? [null]).map((r) => (r === null ? null : runnerPlatform(r)));
  if (platforms.some((p) => p === null)) return null;
  return [...new Set(platforms.map(([os, arch]) => envFile(key, os, arch)))];
}

/// A run step's script as the runner hands it to the shell, its one final newline removed (a `|`
/// scalar ends in one).
const runText = (run) => (run.endsWith("\n") ? run.slice(0, -1) : run);

/// Why the job `id` of the workflow `file` (`doc`) does not run each of its steps as its declared
/// `lines` say, in the environment GATE_SHELL builds; `read(path)` gives a tracked file's text, or
/// null. Each run step's script is its declared line exactly, in order, one line holding no `${{`
/// (the runner substitutes it before bash reads it); the job's default shell is GATE_SHELL and no
/// step names one; no working directory, no continue-on-error; a step's `if:` is absent, a watch
/// form or a report form; a step's `env:` maps only names that pass (passes); every `$NAME` a line
/// expands is pinned in the job's file or passes; and the job's file stands for each platform it
/// runs on, in the closed form parseEnvFile reads.
export function gateShellProblems(file, doc, id, job, lines, read) {
  const key = `${file}#${id}`;
  const found = [];
  for (const [where, defaults] of [["the workflow", doc.defaults], ["the job", job.defaults]]) {
    if (defaults?.run !== undefined && "working-directory" in defaults.run) found.push(`${where} sets a default working directory`);
  }
  if (job.defaults?.run?.shell !== GATE_SHELL) found.push(`the job's default shell is ${JSON.stringify(job.defaults?.run?.shell)}, not GATE_SHELL`);
  const files = jobEnvFiles(key, job);
  const pinned = new Set();
  if (files === null) found.push("a runner of the job is none whose platform the pinned files name");
  for (const f of files ?? []) {
    const text = read(f);
    if (text === null) {
      found.push(`no pinned environment ${f}`);
      continue;
    }
    try {
      for (const [name] of parseEnvFile(text)) pinned.add(name);
    } catch (e) {
      found.push(`${f}: ${e.message}`);
    }
  }
  const runs = [];
  for (const s of steps(job)) {
    const name = s.name ?? s.uses ?? s.run;
    if ("shell" in s) found.push(`${name}: names a shell of its own`);
    if ("working-directory" in s) found.push(`${name}: sets a working directory`);
    if ("continue-on-error" in s) found.push(`${name}: may fail quietly`);
    if ("if" in s && ![...WATCH_FORMS, ...REPORT_FORMS].includes(normalize(String(s.if)))) found.push(`${name}: runs only if ${s.if}`);
    for (const n of Object.keys(s.env ?? {})) if (!passes(key, n)) found.push(`${name}: its env: maps ${n}, which neither a passed family nor a declared output of the job is`);
    if (!("run" in s)) continue;
    if (typeof s.run !== "string") {
      found.push(`${name}: its run: is no string`);
      continue;
    }
    const text = runText(s.run);
    runs.push(text);
    if (/[\r\n]/.test(text)) found.push(`${name}: its script is more than one line`);
    if (text.includes("${{")) found.push(`${name}: its script holds an expression the runner substitutes`);
    for (const m of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (!pinned.has(m[1]) && !passes(key, m[1])) found.push(`${name}: expands $${m[1]}, which the job's file does not pin and no rule passes`);
    }
  }
  if (JSON.stringify(runs) !== JSON.stringify(lines)) found.push(`its run steps are ${JSON.stringify(runs)}, not its declared lines ${JSON.stringify(lines)}`);
  return found;
}

/// Why gate-shell.sh's text does not apply what this module and lib/tool-env.mjs define: the line
/// pattern, the passed families, the names it sets itself last and refuses in a job's file, the
/// shell it runs the script in.
export function gateShellScriptProblems(text) {
  const found = [];
  const pattern = ENV_LINE.source.replace(/[()]/g, "");
  if (!text.includes(`[[ "$gate_line" =~ ${pattern} ]]`)) found.push(`it does not hold the line pattern ${pattern}`);
  const families = [...PASSED_FAMILIES.keys()];
  if (!text.includes(`for gate_name in ${families.map((f) => `"\${!${f}@}"`).join(" ")}; do`)) found.push(`it does not pass exactly the families ${families.join(", ")}`);
  if (!text.includes(`    ${families.map((f) => `${f}*`).join(" | ")}) gate_fail`)) found.push("it does not refuse a pinned name of a passed family");
  for (const n of SHELL_SETS.keys()) if (!text.includes(`    ${n}=*) gate_fail`)) found.push(`it does not refuse ${n} pinned in a job's file`);
  const sets = [...SHELL_SETS].map(([n, v]) => `gate_env+=("${n}=${v}")\n`).join("");
  if (!text.includes(`\n${sets}exec /usr/bin/env -i "\${gate_env[@]}" /usr/bin/bash --noprofile --norc -euo pipefail "$gate_script"`)) {
    found.push(`it does not set ${[...SHELL_SETS.keys()].join(", ")} last and exec the script under env -i with the built environment alone`);
  }
  if (!/^PATH=\/usr\/bin:\/bin$/m.test(text)) found.push("it does not set its own PATH first");
  return found;
}
