// The workflow policy: the instruments and their path lists (README.md in this directory). Each
// instrument decides before it builds or reads anything, and its list names everything its jobs read.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ALWAYS, PATHS_FILE, decide, globToRegExp, matches, parsePaths } from "../lib/watch.mjs";
import { SANDBOX_PROGRAM, deletedRegexes, evidence, exactRegex, expected, missing, parseDiff, readList, touched } from "../lib/mutants-floor.mjs";
import { ALLOWED_FILE, STEP_ENV_FILE } from "../lib/tool-env.mjs";
import { GATE_ENV_LINE, GATE_SHELL_JOBS, GATE_SHELL_SCRIPT, GATE_STAGE_SCRIPT, jobEnvFiles, stepRoles } from "./gate-shell.mjs";
import { isReference, nodes, readModule } from "./js.mjs";
import { ROOT, filesUnder, moduleSource, read, tracked, workspace } from "./repo.mjs";
import { REPORT_FORMS, WATCH_FORMS, WORKFLOWS, allJobs, hasWatch, isReport, logicalLines, needsOf, nodeStarts, normalize, refusedWherever, repoPaths, requiredChecks, requiredJobs, scriptTexts, shellWords, steps } from "./workflows.mjs";
import { PRELOAD } from "./secrets.mjs";

/// Every check of this module counts itself when it runs, and the module fails when fewer ran than
/// FLOOR, the number of checks below: a skip or a filter of the test runner cannot leave the
/// policy passing with less of it checked. test_the_documentation_job_runs_the_workflow_policy keeps
/// each module's FLOOR equal to the checks it declares.
const FLOOR = 10;
let ran = 0;
function check(name, fn) {
  test(name, (...args) => {
    ran++;
    return fn(...args);
  });
}
after(() => {
  assert.ok(ran >= FLOOR, `${ran} of the policy's ${FLOOR} checks of instruments.test.mjs ran: a skip or a filter left the rest out`);
});
const isDir = (dir) => [...tracked()].some((f) => f.startsWith(`${dir}/`));

// ------------------------------------------------------------------ the watch and its path lists

/// The watch step of the job `key`: the step a gate job's roles give, and in any other the one after the
/// checkout, by its id.
const watchStep = (key, job) => (GATE_SHELL_JOBS.has(key) ? stepRoles(key, job).find((r) => r.role === "watch")?.s : steps(job).slice(1, 2).find((s) => s.id === "watch"));

/// Why a job of a workflow decides otherwise than an instrument must: a job with a watch step
/// checks out first with the whole history, then runs the watch over its workflow's list, alone,
/// and every later step obeys the decision; a required job of an instrument workflow with no watch
/// step is an aggregate, which decides through a job it needs that holds the watch, its plan
/// (`sections`, the path lists; `required`, the required checks' names; `names`, the job's).
export function watchProblems(file, doc, id, job, names, sections, required) {
  const found = [];
  const all = steps(job);
  const where = `${file}, job ${id}`;
  if (!hasWatch(job)) {
    // It reads the plan's decision, which the plan gives as its watch step's own output.
    const reads = new Set(steps(job).flatMap((s) => Object.values(s.env ?? {}).map(String)));
    const planned = needsOf(job).some((need) => hasWatch(doc.jobs?.[need] ?? {}) && doc.jobs[need].outputs?.run === "${{ steps.watch.outputs.run }}" && reads.has(`\${{ needs.${need}.outputs.run }}`));
    if (sections.has(file) && names.some((n) => required.has(n)) && !planned) found.push(`${where}: a required job of an instrument workflow with no watch step, and no job it needs holds one`);
    return found;
  }
  const key = `${file}#${id}`;
  if (!sections.has(file)) found.push(`${where}: a watch step, but ${PATHS_FILE} has no [${file}]`);
  if (!/^actions\/checkout@/.test(String(all[0]?.uses ?? ""))) found.push(`${where}: the first step is not the checkout`);
  if (all[0]?.with?.["fetch-depth"] !== 0) found.push(`${where}: the checkout needs fetch-depth: 0 for the diff`);
  // A job under GATE_SHELL runs GATE_ENV_LINE before it, and its steps' roles say which obeys (stepRoles).
  const roles = GATE_SHELL_JOBS.has(key) ? stepRoles(key, job) : null;
  const watch = watchStep(key, job);
  if (watch === undefined) found.push(`${where}: the step after the ${roles === null ? "checkout" : "job's first line"} is not the watch`);
  else {
    if (String(watch.run).trim() !== `node .github/scripts/watch.mjs ${file}`) found.push(`${where}: the watch step reads another list`);
    if (Object.keys(watch).sort().join(",") !== "id,name,run") found.push(`${where}: the watch step carries more than its name, id and command`);
  }
  for (const { s, role, why } of roles ?? []) if (role === null) found.push(`${where}, step "${s.name ?? s.uses ?? s.run}": ${why}`);
  for (const s of roles === null ? all.slice(2) : []) {
    const condition = normalize(s.if ?? "");
    if (!(WATCH_FORMS.includes(condition) || (REPORT_FORMS.includes(condition) && isReport(file, id, s)))) found.push(`${where}, step "${s.name ?? s.uses ?? s.run}": its if: is not one of the watch's forms`);
  }
  return found;
}

