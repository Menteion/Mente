// Page B of the gate classes' design: every run step of a gate job is its declared line, run by
// GATE_SHELL in an environment built from a list. The jobs come under it one set at a time, as
// GATE_SHELL_JOBS lists them; the register's entry `gate-shell-every-gate-job` holds the step that
// replaces the list with every gate job.
import { ENV_LINE, ENV_NAMES, PASSED_FAMILIES, SHELL_SETS, envFile, parseEnvFile, runnerPlatform } from "../lib/tool-env.mjs";
import { runnersOf } from "./sandbox.mjs";
import { isPlain, steps } from "./workflows.mjs";

/// The script every run step of a job under the rule runs in.
export const GATE_SHELL_SCRIPT = ".github/scripts/gate-shell.sh";
/// The shell of a job under the rule, its job's `defaults.run.shell` exactly, on a Linux runner:
/// `-p` keeps the outer bash from reading BASH_ENV, imported functions and the option variables.
export const GATE_SHELL = `/usr/bin/bash --noprofile --norc -p ${GATE_SHELL_SCRIPT} {0}`;
/// The first run step of every job under the rule: it holds the environment the shell built, and
/// the chain of processes that built it, before any other line runs.
export const GATE_ENV_LINE = "node .github/scripts/gate-env.mjs";
/// The jobs under the rule, each with the pull request that put it there. That the list only grows,
/// and that no pull request loosens a job already in it, is held by review only.
export const GATE_SHELL_JOBS = new Map([["commits.yml#commits", "B0: its one step, the Commits check"]]);

// What a workflow with a job under the rule, the job and its steps may hold: closed sets, each of
// what the jobs of GATE_SHELL_JOBS use and no more, so that a key or an action the policy never
// considered (`container:`, an action that writes $GITHUB_ENV, `LD_PRELOAD` in an `env:`) is refused
// and not passed over (B-4). A pull request that brings a job under the rule grows the set it needs,
// with the plants of what it lets in.
/// The workflow's keys: neither `env` nor `defaults`, which would reach the job from outside it. The
/// policy's other rules judge what stands under each.
export const GATE_WORKFLOW_KEYS = new Set(["name", "on", "permissions", "concurrency", "jobs"]);
/// The job's keys; its `defaults` are GATE_SHELL alone.
export const GATE_JOB_KEYS = new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"]);
/// A run step's keys.
export const GATE_RUN_KEYS = new Set(["name", "env", "run"]);
/// The keys of a step that uses an action.
export const GATE_ACTION_KEYS = new Set(["uses", "with"]);
/// The actions a step may use, each at its full commit with exactly the inputs it takes and the
/// reason it may stand before the first run step, where it could write $GITHUB_ENV: no local action,
/// whose code is the change's own. An action's update changes its entry here.
export const GATE_ACTIONS = new Map([
  [
    "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    { with: { "fetch-depth": 0, "persist-credentials": false }, why: "the change's tree with its history, in the workspace itself, and no credential left in it" },
  ],
]);
/// The names a run step maps in its `env:`, by the job and the step's line, each with its one value
/// and its reason. gate-shell.sh passes a step's names only of the passed families, so an entry of
/// another name is refused: it would never reach the line, only the shell before it. A value stands
/// on the command line of gate-shell.sh's env until it execs the inner bash, where /proc can show it to
/// other users: the token below too, and so a value that names the secrets context is refused. A
/// secret that comes under another name, such as a step's output, is held by review only.
export const GATE_STEP_ENV = new Map([
  [
    "commits.yml#commits: node .github/scripts/commits.mjs",
    new Map([["GITHUB_TOKEN", { value: "${{ github.token }}", why: "the script reads the pull request's text from the API, as it stands" }]]),
  ],
]);

/// Whether a step has `name` as the runner gives it: a passed family's.
const passes = (name) => [...PASSED_FAMILIES.keys()].some((f) => name.startsWith(f));
/// The names of `names` that no job's file may pin: gate-shell.sh passes or sets each itself.
export const unpinnable = (names) => [...names].filter((n) => passes(n) || SHELL_SETS.has(n));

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
/// A mapping's entries in one order, as text, so that two are equal whatever order each is written in.
const entries = (v) => JSON.stringify(isPlain(v) ? Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)) : ["no mapping", v]);
/// A problem for each key of `at` that `keys` does not hold.
const strange = (where, at, keys) => Object.keys(at).filter((k) => !keys.has(k)).map((k) => `${where} has the key ${k}, which is none a gate job may hold`);

