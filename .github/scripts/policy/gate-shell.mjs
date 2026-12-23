// Page B of the gate classes' design: every run step of a gate job is its declared line, run by
// GATE_SHELL in an environment built from a list. The jobs come under it one set at a time, as
// GATE_SHELL_JOBS lists them; the register's entry `gate-shell-every-gate-job` holds the step that
// replaces the list with every gate job.
import { ALLOWED_FILE, ALLOWED_LINE, ENV_NAMES, GATE_ENV_NAMES, GATE_LINE, PASSED_FAMILIES, SHELL_SETS, envFile, parseAllowed, parseEnvFile, runnerPlatform } from "../lib/tool-env.mjs";
import { runnersOf } from "./sandbox.mjs";
import { isPlain, steps } from "./workflows.mjs";

/// The script every run step of a job under the rule runs in, and its second stage, which it alone
/// starts.
export const GATE_SHELL_SCRIPT = ".github/scripts/gate-shell.sh";
export const GATE_STAGE_SCRIPT = ".github/scripts/gate-stage.sh";
/// The shell of a job under the rule, its job's `defaults.run.shell` exactly, on a Linux runner:
/// `-p` keeps the outer bash from reading BASH_ENV, imported functions and the option variables.
export const GATE_SHELL = `/usr/bin/bash --noprofile --norc -p ${GATE_SHELL_SCRIPT} {0}`;
/// The first run step of every job under the rule: it holds the environment the shell built, and
/// the chain of processes that built it, before any other line runs.
export const GATE_ENV_LINE = "node .github/scripts/gate-env.mjs";
/// The jobs under the rule, each with the pull request that put it there. That the list only grows,
/// and that no pull request loosens a job already in it, is held by review only.
export const GATE_SHELL_JOBS = new Map([
  ["commits.yml#commits", "B0: its one step, the Commits check"],
  ["ci.yml#tier1-latency", "B1a: the Tier-1 re-check protocol"],
  ["ci.yml#bench", "B1a: the projection protocol"],
  ["ci.yml#docs", "B1a: the policy, the documentation tools, and the tests of the harness and the local tools"],
]);