check("every instrument workflow decides before it builds or reads anything, and every later step obeys", () => {
  const sections = parsePaths(read(PATHS_FILE));
  const required = new Set(requiredChecks());
  for (const { file, doc, id, job, names } of allJobs()) assert.deepEqual(watchProblems(file, doc, id, job, names, sections, required), []);
  // Planted, around the aggregate's exception: "Mutants in the diff" decides through its plan, and
  // fails once no job it needs holds the watch, once it needs nothing, or once what it needs is no
  // job; a shard, no required check, needs no watch of its own; and a watched job keeps its rules.
  const mutants = allJobs().filter((j) => j.file === "mutants.yml");
  const doc = mutants[0].doc;
  const job = (id) => mutants.find((j) => j.id === id);
  const aggregate = job("aggregate");
  const verdict = (d, id, j, names) => watchProblems("mutants.yml", d, id, j, names, sections, required);
  assert.deepEqual(verdict(doc, "aggregate", aggregate.job, aggregate.names), []);
  assert.deepEqual(verdict(doc, "shard", job("shard").job, job("shard").names), []);
  const unwatched = { ...doc, jobs: { ...doc.jobs, plan: { ...doc.jobs.plan, steps: steps(doc.jobs.plan).filter((s) => s.id !== "watch") } } };
  for (const [what, d, j] of [
    ["a plan that holds no watch", unwatched, aggregate.job],
    ["no needs", doc, Object.fromEntries(Object.entries(aggregate.job).filter(([k]) => k !== "needs"))],
    ["needs that name only the shards", doc, { ...aggregate.job, needs: ["shard"] }],
    ["a need that is no job", doc, { ...aggregate.job, needs: ["gone"] }],
    // The review of 560ccd9: the plan's decision read through an output bound elsewhere, or not
    // read at all.
    ["a plan whose run output is no watch's", { ...doc, jobs: { ...doc.jobs, plan: { ...doc.jobs.plan, outputs: { ...doc.jobs.plan.outputs, run: "true" } } } }, aggregate.job],
    ["the plan's decision unread", doc, { ...aggregate.job, steps: steps(aggregate.job).map((s) => ({ ...s, env: Object.fromEntries(Object.entries(s.env ?? {}).filter(([k]) => k !== "RUN")) })) }],
  ]) {
    assert.ok(verdict(d, "aggregate", j, aggregate.names).length > 0, `a required job with ${what} passes without a watch`);
  }
  const plan = job("plan");
  for (const [what, j] of [
    // A line of the gate shell's in a job that is not under it: the watch is then no longer the second step.
    ["the gate shell's first line before the watch", { ...plan.job, steps: steps(plan.job).toSpliced(1, 0, { name: "Planted", run: GATE_ENV_LINE }) }],
    ["the watch after another step", { ...plan.job, steps: [steps(plan.job)[0], steps(plan.job)[2], steps(plan.job)[1], ...steps(plan.job).slice(3)] }],
    ["a step under another condition", { ...plan.job, steps: [...steps(plan.job).slice(0, 2), { ...steps(plan.job)[2], if: "true" }, ...steps(plan.job).slice(3)] }],
  ]) {
    assert.ok(verdict(doc, "plan", j, plan.names).length > 0, `a watched job with ${what} passes`);
  }
  // Planted, in a job under the gate shell, whose watch is the step its roles name.
  const fuzz = allJobs().find((j) => j.file === "fuzz.yml" && j.id === "fuzz");
  const at = steps(fuzz.job).findIndex((s) => s.id === "watch");
  const last = steps(fuzz.job).length - 1;
  assert.equal(at, 2);
  for (const [what, change, message] of [
    ["the watch before the gate shell's line", (all) => all.toSpliced(at - 1, 2, all[at], all[at - 1]), /is not the watch$/],
    ["the watch under a condition", (all) => all.with(at, { ...all[at], if: WATCH_FORMS[0] }), /is not the watch$/],
    ["the watch under another id", (all) => all.with(at, { ...all[at], id: "x" }), /is not the watch$/],
    ["the watch of another list", (all) => all.with(at, { ...all[at], run: "node .github/scripts/watch.mjs smt.yml" }), /is not the watch$/],
    ["an env: on the watch", (all) => all.with(at, { ...all[at], env: {} }), /more than its name, id and command$/],
    ["a later line with no condition", (all) => all.with(at + 1, { name: "x", run: all[at + 1].run }), /its if: .* is not steps\.watch\.outputs\.run/],
    ["a report's condition on a check", (all) => all.with(at + 1, { ...all[at + 1], if: REPORT_FORMS[0] }), /its if: .* is not steps\.watch\.outputs\.run/],
    ["an upload with no condition", (all) => all.with(last, { uses: all[last].uses, with: all[last].with }), /its if: \(none\) is not always\(\) && /],
  ]) {
    const found = watchProblems("fuzz.yml", fuzz.doc, "fuzz", { ...fuzz.job, steps: change(steps(fuzz.job)) }, fuzz.names, sections, required);
    assert.ok(found.some((p) => message.test(p)), `a watched job under the gate shell with ${what}: ${JSON.stringify(found)}`);
  }
  for (const file of sections.keys()) {
    assert.ok(allJobs().some((j) => j.file === file && watchStep(`${file}#${j.id}`, j.job) !== undefined), `${PATHS_FILE}: no job of ${file} reads [${file}]`);
  }
});