/// Why the job `id` of the workflow `file` (`doc`) does not run each of its steps as its declared
/// `lines` say, in the environment GATE_SHELL builds; `read(path)` gives a tracked file's text, or
/// null; `stepEnv` is GATE_STEP_ENV. The workflow, the job and each step hold only the keys of their
/// sets above, the job's defaults are GATE_SHELL alone, and an action step uses an action of
/// GATE_ACTIONS with its inputs. Each run step's script is its declared line exactly, in order, one
/// line holding no `${{` (the runner substitutes it before bash reads it), the first of them
/// GATE_ENV_LINE; a step's `env:` maps exactly the names declared for its line, each at its value,
/// which does not name the secrets context; every `$NAME` a line expands is pinned in the job's file
/// or of a passed family; and the job's file stands for each platform it runs on, as parseEnvFile
/// reads it.
export function gateShellProblems(file, doc, id, job, lines, read, stepEnv = GATE_STEP_ENV) {
  const key = `${file}#${id}`;
  const found = [...strange("the workflow", doc, GATE_WORKFLOW_KEYS), ...strange("the job", job, GATE_JOB_KEYS)];
  if (JSON.stringify(job.defaults) !== JSON.stringify({ run: { shell: GATE_SHELL } })) found.push(`the job's defaults are ${JSON.stringify(job.defaults)}, not GATE_SHELL alone`);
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
    if (!("run" in s)) {
      const where = `the step of ${s.uses}`;
      found.push(...strange(where, s, GATE_ACTION_KEYS));
      const action = GATE_ACTIONS.get(s.uses);
      if (action === undefined) found.push(`${where}: it is none of the actions a gate job may use`);
      else if (entries(s.with) !== entries(action.with)) found.push(`${where}: its inputs are ${JSON.stringify(s.with)}, not ${JSON.stringify(action.with)}`);
      continue;
    }
    const where = `the step ${s.name ?? s.run}`;
    found.push(...strange(where, s, GATE_RUN_KEYS));
    if (typeof s.run !== "string") {
      found.push(`${where}: its run: is no string`);
      continue;
    }
    const text = runText(s.run);
    runs.push(text);
    if (/[\r\n]/.test(text)) found.push(`${where}: its script is more than one line`);
    if (text.includes("${{")) found.push(`${where}: its script holds an expression the runner substitutes`);
    for (const m of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (!pinned.has(m[1]) && !passes(m[1])) found.push(`${where}: expands $${m[1]}, which the job's file does not pin and no family passes`);
    }
    const declared = stepEnv.get(`${key}: ${text}`) ?? new Map();
    const env = s.env ?? {};
    for (const n of Object.keys(env)) if (!declared.has(n)) found.push(`${where}: its env: maps ${n}, which no entry of GATE_STEP_ENV declares for its line`);
    for (const [n, { value }] of declared) {
      if (!passes(n)) found.push(`${where}: GATE_STEP_ENV declares ${n}, a name of no passed family, which never reaches the line`);
      if (/\bsecrets\b/i.test(value)) found.push(`${where}: GATE_STEP_ENV declares ${n} as a secret, which would stand on env's command line`);
      if (env[n] !== value) found.push(`${where}: its env: maps ${n} to ${JSON.stringify(env[n])}, not to its declared ${JSON.stringify(value)}`);
    }
  }
  if (runs[0] !== GATE_ENV_LINE) found.push(`its first run step is ${JSON.stringify(runs[0])}, not ${JSON.stringify(GATE_ENV_LINE)}`);
  if (JSON.stringify(runs) !== JSON.stringify(lines)) found.push(`its run steps are ${JSON.stringify(runs)}, not its declared lines ${JSON.stringify(lines)}`);
  return found;
}

/// Why gate-shell.sh's text does not apply what this module and lib/tool-env.mjs define: the line
/// pattern, the names a job's file may pin, the passed families, the names it sets itself last, the
/// shell it runs the script in, and its own PATH and locale. What it refuses in a job's file beside
/// them, the run test holds, by one table of texts through it and parseEnvFile.
export function gateShellScriptProblems(text) {
  const found = [];
  const pattern = ENV_LINE.source.replace(/[()]/g, "");
  if (!text.includes(`[[ "$gate_line" =~ ${pattern} ]]`)) found.push(`it does not hold the line pattern ${pattern}`);
  const names = [...ENV_NAMES.keys()].join(" | ");
  if (!text.includes(`  case "$gate_pin" in\n    ${names}) ;;\n    *) gate_fail `)) found.push(`it does not take exactly the names ${names}`);
  const families = [...PASSED_FAMILIES.keys()];
  if (!text.includes(`for gate_name in ${families.map((f) => `"\${!${f}@}"`).join(" ")}; do`)) found.push(`it does not pass exactly the families ${families.join(", ")}`);
  const sets = [...SHELL_SETS].map(([n, v]) => `gate_env+=("${n}=${v}")\n`).join("");
  if (!text.includes(`\n${sets}exec /usr/bin/env -i "\${gate_env[@]}" /usr/bin/bash --noprofile --norc -euo pipefail "$gate_script"`)) {
    found.push(`it does not set ${[...SHELL_SETS.keys()].join(", ")} last and exec the script under env -i with the built environment alone`);
  }
  if (!/^PATH=\/usr\/bin:\/bin$/m.test(text)) found.push("it does not set its own PATH");
  if (!/^LC_ALL=C$/m.test(text)) found.push("it does not set its own locale");
  return found;
}