// What a workflow with a job under the rule, the job and its steps may hold: closed sets, each job's
// its own, of what that job uses and no more, so that a key or an action the policy never
// considered (`container:`, an action that writes $GITHUB_ENV, `LD_PRELOAD` in an `env:`) is refused
// and not passed over (B-4), and what one job needs stays refused on every other. A pull request
// that brings a job under the rule writes the job's sets, with the plants of what they let in.
/// The keys of each workflow: neither `env` nor `defaults`, which would reach the job from outside it.
/// The policy's other rules judge what stands under each.
export const GATE_WORKFLOW_KEYS = new Map([
  ["commits.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
  ["ci.yml", new Set(["name", "on", "permissions", "concurrency", "jobs"])],
]);
/// Each job's keys; its `defaults` are GATE_SHELL alone.
export const GATE_JOB_KEYS = new Map([
  ["commits.yml#commits", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#tier1-latency", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#bench", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
  ["ci.yml#docs", new Set(["name", "runs-on", "timeout-minutes", "defaults", "steps"])],
]);
/// The keys of a job's run steps.
export const GATE_RUN_KEYS = new Map([
  ["commits.yml#commits", new Set(["name", "env", "run"])],
  ["ci.yml#tier1-latency", new Set(["name", "run"])],
  ["ci.yml#bench", new Set(["name", "env", "run"])],
  ["ci.yml#docs", new Set(["name", "env", "run"])],
]);
/// The keys of a job's steps that use an action.
export const GATE_ACTION_KEYS = new Map([
  ["commits.yml#commits", new Set(["uses", "with"])],
  ["ci.yml#tier1-latency", new Set(["uses", "with"])],
  ["ci.yml#bench", new Set(["uses", "with"])],
  ["ci.yml#docs", new Set(["uses", "with"])],
]);
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const SETUP_NODE = "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1";
const WHOLE_HISTORY = { with: { "fetch-depth": 0, "persist-credentials": false }, why: "the change's tree with its history, in the workspace itself, and no credential left in it" };
/// The actions a job's steps may use, each at its full commit with exactly the inputs it takes and the
/// reason it may stand there: before the first run step, where it could write $GITHUB_ENV. No local
/// action, whose code is the change's own. An action's update changes its entry here.
export const GATE_ACTIONS = new Map([
  ["commits.yml#commits", new Map([[CHECKOUT, WHOLE_HISTORY]])],
  ["ci.yml#tier1-latency", new Map([[CHECKOUT, { with: { "persist-credentials": false }, why: "the change's tree, in the workspace itself, and no credential left in it" }]])],
  ["ci.yml#bench", new Map([[CHECKOUT, WHOLE_HISTORY]])],
  [
    "ci.yml#docs",
    new Map([
      [CHECKOUT, WHOLE_HISTORY],
      [SETUP_NODE, { with: { "node-version": "24.22.1", "package-manager-cache": false }, why: "the one node every job sets up, with no cache of its own; it writes its directory to $GITHUB_PATH, which the gate shell does not read" }],
    ]),
  ],
]);
/// The names a run step maps in its `env:`, by the job and the step's line, each with its one value
/// and its reason. gate-shell.sh passes a step's names only of the passed families, so an entry of
/// another name is refused: it would never reach the line, only the shell before it. A value that
/// names the secrets context is refused, but for the one form that says whether a secret is there
/// (SECRET_IS_SET), whose value is true or false. A secret that comes under another name, such as a
/// step's output, is held by review only, and so is that no tool reads the family `GATE_IN_`.
export const GATE_STEP_ENV = new Map([
  [
    "commits.yml#commits: node .github/scripts/commits.mjs",
    new Map([["GITHUB_TOKEN", { value: "${{ github.token }}", why: "the script reads the pull request's text from the API, as it stands" }]]),
  ],
  [
    "ci.yml#bench: bash .github/scripts/bench-base.sh",
    new Map([
      ["GATE_IN_GROUP_BASE", { value: "${{ github.event.merge_group.base_sha }}", why: "the commit a merge group stands on, whose medians the change's are compared with" }],
      ["GATE_IN_PUSH_BEFORE", { value: "${{ github.event.before }}", why: "the same for a push to main: the commit main was at" }],
    ]),
  ],
  [
    "ci.yml#docs: bash .github/scripts/no-leaked-secret.sh",
    new Map([
      ["GATE_IN_KEY_LEAKED", { value: "${{ secrets.ANTHROPIC_API_KEY != '' }}", why: "whether this job, which has no environment, sees the API key" }],
      ["GATE_IN_HELD_OUT_LEAKED", { value: "${{ secrets.MENTE_BENCH_HELDOUT_TOKEN != '' }}", why: "whether it sees the held-out set's token" }],
    ]),
  ],
]);
/// The one form in which a step's `env:` may name the secrets context: whether one secret is set.
const SECRET_IS_SET = /^\$\{\{ secrets\.[A-Z][A-Z0-9_]* != '' \}\}$/;
/// The values every job's pinned file must hold, each with its reason. A list of the tools that read
/// one would miss a new reader.
export const REQUIRED_PINS = new Map([["CI", { value: "true", why: "the harness and the tools read it, and refuse in CI what they let a laptop skip" }]]);

/// The tracked files a line of NO_CHANGE_CODE may name with no code owner: text the line reads and
/// nothing runs. Every other file it names, of any name or none, has an owner.
export const READ_AS_TEXT = [/\.md$/, /\.mn$/, /^benchmark\/[\w./-]+\/results\.json$/];

/// Every line of a job under the rule that runs none of the change's code, by job, each with its
/// reason. The change's code is what a pull request can change without its code owner. The scripts
/// a line names and what their modules import the policy holds to the code owner, and a file a program
/// looks up in the root by itself is the owner's or refused (ROOT_LISTED). What they start in turn, and
/// what a program looks up below the root, is held by review only.
export const NO_CHANGE_CODE = [
  { lines: [GATE_ENV_LINE], jobs: [...GATE_SHELL_JOBS.keys()], why: "it is pinned" },
  { lines: ["node .github/scripts/commits.mjs"], jobs: ["commits.yml#commits"], why: "it is pinned, and reads the change as text" },
  {
    lines: ["node .github/scripts/build-time-code.mjs --before-toolchain", "rustup toolchain install", "node .github/scripts/build-time-code.mjs"],
    jobs: ["ci.yml#tier1-latency", "ci.yml#bench", "ci.yml#docs"],
    why: "the script is pinned, and the owner holds rust-toolchain.toml, which the first run holds to a release alone, with no rust-toolchain beside it",
  },
  { lines: ["bash .github/scripts/bench-base.sh"], jobs: ["ci.yml#bench"], why: "it builds and runs the base branch's code alone, in a worktree beside the checkout" },
  {
    lines: [
      "node .github/scripts/policy-collect.mjs",
      'env -u NODE_OPTIONS node .github/scripts/policy-judge.mjs ".github/scripts/policy/*.test.mjs" .github/scripts/yaml.test.mjs',
      "node --test .github/scripts/policy-run.test.mjs",
    ],
    jobs: ["ci.yml#docs"],
    why: "the files of .github/, which the owner holds; the run test starts a file only when the owner holds it",
  },
  {
    lines: [
      "node .github/scripts/action-pins.mjs",
      "bash .github/scripts/no-leaked-secret.sh",
      "bash .github/scripts/install-lint.sh",
      '"$RUNNER_TEMP/lint/actionlint" -color -shellcheck "$RUNNER_TEMP/lint/shellcheck" -pyflakes ""',
      "bash .github/scripts/lint-sh.sh",
    ],
    jobs: ["ci.yml#docs"],
    why: "pinned scripts, and tools fetched by their digests, which read the change as text",
  },
  { lines: ["npm ci --ignore-scripts"], jobs: ["ci.yml#docs"], why: "npm reads package.json and the lock, which the owner holds, ROOT_LISTED refuses each file of the root it would read before or beside them, and no package's script runs" },
  {
    lines: ["npm run verify:docs", "npm run test:guard", "npm run check:benchmark", "npm run test:benchmark", "npm run test:harness"],
    jobs: ["ci.yml#docs"],
    why: "package.json's scripts start the locked packages and files the owner holds; the owner holds the configuration and the .gitignore those packages look up, and ROOT_LISTED refuses one of another name",
  },
  { lines: ["node --test tools/quick.test.mjs", "node --test tools/push.test.mjs"], jobs: ["ci.yml#docs"], why: "the owner holds the tests and the tools they start" },
];
/// The lines that stand after the change's code outside the tests' sandbox, where that code can write
/// what a later step reads, or the gate shell itself, and nothing holds what it writes. Each is a
/// decision, with the reason its verdict may stand there, by `<workflow>#<job>@<runner>: <line>`.
export const AFTER_CHANGE_CODE = new Map([
  [
    "ci.yml#tier1-latency@ubuntu-24.04: MENTE_BENCH_ENFORCE=1 timeout 15m cargo test --release --locked -p mente-cli -- --ignored --nocapture tier1_recheck_protocol",
    "it is a test of the change's own code, which could decide its verdict itself; the proof's tests, before it, add no power over it",
  ],
  [
    'ci.yml#bench@ubuntu-24.04: MENTE_BENCH_BASELINE="$RUNNER_TEMP/base-medians.txt" MENTE_BENCH_ENFORCE=1 timeout 15m cargo test --release --locked -p mente-cli -- --ignored --nocapture view_projection_protocol',
    "the same; the proof's tests could alter the base's medians too, and so could the measured test",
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

/// What a step's script runs in: `gate`, the gate shell of a job under the rule; `bash`, which GitHub
/// starts with pipefail when a step or the defaults name it; `default`, a Linux runner's own bash,
/// without pipefail; or `other`.
export function stepShell(key, doc, job, step) {
  const shell = [step.shell, job.defaults?.run?.shell, doc.defaults?.run?.shell].find((x) => x !== undefined);
  if (shell === GATE_SHELL) return GATE_SHELL_JOBS.has(key) ? "gate" : "other";
  if (shell === undefined) return (runnersOf(job) ?? [""]).every((r) => r.startsWith("ubuntu-")) ? "default" : "other";
  return shell === "bash" ? "bash" : "other";
}

/// The directory of setup-node's node on each platform, as the runner's tool cache lays it out.
const NODE_DIRECTORY = new Map([["Linux-X64", (version) => `/opt/hostedtoolcache/node/${version}/x64/bin`]]);
/// Why a pinned file's `pairs` are not those the job needs: a required value missing or another; or a
/// PATH that does not start with the node the job sets up, or that names the tool cache where the
/// job sets none up, where it would find whatever the image has.
function pinProblems(pairs, platform, job) {
  const found = [];
  const values = new Map(pairs);
  for (const [name, { value }] of REQUIRED_PINS) if (values.get(name) !== value) found.push(`it does not pin ${name}=${value}`);
  const directories = values.get("PATH").split(":");
  const node = steps(job).find((s) => String(s.uses ?? "").startsWith("actions/setup-node@"));
  if (node === undefined) {
    if (directories.some((d) => /toolcache/i.test(d))) found.push("its PATH names the runner's tool cache, and the job sets no node up");
  } else if (directories[0] !== NODE_DIRECTORY.get(platform)?.(node.with?.["node-version"])) {
    found.push(`its PATH starts with ${directories[0]}, not with the node the job sets up`);
  }
  return found;
}

/// A run step's script as the runner hands it to the shell, its one final newline removed (a `|`
/// scalar ends in one).
const runText = (run) => (run.endsWith("\n") ? run.slice(0, -1) : run);
/// A mapping's entries in one order, as text, so that two are equal whatever order each is written in.
const entries = (v) => JSON.stringify(isPlain(v) ? Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)) : ["no mapping", v]);
/// A problem for each key of `at` that `keys` does not hold.
const strange = (where, at, keys) => Object.keys(at).filter((k) => !keys.has(k)).map((k) => `${where} has the key ${k}, which is none a gate job may hold`);

/// The sets the rule reads, by their names, so that a plant can grow one.
const GATE_SETS = { workflowKeys: GATE_WORKFLOW_KEYS, jobKeys: GATE_JOB_KEYS, runKeys: GATE_RUN_KEYS, actionKeys: GATE_ACTION_KEYS, actions: GATE_ACTIONS, stepEnv: GATE_STEP_ENV };
/// Why the job `id` of the workflow `file` (`doc`) does not run each of its steps as its declared
/// `lines` say, in the environment GATE_SHELL builds; `read(path)` gives a tracked file's text, or
/// null; `sets` are those above. The workflow, the job and each step hold only the keys of the job's
/// sets, the job's defaults are GATE_SHELL alone, and an action step stands before every run step and
/// uses an action of the job's with its inputs. Each run step's script is its declared line exactly,
/// in order, one line holding no `${{` (the runner substitutes it before bash reads it), the first of
/// them GATE_ENV_LINE; a step's `env:` maps exactly the names declared for its line, each at its
/// value, which names the secrets context only to say whether a secret is set; every `$NAME` a line
/// expands is pinned in the job's file or of a passed family; and the job's file stands for each
/// platform it runs on, as parseEnvFile reads it, each with the same names and with what the job
/// needs (pinProblems).
export function gateShellProblems(file, doc, id, job, lines, read, sets = GATE_SETS) {
  const key = `${file}#${id}`;
  const of = (set, k = key) => sets[set].get(k) ?? new Map();
  const found = [...strange("the workflow", doc, of("workflowKeys", file)), ...strange("the job", job, of("jobKeys"))];
  if (JSON.stringify(job.defaults) !== JSON.stringify({ run: { shell: GATE_SHELL } })) found.push(`the job's defaults are ${JSON.stringify(job.defaults)}, not GATE_SHELL alone`);
  const files = jobEnvFiles(key, job);
  const pinned = new Set();
  let names = null;
  if (files === null) found.push("a runner of the job is none whose platform the pinned files name");
  for (const f of files ?? []) {
    const text = read(f);
    if (text === null) {
      found.push(`no pinned environment ${f}`);
      continue;
    }
    const platform = f.slice(envFile(key, "", "").length - "-.env".length, -".env".length);
    try {
      const pairs = parseEnvFile(text, { platform, allowed: read(ALLOWED_FILE) ?? "" });
      found.push(...pinProblems(pairs, platform, job).map((p) => `${f}: ${p}`));
      for (const [name] of pairs) pinned.add(name);
      const own = pairs.map(([name]) => name).sort().join(", ");
      names ??= own;
      if (own !== names) found.push(`${f}: it pins ${own}, and another platform's file ${names}`);
    } catch (e) {
      found.push(`${f}: ${e.message}`);
    }
  }
  const runs = [];
  for (const s of steps(job)) {
    if (!("run" in s)) {
      const where = `the step of ${s.uses}`;
      found.push(...strange(where, s, of("actionKeys")));
      if (runs.length > 0) found.push(`${where}: it stands after a run step`);
      const action = of("actions").get(s.uses);
      if (action === undefined) found.push(`${where}: it is none of the actions a gate job may use`);
      else if (entries(s.with) !== entries(action.with)) found.push(`${where}: its inputs are ${JSON.stringify(s.with)}, not ${JSON.stringify(action.with)}`);
      continue;
    }
    const where = `the step ${s.name ?? s.run}`;
    found.push(...strange(where, s, of("runKeys")));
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
    const declared = sets.stepEnv.get(`${key}: ${text}`) ?? new Map();
    const env = s.env ?? {};
    for (const n of Object.keys(env)) if (!declared.has(n)) found.push(`${where}: its env: maps ${n}, which no entry of GATE_STEP_ENV declares for its line`);
    for (const [n, { value }] of declared) {
      if (!passes(n)) found.push(`${where}: GATE_STEP_ENV declares ${n}, a name of no passed family, which never reaches the line`);
      if (/\bsecrets\b/i.test(value) && !SECRET_IS_SET.test(value)) found.push(`${where}: GATE_STEP_ENV declares ${n} as a secret, not as whether one is set`);
      if (env[n] !== value) found.push(`${where}: its env: maps ${n} to ${JSON.stringify(env[n])}, not to its declared ${JSON.stringify(value)}`);
    }
  }
  if (runs[0] !== GATE_ENV_LINE) found.push(`its first run step is ${JSON.stringify(runs[0])}, not ${JSON.stringify(GATE_ENV_LINE)}`);
  if (JSON.stringify(runs) !== JSON.stringify(lines)) found.push(`its run steps are ${JSON.stringify(runs)}, not its declared lines ${JSON.stringify(lines)}`);
  return found;
}

/// Why the table of values (ALLOWED_FILE's `text`) is not exactly what the jobs' files pin, each once
/// with its reason: `used` holds each line of them, as `<platform> NAME=value`.
export function allowedProblems(text, used) {
  const found = [];
  const lines = parseAllowed(text);
  for (const line of new Set(lines)) {
    if (lines.filter((l) => l === line).length > 1) found.push(`${line} stands twice`);
    if (!used.has(line)) found.push(`${line} is a value no gate job's file pins`);
  }
  const all = text.split("\n");
  for (const [n, line] of all.entries()) if (lines.includes(line) && !/^# \S/.test(all[n - 1] ?? "")) found.push(`${line} has no reason in the line above it`);
  return found;
}

/// Why the `jobs` (each its key, its job and its declared lines) do not say which of their lines run
/// after the change's code. On each runner, the first line NO_CHANGE_CODE does not name for the job is
/// where that code starts, and every line after it, of that list too, stands in AFTER_CHANGE_CODE with
/// its reason; an entry of either that no job uses is refused.
export function afterCodeProblems(jobs, noChange = NO_CHANGE_CODE, after = AFTER_CHANGE_CODE) {
  const found = [];
  const clean = new Set(noChange.flatMap((e) => e.jobs.flatMap((key) => e.lines.map((line) => `${key}: ${line}`))));
  const declared = new Set(jobs.flatMap(({ key, lines }) => lines.map((line) => `${key}: ${line}`)));
  for (const entry of clean) if (!declared.has(entry)) found.push(`NO_CHANGE_CODE names ${entry}, which is no line of the job`);
  const needed = new Set();
  for (const { key, job, lines } of jobs) {
    const first = lines.findIndex((line) => !clean.has(`${key}: ${line}`));
    if (first < 0) continue;
    for (const runner of runnersOf(job) ?? []) for (const line of lines.slice(first + 1)) needed.add(`${key}@${runner}: ${line}`);
  }
  for (const entry of needed) if (!after.has(entry)) found.push(`${entry} runs after the change's code, and AFTER_CHANGE_CODE gives no reason`);
  for (const entry of after.keys()) if (!needed.has(entry)) found.push(`AFTER_CHANGE_CODE names ${entry}, which is no line after the change's code`);
  return found;
}

/// Why the texts of gate-shell.sh and gate-stage.sh do not apply what this module and
/// lib/tool-env.mjs define: the patterns of a job's file and of the table, the names a job's file may
/// pin, the passed families, the names the shell sets itself last, the second stage it hands them to
/// with an empty environment, the shell that runs the script, and their own PATH, locale and
/// directory of here-strings. What they refuse beside them, the run test holds, by its tables of texts
/// through them and parseEnvFile.
export function gateShellScriptProblems(text, stage) {
  const found = [];
  const pattern = GATE_LINE.source.replace(/[()]/g, "").replace(/\.\*\$$/, "");
  if (!text.includes(`[[ "$gate_line" =~ ${pattern} ]]`)) found.push(`it does not hold the line pattern ${pattern}`);
  // The pattern as bash spells it: each space escaped, and its own backslashes left as they are.
  const table = ALLOWED_LINE.source.split(" ").join("\\ ");
  if (!text.includes(`[[ "$gate_line" =~ ${table} ]]`)) found.push(`it does not hold the table's pattern ${table}`);
  const names = [...ENV_NAMES.keys(), ...GATE_ENV_NAMES.keys()].join(" | ");
  if (!text.includes(`  case "$gate_pin" in\n    ${names}) ;;\n    *) gate_fail `)) found.push(`it does not take exactly the names ${names}`);
  const families = [...PASSED_FAMILIES.keys()];
  if (!text.includes(`for gate_name in ${families.map((f) => `"\${!${f}@}"`).join(" ")}; do`)) found.push(`it does not pass exactly the families ${families.join(", ")}`);
  const sets = [...SHELL_SETS].map(([n, v]) => `gate_add ${n} ${v}\n`).join("");
  if (!text.endsWith(`\n${sets}exec -c /usr/bin/bash --noprofile --norc -p ${GATE_STAGE_SCRIPT} "$gate_script" 3<<< "$gate_count"$'\\n'"$gate_text"\n`)) {
    found.push(`it does not set ${[...SHELL_SETS.keys()].join(", ")} last and exec ${GATE_STAGE_SCRIPT} with an empty environment, the values on its fd 3`);
  }
  if (!/^PATH=\/usr\/bin:\/bin$/m.test(text)) found.push("it does not set its own PATH");
  if (!/^LC_ALL=C$/m.test(text)) found.push("it does not set its own locale");
  if (!/^unset TMPDIR$/m.test(text)) found.push("it does not choose where its here-string's file goes");
  if (!stage.endsWith('\nexec 3<&-\nexec /usr/bin/bash --noprofile --norc -euo pipefail "$1"\n')) found.push("its second stage does not close fd 3 and exec the script last");
  if (!/^LC_ALL=C$/m.test(stage)) found.push("its second stage does not set its own locale");
  return found;
}