/// The directories of the crates a set of crates builds: themselves and every member they reach.
function closure(crates, names) {
  const byDir = new Map([...crates.values()].map((c) => [c.dir, c]));
  const out = new Set();
  const visit = (dir) => {
    if (out.has(dir)) return;
    out.add(dir);
    for (const d of byDir.get(dir)?.deps ?? []) visit(d);
  };
  for (const n of names) {
    const c = crates.get(n);
    assert.ok(c, `a workflow builds ${n}, which is not a workspace member`);
    visit(c.dir);
  }
  return out;
}

/// The crates a job's scripts build: those `-p` names, `mente-cli` for `--bin mn`, and every
/// member for a cargo command that names neither.
function cratesBuilt(texts, crates) {
  const names = new Set();
  let cargo = false;
  for (const text of texts) {
    for (const command of text.replace(/\\\n/g, " ").split(/\n|&&|\|\||;|\|/)) {
      const m = /\bcargo\s+(build|test|run|nextest|mutants|clippy|llvm-cov|check)\b(.*)$/.exec(command);
      if (!m) continue;
      cargo = true;
      const packages = [...m[2].matchAll(/(?:-p|--package)\s+([\w-]+)/g)].map((p) => p[1]);
      if (packages.length > 0) packages.forEach((p) => names.add(p));
      else if (/--bin\s+mn\b/.test(m[2])) names.add("mente-cli");
      else [...crates.keys()].forEach((c) => names.add(c));
    }
  }
  return { cargo, names };
}

/// The files the crates in these directories compile in with `include_str!` or `include_bytes!`,
/// wherever they lie: the language card is part of `mn`.
export function includedFiles(dirs) {
  const out = new Set();
  for (const dir of dirs) {
    for (const f of filesUnder(dir).filter((f) => f.endsWith(".rs"))) {
      for (const m of read(f).matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"\s*\)/g)) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]));
        assert.ok(tracked().has(target), `${f} includes ${m[1]}, which is not in the repository`);
        out.add(target);
      }
    }
  }
  return out;
}

/// The corpora the compiler reads for an instrument, each from the item of the source that names
/// it: their string literals that are directories of the repository, as written, below `../..`,
/// or below `benchmark/`, the most specific of them.
const CODE_CORPORA = {
  "fuzz.yml": [["compiler/mente-cli/src/fuzz.rs", "const SEED_DIRS"]],
  "generated.yml": [["compiler/mente-cli/src/mir_run/differential.rs", "fn conformance_programs"]],
  "mir-mutants.yml": [["compiler/mente-cli/src/mir_mutants.rs", "fn agent_programs"]],
};

function rustItem(file, marker) {
  const text = read(file);
  const at = text.indexOf(marker);
  assert.ok(at >= 0, `${file}: \`${marker}\` is gone; the instrument reading it needs its corpus found anew here`);
  const from = marker.startsWith("const") ? text.indexOf("=", at) : at;
  const open = from + text.slice(from).search(/[[{]/);
  let depth = 0;
  let inString = false;
  for (let k = open; k < text.length; k++) {
    const c = text[k];
    if (inString) {
      if (c === "\\") k++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "[" || c === "{") depth++;
    else if ((c === "]" || c === "}") && --depth === 0) return text.slice(open, k + 1);
  }
  throw new Error(`${file}: \`${marker}\` does not close`);
}

export function codeCorpus(file, marker) {
  const dirs = new Set();
  for (const [, literal] of rustItem(file, marker).matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    for (const candidate of [literal, literal.replace(/^(\.\.\/)+/, ""), `benchmark/${literal}`]) {
      if (candidate !== "" && isDir(candidate)) dirs.add(candidate);
    }
  }
  return [...dirs].filter((d) => ![...dirs].some((e) => e !== d && e.startsWith(`${d}/`)));
}

check("the path lists read as the watch reads them", () => {
  const sections = parsePaths(read(PATHS_FILE));
  assert.ok(sections.size > 0);
  for (const [file, section] of sections) {
    assert.ok(fs.existsSync(path.join(ROOT, WORKFLOWS, file)), `${PATHS_FILE}: [${file}] is not a workflow`);
    for (const p of section.patterns) {
      assert.ok([...tracked()].some((f) => globToRegExp(p).test(f)), `${PATHS_FILE}, [${file}]: ${p} matches no file of the repository`);
    }
  }
});

/// The files a job under the gate shell reads that none of its lines names: its pinned environment on
/// each platform, the tables of values and of what a step maps, the shell with the stage it starts,
/// and what holds the environment, with the modules that imports.
const gateInputs = (key, job) =>
  GATE_SHELL_JOBS.has(key) ? [...jobEnvFiles(key, job), ALLOWED_FILE, STEP_ENV_FILE, GATE_SHELL_SCRIPT, GATE_STAGE_SCRIPT, ...repoPaths([GATE_ENV_LINE])] : [];
/// The files of `needed` that neither `patterns`, a section's, nor `always` watches.
const unwatched = (needed, patterns, always = ALWAYS) => [...needed].filter((f) => !matches(patterns, f) && !matches(always, f));

check("every path list names everything its jobs build, run and read", () => {
  const sections = parsePaths(read(PATHS_FILE));
  const crates = workspace();
  // Planted: what a gate job's list or ALWAYS leaves out is found, each by its name alone.
  for (const file of ["generated.yml", "fuzz.yml", "mir-mutants.yml"]) {
    const { id, job } = allJobs().find((j) => j.file === file && GATE_SHELL_JOBS.has(`${j.file}#${j.id}`));
    const key = `${file}#${id}`;
    const needed = gateInputs(key, job);
    const { patterns } = sections.get(file);
    for (const f of [...jobEnvFiles(key, job), ALLOWED_FILE, STEP_ENV_FILE]) assert.deepEqual(unwatched(needed, patterns.filter((p) => p !== f)), [f]);
    for (const f of [GATE_SHELL_SCRIPT, GATE_STAGE_SCRIPT, ".github/scripts/gate-env.mjs", ".github/scripts/lib/gate-env.mjs", ".github/scripts/lib/tool-env.mjs"]) {
      assert.deepEqual(unwatched(needed, patterns, ALWAYS.filter((p) => p !== f)), [f]);
    }
  }
  for (const [file, section] of sections) {
    const needed = new Set([`${WORKFLOWS}/${file}`]);
    for (const { id, doc, job } of allJobs().filter((j) => j.file === file)) {
      gateInputs(`${file}#${id}`, job).forEach((f) => needed.add(f));
      const texts = scriptTexts(doc, job);
      const { cargo, names } = cratesBuilt(texts, crates);
      if (cargo) {
        for (const f of ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"]) needed.add(f);
        const dirs = closure(crates, names);
        for (const dir of dirs) filesUnder(dir).forEach((f) => needed.add(f));
        includedFiles(dirs).forEach((f) => needed.add(f));
      }
      repoPaths(texts).forEach((f) => needed.add(f));
    }
    for (const [source, marker] of CODE_CORPORA[file] ?? []) {
      const corpus = codeCorpus(source, marker);
      assert.ok(corpus.length > 0, `${source}: \`${marker}\` names no directory of the repository`);
      corpus.forEach((dir) => filesUnder(dir).forEach((f) => needed.add(f)));
    }
    const missing = unwatched(needed, section.patterns);
    assert.deepEqual(missing.slice(0, 20), [], `${PATHS_FILE}, [${file}] does not watch ${missing.length} files its jobs build, run or read`);
  }
});

check("every instrument's corpus is read from the source that defines it", () => {
  assert.deepEqual(codeCorpus("compiler/mente-cli/src/fuzz.rs", "const SEED_DIRS").sort(), [
    "benchmark/prelim",
    "benchmark/probe",
    "compiler/mente-cli/tests/debuggers",
    "conformance",
    "examples",
    "perf/kernels",
  ]);
  assert.deepEqual(codeCorpus("compiler/mente-cli/src/mir_run/differential.rs", "fn conformance_programs"), ["conformance"]);
  const agents = codeCorpus("compiler/mente-cli/src/mir_mutants.rs", "fn agent_programs");
  assert.ok(agents.includes("benchmark/tasks") && agents.some((d) => d.startsWith("benchmark/probe/")), agents.join(", "));
});

check("the crates and paths a job uses are read from its scripts", () => {
  const crates = workspace();
  const built = (run) => cratesBuilt([run], crates);
  assert.deepEqual([...built("cargo build --release --locked --bin mn").names], ["mente-cli"]);
  assert.deepEqual([...built("cargo test --release -p mente-interp -- --ignored").names], ["mente-interp"]);
  assert.equal(built("cargo test --locked").names.size, crates.size);
  assert.equal(built("node perf/run.mjs").cargo, false);
  const cli = closure(crates, ["mente-cli"]);
  for (const c of ["mente-syntax", "mente-ast", "mente-sema", "mente-mir", "mente-codegen", "mente-interp", "mente-cli"]) assert.ok(cli.has(`compiler/${c}`), c);
  assert.deepEqual([...closure(crates, ["mente-mir"])], ["compiler/mente-mir"]);
  const named = repoPaths(['node .github/scripts/mutants-floor.mjs count x.json\n  # perf\nmn smt examples "conformance/*/*.mn" > out.txt']);
  assert.ok(named.has(".github/scripts/mutants-floor.mjs") && named.has(".github/scripts/lib/mutants-floor.mjs"), "a script and what it imports");
  assert.ok([...named].some((f) => f.startsWith("examples/")) && [...named].some((f) => /^conformance\/[^/]+\/[^/]+\.mn$/.test(f)));
  assert.ok(![...named].some((f) => f.startsWith("perf/")), "a line that is a comment whole names nothing");
  // A ` # ` in quotes starts no comment, and none after code is judged.
  for (const text of ['A="a # b" ls perf', "x # perf"]) assert.ok([...repoPaths([text])].some((f) => f.startsWith("perf/")), text);
});

/// What a module could compare to skip its main: the path it was started by. Read on its syntax
/// tree (js.mjs), default-deny on the sources of that path a script spells: `process.argv` only as
/// `process.argv.slice(2)`, the arguments after it; `process` only as `process.<name>`, by name, and
/// never `process.mainModule`; neither `require.main` nor `globalThis` or `global`, which reach
/// `process` by another name; and `import.meta` only as `.url`, `.dirname`, `.filename`, a call of
/// `.resolve`, or `.main` as the whole test of an `if` at the module's top level, which node sets
/// from the module it loaded as the entry, comparing no spelling of a path. A reading aid, not the
/// guard: `process.report` and the file system (/proc/self/cmdline) hold the command line too, and
/// a reading cannot list every way to it. The guard is the run test that starts each CLI the
/// required jobs name by its path and through a link, as its job starts it (policy-run.test.mjs).
export function launchPathProblems(file, text) {
  let ast;
  try {
    ({ ast } = readModule(file, text));
  } catch (e) {
    return [e.message];
  }
  const all = [...nodes(ast)];
  const up = new Map(all.map((n) => [n.node, n]));
  const problems = [];
  const at = (node) => `${file}:${node.loc.start.line}`;
  for (const n of all) {
    const { node, parent, key } = n;
    const named = (p) => (p?.type === "MemberExpression" && !p.computed && p.property.type === "Identifier" ? p.property.name : null);
    if (node.type === "Identifier" && isReference(n)) {
      if (node.name === "globalThis" || node.name === "global") problems.push(`${at(node)}: ${node.name}, which reaches process by another name`);
      if (node.name === "require" && key === "object" && named(parent) === "main") problems.push(`${at(node)}: require.main, which names the module node started`);
      if (node.name !== "process") continue;
      const member = key === "object" ? named(parent) : null;
      if (member === null || member === "mainModule") problems.push(`${at(node)}: process other than as process.<name>, or as process.mainModule`);
      else if (member === "argv") {
        const call = up.get(parent);
        const sliced = named(call?.parent) === "slice" && call.key === "object" && up.get(call.parent)?.key === "callee";
        const args = sliced ? up.get(call.parent).parent.arguments : null;
        if (!(args?.length === 1 && args[0].type === "Literal" && args[0].value === 2 && args[0].raw === "2")) problems.push(`${at(node)}: process.argv other than as process.argv.slice(2), the arguments after the script's path`);
      }
    }
    if (node.type === "MetaProperty" && node.meta.name === "import") {
      const member = key === "object" ? named(parent) : null;
      const caller = member === "resolve" ? up.get(parent) : null;
      const test = member === "main" ? up.get(parent) : null;
      const ok =
        member === "url" ||
        member === "dirname" ||
        member === "filename" ||
        (member === "resolve" && caller.parent?.type === "CallExpression" && caller.key === "callee") ||
        (member === "main" && test.parent?.type === "IfStatement" && test.key === "test" && up.get(test.parent)?.parent?.type === "Program");
      if (!ok) problems.push(`${at(node)}: import.meta other than as .url, .dirname, .filename, .resolve(...), or .main as the test of an if at the top level`);
    }
  }
  return problems;
}

/// The scripts a required job runs that launchPathProblems does not read, each with its reason.
const LAUNCH_PATH_READ_ELSEWHERE = new Map([
  [".github/scripts/policy-preload.mjs", "the runtime itself, loaded by --import before any script: it redefines members of process, passing process to Object.defineProperty, and runs no main of its own; its files are pinned whole"],
]);

check("no script a required job runs reads the path it was started by", () => {
  const scripts = new Set();
  for (const { doc, job } of requiredJobs()) for (const f of repoPaths(scriptTexts(doc, job))) if (/\.(mjs|cjs|js|ts)$/.test(f)) scripts.add(f);
  assert.ok(["benchmark/check.mjs", "perf/lib.mjs", ".github/scripts/lib/test-list.mjs", "benchmark/harness/broker.ts", "tools/gates.mjs"].every((f) => scripts.has(f)), "the scripts of the required jobs are read");
  for (const f of LAUNCH_PATH_READ_ELSEWHERE.keys()) assert.ok(scripts.has(f) && launchPathProblems(f, moduleSource(f)).length > 0, `${f} is read elsewhere, but no required job runs it or this reading passes it`);
  assert.deepEqual([...scripts].filter((f) => !LAUNCH_PATH_READ_ELSEWHERE.has(f)).sort().flatMap((f) => launchPathProblems(f, moduleSource(f))), []);
  // The T3 hunt, its finding 10, and each other source of the launch path, refused; the forms that
  // name no launch path, read.
  for (const text of [
    "if (process.argv[1] === import.meta.filename) main(process.argv.slice(2));",
    "if (process.argv[1] === fileURLToPath(import.meta.url)) main();",
    "const [, self] = process.argv;",
    "const { argv } = process;",
    "const a = process.argv.slice(1);",
    "const a = process.argv.slice(2, 3);",
    "const a = process.argv.at(1);",
    "const a = process.argv.includes(\"--plan\");",
    'const a = process["argv"];',
    "f(process);",
    "const m = process.mainModule;",
    "const m = require.main;",
    "const p = globalThis.process.argv;",
    "const g = global;",
    "export const main = import.meta.main;",
    "if (!import.meta.main) process.exit(0);",
    "function f() {\n  if (import.meta.main) run();\n}",
    "if (import.meta.main && process.env.X) run();",
    "const m = import.meta;",
  ]) {
    assert.ok(launchPathProblems("x.mjs", text).length > 0, `read as no launch path: ${text}`);
  }
  assert.deepEqual(
    launchPathProblems("x.mjs", 'const args = process.argv.slice(2);\nconst d = import.meta.dirname, u = new URL(".", import.meta.url), f = import.meta.filename;\nconst r = import.meta.resolve("./a.mjs");\nif (process.platform === "win32") process.exitCode = 1;\nconst e = process.env.X;\nif (import.meta.main) {\n  main(args);\n}'),
    [],
  );
});

/// The options a required job may start a script with, past none: the secret steps' runtime, whose
/// line the policy derives whole (secrets-and-broker.test.mjs, SECRET_NODE_LINES and
/// HARNESS_NODE_LINES), and the stub broker's flag. A script started otherwise (as `--import`'s value,
/// through `-e`, or under options no list names) may run with its main skipped, since node's
/// import.meta.main is then false (the design review of step 3, its finding 6); the link test starts
/// each as its job does (policy-run.test.mjs).
export function startProblems(key, line, isTracked) {
  const problems = [];
  const words = shellWords(line);
  const starts = nodeStarts(line);
  const fileOf = (w) => w.replace(/^\.\//, "").replace(/^\$GITHUB_WORKSPACE\//, "");
  const runtime = (s) => s.options.includes("--import") && s.options[s.options.indexOf("--import") + 1] === `./${PRELOAD}`;
  for (const s of starts) {
    if (s.script === null) problems.push(`${key}: starts node on code of its options, not a script: ${line.trim()}`);
    else if (!(s.options.length === 0 || s.options.join(" ") === "--test" || s.options.join(" ") === "--disallow-code-generation-from-strings" || runtime(s))) {
      problems.push(`${key}: starts ${fileOf(s.script)} under options no list names: ${s.options.join(" ")}`);
    }
  }
  words.forEach((w, i) => {
    const f = fileOf(w);
    if (!isTracked(f) || !/\.(mjs|cjs|js|ts)$/.test(f)) return;
    // A test file may also stand as an argument, of `node --test` or of the policy's launcher, which
    // runs it through node:test: its tests are counted, not its main.
    const started = starts.some((s) => s.script === w || (/\.test\.(mjs|ts)$/.test(f) && s.args.includes(w)));
    const preload = words[i - 1] === "--import" && f === PRELOAD;
    const killed = words[i - 1] === "-f" && words[i - 2] === "pkill";
    if (!started && !preload && !killed) problems.push(`${key}: names ${f} other than as the script node starts: ${line.trim()}`);
  });
  return problems;
}

/// The problems of startProblems on every line of a job's scripts, their comments aside.
export const jobStartProblems = (key, doc, job, textOf) =>
  scriptTexts(doc, job, textOf).flatMap((text) => logicalLines(String(text)).filter((l) => !/^\s*#/.test(l)).flatMap((l) => startProblems(key, l, (f) => tracked().has(f))));

check("every script a required job names, it starts as node's script, under options the link test takes", () => {
  const problems = [];
  for (const { file, id, doc, job } of requiredJobs()) {
    problems.push(...jobStartProblems(`${file}#${id}`, doc, job));
  }
  assert.deepEqual(problems, []);
  // The forms with which a script's main could be skipped, refused: as `--import`'s value, by an
  // import in code of `-e`, under a loader, and a mention that starts nothing; the forms jobs use,
  // read.
  const cli = ".github/scripts/watch.mjs";
  for (const line of [`node --import ./${cli} other.mjs`, `node -e 'import("./${cli}")'`, `node --input-type=module -e x ${cli}`, `node --loader ./x.mjs ${cli} a`, `cat ${cli}`, `node --test-only ${cli}`]) {
    refusedWherever((s, textOf) => jobStartProblems("k", {}, { steps: [s] }, textOf), line, /starts node on code of its options|under options no list names|other than as the script node starts/);
  }
  for (const line of [`node ${cli} fuzz.yml`, `x=$(node ${cli} a b)`, `npm run -s x | node ./${cli}`, `node --test ${cli} tools/a.test.mjs`, `pkill -f ${cli} || true`, `/usr/bin/env -i A=1 "$RUNNER_TOOL_CACHE/node/24.22.1/x64/bin/node" --permission --import ./${PRELOAD} ${cli} --out x || status=$?`]) {
    assert.deepEqual(startProblems("k", line, (f) => f === cli || f === PRELOAD), [], line);
  }
  assert.deepEqual(nodeStarts(`A=1 B="x" node --import ./p.mjs ${cli} --a "b" > out 2>&1 &`), [{ binary: "node", env: ["A=1", "B=x"], options: ["--import", "./p.mjs"], script: cli, args: ["--a", "b"] }]);
});

check("the watch reads globs as GitHub's paths filters do", () => {
  assert.ok(matches(["compiler/**"], "compiler/mente-cli/src/main.rs"));
  assert.ok(!matches(["compiler/*"], "compiler/mente-cli/src/main.rs"));
  assert.ok(matches(["compiler/*/Cargo.toml"], "compiler/mente-mir/Cargo.toml"));
  assert.ok(!matches(["compiler/**"], "compilers/x.rs"));
  assert.ok(matches(["Cargo.lock"], "Cargo.lock"));
  assert.ok(!matches(["Cargo.lock"], "spikes/x/Cargo.lock"));
  assert.ok(!matches(["perf/kernels/**"], "perf/kernels.md"));
  assert.ok(matches(["a.b"], "a.b") && !matches(["a.b"], "axb"));
  for (const f of [".cargo/config.toml", ".cargo/mutants.toml", "rust-toolchain", "rust-toolchain.toml", PATHS_FILE]) assert.ok(matches(ALWAYS, f), f);
});

check("the path lists' format is enforced", () => {
  const ok = parsePaths("# c\n[a.yml]\nmerge_group: skip\nx/**\n\n[b.yml]\ny # why\n");
  assert.deepEqual(ok.get("a.yml"), { mergeGroup: "skip", patterns: ["x/**"] });
  assert.deepEqual(ok.get("b.yml"), { mergeGroup: "run", patterns: ["y"] });
  for (const bad of ["x/**\n", "[a.yml]\n", "[a.yml]\nx\n[a.yml]\ny\n", "[a.yml]\nmerge_group: run\nx\n", "[a.yml]\nx\nx\n", "[a.yml]\na b\n"]) {
    assert.throws(() => parsePaths(bad), undefined, JSON.stringify(bad));
  }
});

check("the watch runs an instrument exactly when a path it watches changed", () => {
  const section = { mergeGroup: "run", patterns: ["compiler/**", "Cargo.lock"] };
  const heavy = { mergeGroup: "skip", patterns: ["compiler/**"] };
  const pr = { pull_request: { base: { sha: "b" }, head: { sha: "h" } } };
  const group = { merge_group: { base_sha: "b", head_sha: "h" } };
  const diff = (files) => (base, head) => {
    assert.deepEqual([base, head], ["b", "h"]);
    return files;
  };
  assert.equal(decide(section, "pull_request", pr, diff(["compiler/mente-mir/src/lib.rs"])).run, true);
  assert.equal(decide(section, "pull_request", pr, diff(["Cargo.lock", "docs/x.md"])).run, true);
  assert.equal(decide(section, "pull_request", pr, diff(["docs/x.md", "ROADMAP.md"])).run, false);
  assert.equal(decide(section, "pull_request", pr, diff([])).run, false);
  for (const always of [PATHS_FILE, ".github/scripts/lib/watch.mjs", ".cargo/config.toml", "rust-toolchain"]) {
    assert.equal(decide(section, "pull_request", pr, diff([always])).run, true, always);
  }
  assert.match(decide(section, "pull_request", pr, diff(["compiler/::error::x"])).reason, /"compiler\/::error::x"/);
  assert.equal(decide(section, "merge_group", group, diff(["compiler/a.rs"])).run, true);
  assert.equal(decide(section, "merge_group", group, diff(["docs/a.md"])).run, false);
  assert.equal(decide(heavy, "merge_group", group, () => assert.fail("no diff for a heavy instrument")).run, false);
  assert.equal(decide(heavy, "pull_request", pr, diff(["compiler/a.rs"])).run, true);
  assert.equal(decide(section, "push", { before: "0".repeat(40), after: "h" }, () => assert.fail("no diff")).run, true);
  assert.equal(decide(section, "push", { before: "b", after: "h" }, diff(["docs/a.md"])).run, false);
  for (const event of ["schedule", "workflow_dispatch"]) assert.equal(decide(section, event, {}, () => assert.fail("no diff")).run, true);
  assert.throws(() => decide(section, "pull_request", {}, diff([])), /no base and head/);
});
