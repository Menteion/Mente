// The workflow policy's reading of the workflows (README.md in this directory): every workflow
// parsed, its jobs and their checks' names, the required ones, and the forms a step's condition takes.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseYaml } from "../lib/yaml.mjs";
import { ALWAYS, PATHS_FILE, decide, globToRegExp, matches, parsePaths } from "../lib/watch.mjs";
import { JS_MODULE, jsImports, readModule } from "./js.mjs";
import { HOOKS, ROOT, isShellFile, moduleSource, read, tracked } from "./repo.mjs";
export const WORKFLOWS = ".github/workflows";
export const REQUIRED_FILE = ".github/required-checks.txt";
export const WATCH = "steps.watch.outputs.run != 'false'";
/// The conditions a step after the watch may carry: the watch's decision, alone or after
/// `!cancelled()`, which still runs a check when an earlier one failed.
export const WATCH_FORMS = [WATCH, `!cancelled() && ${WATCH}`];
/// The conditions that run a step only when another failed, or even when the run was cancelled:
/// for a step that keeps or reports what the others found, never for a check, which they would
/// skip whenever the job is passing.
export const REPORT_FORMS = [`always() && ${WATCH}`, `failure() && ${WATCH}`];
/// What a step does, by workflow and job: its action without the commit, its script of one line, or the
/// SHA-256 of a longer one. A list that lets a step do more than another, such as run on one runner or
/// fail without failing its job, names it so, and never by the name it gives itself, which any can take.
export function stepWork(file, id, s) {
  const run = String(s.run ?? "").replace(/\n$/, "");
  const work = s.uses !== undefined ? String(s.uses).split("@")[0] : run.includes("\n") ? `sha256:${crypto.createHash("sha256").update(run).digest("hex")}` : run;
  return `${file}#${id}#${work}`;
}
/// The steps of watch jobs, beside the uploads of artifacts, that only report, by stepWork.
export const REPORT_STEPS = new Set(['generated.yml#paths#node .github/scripts/generated-summary.mjs "$RUNNER_TEMP/generated.txt" "$RUNNER_TEMP/conformance.txt" >> "$GITHUB_STEP_SUMMARY"']);
export const isReport = (file, id, s) => String(s.uses ?? "").startsWith("actions/upload-artifact@") || REPORT_STEPS.has(stepWork(file, id, s));
/// The shells a step may run in, named bare: a shell given as a template (`true {0}`) could run
/// nothing and pass. The one template allowed, SECRET_SHELL, stands only on a step that is
/// HELD_OUT_STEP or BROKER_STEP exactly, whose script the policy holds too.
export const SHELLS = new Set(["bash", "sh", "pwsh"]);

export const normalize = (expression) =>
  String(expression)
    .trim()
    .replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1")
    .replace(/\s+/g, " ");

export function workflows() {
  return fs
    .readdirSync(path.join(ROOT, WORKFLOWS))
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .map((file) => ({ file, doc: parseYaml(read(`${WORKFLOWS}/${file}`)) }));
}

/// The events a workflow runs on, as an object whatever form `on:` takes.
export function triggers(doc) {
  const on = doc.on;
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [e, null]));
  return on ?? {};
}

/// The combinations of a job's literal matrix, one for each leg, or null where the job has no matrix
/// or one that is no literal, such as the plan's.
export function matrixLegs(id, job) {
  const matrix = job.strategy?.matrix;
  if (!matrix || typeof matrix !== "object") return null;
  const keys = Object.keys(matrix).filter((k) => k !== "include" && k !== "exclude");
  if (keys.some((k) => !Array.isArray(matrix[k]))) return null;
  if (matrix.exclude) throw new Error(`${id}: a matrix with exclude is not read here`);
  if (matrix.include) {
    if (keys.length > 0) throw new Error(`${id}: a matrix with both keys and include is not read here`);
    return matrix.include;
  }
  return keys.reduce((legs, k) => legs.flatMap((leg) => matrix[k].map((v) => ({ ...leg, [k]: v }))), [{}]);
}

/// The names GitHub gives a job's checks: its `name:`, or its id, once for each combination of its
/// matrix, with `${{ matrix.<key> }}` filled in. A literal matrix's job names its legs itself: where
/// its name has no matrix expression GitHub appends the combination's values, nested ones and nulls
/// by rules of its own, so such a name is refused rather than guessed.
export function checkNames(id, job) {
  const template = String(job.name ?? id);
  const legs = matrixLegs(id, job);
  if (!legs) return [template];
  const expression = () => /\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g;
  if (!expression().test(template)) throw new Error(`${id}: the job runs once for each leg of its matrix, and its name, ${JSON.stringify(template)}, has no matrix expression`);
  return legs.map((c) => template.replace(expression(), (all, key) => (key in c ? String(c[key]) : all)));
}

export function allJobs() {
  return workflows().flatMap(({ file, doc }) =>
    Object.entries(doc.jobs ?? {}).map(([id, job]) => ({ file, doc, id, job, names: checkNames(id, job) })),
  );
}

export function requiredChecks() {
  return read(REQUIRED_FILE)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/// The jobs a job needs, by their ids: `needs:` as a list or a single id.
export const needsOf = (job) => (Array.isArray(job?.needs) ? job.needs.map(String) : typeof job?.needs === "string" ? [job.needs] : []);

/// The required jobs: each job that reports a check .github/required-checks.txt names, and each job
/// such a job needs, since a required job that needs others is the aggregate of its workflow (as
/// "Mutants in the diff" is of its plan and shards), which passes only when they do; each is held
/// as a required job is. required-checks.test.mjs holds the aggregate's own shape (aggregateProblems).
export function requiredJobs() {
  const required = new Set(requiredChecks());
  const jobs = allJobs();
  const named = jobs.filter((j) => j.names.some((n) => required.has(n)));
  const parts = new Set(named.flatMap((j) => needsOf(j.job).map((id) => `${j.file}#${id}`)));
  return jobs.filter((j) => named.includes(j) || parts.has(`${j.file}#${j.id}`));
}

export const steps = (job) => (Array.isArray(job.steps) ? job.steps : []);
export const stepKey = (file, id, s) => `${file}#${id}#${s.name ?? s.uses ?? String(s.run).split("\n")[0]}`;
export const hasWatch = (job) => steps(job).some((s) => s.id === "watch" || /watch\.mjs/.test(String(s.run ?? "")));

/// The one job that publishes the site: the only one whose token may write Pages or an OIDC token,
/// and whose environment is github-pages.
export const PAGES_DEPLOY_JOB = "pages-publish.yml#deploy";
/// The nightly alarms: the last job of each workflow that runs on a schedule, the only jobs whose
/// token may write issues (Norman, 2026-11-21).
export const NIGHTLY_ALARM_JOBS = ["fuzz-nightly.yml#alarm", "generated-nightly.yml#alarm", "mutants-full.yml#alarm"];

/// GitHub's permission scopes, each with the values it admits, from the workflow syntax's
/// `permissions` (read on 2026-11-16): `id-token` and `copilot-requests` take write or none,
/// `vulnerability-alerts` read or none, every other scope read, write or none.
export const READ_WRITE_NONE = ["read", "write", "none"];
export const PERMISSION_SCOPES = new Map([
  ["actions", READ_WRITE_NONE],
  ["artifact-metadata", READ_WRITE_NONE],
  ["attestations", READ_WRITE_NONE],
  ["checks", READ_WRITE_NONE],
  ["code-quality", READ_WRITE_NONE],
  ["contents", READ_WRITE_NONE],
  ["copilot-requests", ["write", "none"]],
  ["deployments", READ_WRITE_NONE],
  ["discussions", READ_WRITE_NONE],
  ["id-token", ["write", "none"]],
  ["issues", READ_WRITE_NONE],
  ["packages", READ_WRITE_NONE],
  ["pages", READ_WRITE_NONE],
  ["pull-requests", READ_WRITE_NONE],
  ["security-events", READ_WRITE_NONE],
  ["statuses", READ_WRITE_NONE],
  ["vulnerability-alerts", ["read", "none"]],
]);

/**
 * What is wrong with a workflow's permissions, at its top and in each job. They are an allow-list,
 * not a reading of what GitHub might accept: the shorthand `read-all`, or a map whose every key is a
 * scope of PERMISSION_SCOPES and whose every value is one that scope admits, exactly as written.
 * Anything else is refused, other cases and expressions (`${{ }}`) included. And no token may post
 * a check run or a commit status: `write-all`, `checks: write` and `statuses: write` are refused.
 * GitHub matches a required check by its name and its source, and every required check of main
 * comes from GitHub Actions, as such a post would. The probe of policy-runtime-judge (2026-11-16,
 * judge-probe's pull request 3) saw a change's own workflow raise its token so and post a success
 * status and a success check run under the judge's name. The judge posts through its own App, so
 * no workflow needs either permission. And only PAGES_DEPLOY_JOB's token may write Pages or an
 * OIDC token, which publish the site (the review of 7ba7a5c). And only a nightly alarm's token may
 * write issues: the job named alarm of a workflow that runs on a schedule.
 */
export function permissionProblems(file, doc) {
  const found = [];
  const readPermissions = (where, p, key = null) => {
    if (p === "read-all") return;
    if (p === "write-all") {
      found.push(`${where}: write-all, by which its token may post check runs or commit statuses`);
      return;
    }
    if (!isPlain(p)) {
      found.push(`${where}: permissions that are neither read-all nor a map of GitHub's scopes: ${JSON.stringify(p)}`);
      return;
    }
    for (const [scope, value] of Object.entries(p)) {
      const admits = PERMISSION_SCOPES.get(scope);
      if (admits === undefined) found.push(`${where}: ${JSON.stringify(scope)}, no permission scope of GitHub's`);
      else if (!admits.includes(value)) found.push(`${where}: ${scope}: ${JSON.stringify(value)}, none of ${admits.join(", ")}`);
      else if ((scope === "checks" || scope === "statuses") && value === "write") found.push(`${where}: ${scope}: write, by which its token may post check runs or commit statuses`);
      else if ((scope === "pages" || scope === "id-token") && value === "write" && key !== PAGES_DEPLOY_JOB) found.push(`${where}: ${scope}: write, which only ${PAGES_DEPLOY_JOB} may hold, to publish the site`);
      else if (scope === "issues" && value === "write" && !(key === `${file}#alarm` && "schedule" in triggers(doc))) found.push(`${where}: issues: write, which only a nightly alarm may hold, the job alarm of a workflow that runs on a schedule`);
    }
  };
  // A workflow's own permissions are required by the check above; a job's may be left out, and
  // then are the workflow's.
  if (doc.permissions !== undefined) readPermissions(file, doc.permissions);
  for (const [id, job] of Object.entries(isPlain(doc.jobs) ? doc.jobs : {})) {
    if (isPlain(job) && "permissions" in job) readPermissions(`${file}, job ${id}`, job.permissions, `${file}#${id}`);
  }
  return found;
}
export const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/// The events a workflow holding a required job may run on: a pull request, the merge queue and a
/// push to main. A dispatched or scheduled run, or one with inputs, could report the job's check
/// on a pull request's head with the work it chose.
export const REQUIRED_EVENTS = new Set(["pull_request", "merge_group", "push"]);

/// What each character of a shell line is, as bash reads it outside a here-document: `p`, plain;
/// `e`, escaped by a plain backslash before it; `q`, inside quotes, its opening quote plain; `c`,
/// of a comment, from a `#` that starts a word to the line's end. And whether the line ends inside a
/// quote. A reading of the forms logicalLines judges, not a parser of the shell: `$'...'`, backticks
/// and `$(...)` are read as plain text, which leaves their quotes counted as quotes.
function shellKinds(line) {
  const kind = new Array(line.length);
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      kind[i] = "q";
      if (c === "'") quote = null;
    } else if (quote === '"') {
      kind[i] = "q";
      if (c === "\\" && i + 1 < line.length) kind[++i] = "q";
      else if (c === '"') quote = null;
    } else if (c === "\\") {
      kind[i] = "p";
      if (i + 1 < line.length) kind[++i] = "e";
    } else if (c === "#" && (i === 0 || /[ \t;&|()]/.test(line[i - 1]))) {
      kind.fill("c", i);
      break;
    } else {
      kind[i] = "p";
      if (c === "'" || c === '"') quote = c;
    }
  }
  return { kind, open: quote !== null };
}

/// The logical lines of a script, each read as bash reads it, by default-deny on a fold's form
/// (the final pass on 253: every backslash-newline was read as a space, where bash deletes it, so
/// `--held-out\` folded onto its value with no blank between was one word to bash and two to the
/// policy). A physical line is joined to the next by one space only where it ends in a fold of the
/// one form both readings agree on: a plain backslash (shellKinds), so that it is neither escaped
/// nor quoted, after a plain space or tab, so that bash's deletion falls between two words, on a
/// line with no `#`, so that it is no comment. The next line's indentation is dropped, which bash
/// reads as the same word break. Two forms are kept apart, as bash keeps them: a line ending in an
/// escaped backslash, which ends there, and a whole-line comment, which a backslash does not
/// continue. Refused, so that no check reads the script at all: every other line ending in a
/// backslash (glued to its word, its blank escaped, or behind a `#` bash may read either way); a
/// fold at the script's end, whose backslash bash keeps as a word; a line ending inside a quote,
/// whose next line bash reads into one word; and any `<<`, since a here-document's lines are no
/// commands and a delimiter line ending in a backslash ends it otherwise than it looks.
export function logicalLines(script) {
  const lines = String(script).split("\n");
  const refuse = (why, line) => {
    throw new Error(`a script of no form the policy reads as bash does: ${why}: ${JSON.stringify(line)}`);
  };
  for (const line of lines) if (line.includes("<<")) refuse("a here-document or a here-string", line);
  const out = [];
  let joined = null;
  for (const line of lines) {
    const piece = joined === null ? line : line.replace(/^[ \t]+/, "");
    const text = joined === null ? piece : `${joined} ${piece}`;
    const { kind, open } = shellKinds(line);
    if (open) refuse("a line ends inside a quote", line);
    const last = line.length - 1;
    if (!line.endsWith("\\") || kind[last] === "e" || (joined === null && /^[ \t]*#/.test(line))) {
      out.push(text);
      joined = null;
      continue;
    }
    if (kind[last] !== "p" || line.includes("#") || kind[last - 1] !== "p" || !/[ \t]/.test(line[last - 1])) {
      refuse("a line ends in a backslash that is no fold after a plain blank, on a line with no #", line);
    }
    joined = text.slice(0, -1).replace(/[ \t]+$/, "");
  }
  if (joined !== null) refuse("the script ends in a fold, whose backslash bash keeps as a word", lines.at(-1));
  return out;
}

/// The shell files that hold what a step's own script held before its job came under GATE_SHELL.
export const STEP_SHELLS = [".github/scripts/bench-base.sh", ".github/scripts/install-lint.sh", ".github/scripts/install-mdbook.sh", ".github/scripts/lint-sh.sh", ".github/scripts/no-leaked-secret.sh"];
/// The other shell files the lines of a job under GATE_SHELL name, or a file of STEP_SHELLS names in
/// turn, each with why the rules of a step's script do not read it. A file in neither list fails.
export const SHELLS_APART = new Map([
  [".github/scripts/overflow-proof.sh", "a gate file pinned whole, with rules and a run test of its own: every job that builds in release starts it"],
  [".github/scripts/limits.sh", "a declared line's prefix, pinned: it sets limits and starts nothing"],
  [".github/scripts/test-sandbox-env.sh", "a declared line's prefix, pinned: it names the sandbox as cargo's runner and starts nothing"],
  [".github/scripts/test-sandbox.sh", "the sandbox's own script, pinned, with rules and a canary of its own"],
  [".github/scripts/tools.sh", "pinned: it records the tools' digests and compares them"],
  [".github/scripts/install-nextest.sh", "pinned: it installs nextest by its digest"],
  ["compiler/mente-cli/tests/debuggers/check.sh", "the change's own code, the last line of its job, which nothing follows"],
  ...HOOKS.map((f) => [f, "lint-sh.sh hands it to shellcheck as text, and a line that names it otherwise is refused"]),
]);

/// A path as a case-insensitive checkout reads it. No two tracked paths are equal but for their ASCII
/// case (indexProblems in repo.mjs), so a folded path is one file's at the most.
const foldCase = (p) => p.replace(/[A-Z]/g, (c) => c.toLowerCase());

/// The tracked shell files a script names, whatever starts them (`sh`, `bash -e`, `env`, `timeout`) or
/// nothing does: by the file's path, or by its name alone, which stands for every file of that name.
/// Only a line that is a comment whole is left out: a name in a comment after code counts as named,
/// since a ` # ` in quotes starts none (the verification of 285, V1). A name in other capitals counts
/// as the file's, as it opens the file on Windows (the verification of 285, "for later" 3). A name the
/// script puts together as it runs is held by review only.
export function namedShells(script) {
  const shells = [...tracked()].filter(isShellFile);
  const out = new Set();
  const code = String(script)
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  for (const [found] of code.matchAll(/[\w./-]+/g)) {
    const word = foldCase(found.replace(/\.+$/, ""));
    const same = shells.filter((f) => foldCase(path.posix.basename(f)) === path.posix.basename(word));
    const exact = same.filter((f) => word === foldCase(f) || word.endsWith(`/${foldCase(f)}`));
    for (const f of exact.length > 0 ? exact : same) out.add(f);
  }
  return [...out];
}

/// A shell script's text without what may be a comment: each line up to a `#` at a word's start, in
/// quotes or not. A rule that asks whether a file is still named reads this, so that no comment keeps
/// a stale entry of a list alive (the verification of 285, L4): a name behind a quoted ` # ` counts as
/// gone, which fails.
export const outsideComments = (text) => String(text).replace(/(^|[\s;&|()])#.*$/gm, "$1");

/// The scripts of a step, as `{ file, text }`: its `run:`, whose file is null, and each text that
/// script reaches, in turn: the files of STEP_SHELLS it names, and the package.json scripts its
/// `npm run`s run. This is the one definition of what a step runs. A rule on a step's lines reads
/// every text of it, never `run:` alone, or a line moved to a file is out of its sight (the first
/// review of 285, M1). `textOf` gives a file's text: a plant's own, or the tree's.
export function stepScripts(run, textOf = read) {
  const out = [];
  if (typeof run !== "string") return out;
  const npm = JSON.parse(textOf("package.json")).scripts ?? {};
  const seen = new Set();
  const once = (name) => !seen.has(name) && seen.add(name);
  const add = (file, text) => {
    out.push({ file, text });
    for (const [, name] of text.matchAll(/\bnpm run (?:-\S+ )*([\w:-]+)/g)) if (Object.hasOwn(npm, name) && once(`npm run ${name}`)) add("package.json", npm[name]);
    for (const f of namedShells(text)) if (STEP_SHELLS.includes(f) && once(f)) add(f, textOf(f));
  };
  add(null, run);
  return out;
}

/// The logical lines of every script of a step, trimmed: what a rule that searches a step's lines
/// for a text reads, where the order between two scripts says nothing.
export const stepLines = (s, textOf = read) => stepScripts(s.run, textOf).flatMap(({ text }) => logicalLines(text).map((l) => l.trim()));

/// Asserts that a rule refuses `line` wherever a step can hold it: in its `run:`, and in each file of
/// STEP_SHELLS. `problemsOf(step, textOf)` is the rule, which finds nothing in those files as they
/// are, and in each place with the line one refusal or more, all `refusal`.
export function refusedWherever(problemsOf, line, refusal) {
  const places = [["a step's run:", line, read]];
  for (const f of STEP_SHELLS) {
    assert.deepEqual(problemsOf({ run: `bash ${f}` }, read), [], `${f} as it is`);
    places.push([f, `bash ${f}`, (g) => (g === f ? `${read(f)}\n${line}\n` : read(g))]);
  }
  for (const [where, run, textOf] of places) {
    const found = problemsOf({ run }, textOf);
    assert.ok(found.length > 0 && found.every((p) => refusal.test(p)), `${line}, in ${where}: the rule says ${JSON.stringify(found)}, not ${refusal}`);
  }
}

/// The texts a job's scripts read: every env value (the workflow's, the job's, each step's), and
/// every script of each step (stepScripts).
export function scriptTexts(doc, job, textOf = read) {
  const texts = [];
  const envs = [doc.env, job.env, ...steps(job).map((s) => s.env)].filter(Boolean);
  for (const env of envs) texts.push(...Object.values(env).map(String));
  for (const s of steps(job)) for (const { file, text } of stepScripts(s.run, textOf)) texts.push(text, ...(file === "package.json" ? [file] : []));
  return texts;
}

/// The tracked files the texts name: a file, every file under a directory, every file a glob
/// matches, and, for a script, every file it imports, recursively. A word in other capitals names
/// the file too, as in namedShells. Only a line that is a comment whole is left out, as there.
export function repoPaths(texts) {
  const files = tracked();
  const folded = new Map([...files].map((f) => [foldCase(f), f]));
  const under = (dir) => [...folded].filter(([k]) => k.startsWith(`${foldCase(dir)}/`)).map(([, f]) => f);
  const out = new Set();
  // A file a script names is read for imports when it is a module by its name; a file a module
  // imports is read whatever its name, so that the closure misses no module of another kind (the
  // re-check of da58409: a `.cts` imported by a module of a secret job was never read).
  const addScript = (file, imported = false) => {
    if (out.has(file)) return;
    out.add(file);
    if (!imported && !JS_MODULE.test(file)) return;
    // Read from its syntax tree, so that no spacing, comment or misread `/` hides an import from
    // the closure (the review of b2be87b: `import"../../docs/leak2.mjs"` was past the regular
    // expression before; the T3 hunt, finding 1). A module that does not parse is refused.
    for (const { v } of jsImports(readModule(file, moduleSource(file)).ast).specifiers.filter((s) => /^\.{1,2}\//.test(s.v))) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), v));
      if (files.has(target)) addScript(target, true);
    }
  };
  for (const text of texts) {
    const code = text
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    for (let token of code.split(/[\s;|&()<>"'`=,{}]+/)) {
      token = token.replace(/^\.\//, "").replace(/\/+$/, "");
      if (token === "" || token.includes("$") || token.startsWith("-") || token.startsWith("/")) continue;
      if (token.includes("*")) {
        // A glob names paths only with a directory in it: a bare `*)` is a shell case's default.
        if (!/[\w.-]\//.test(token)) continue;
        const re = globToRegExp(foldCase(token));
        for (const [k, f] of folded) if (re.test(k)) addScript(f);
      } else if (folded.has(foldCase(token))) addScript(folded.get(foldCase(token)));
      else for (const f of under(token)) addScript(f);
    }
  }
  return out;
}

/// The options of node that take the next word as their value.
const NODE_VALUE_OPTIONS = new Set(["--import", "-r", "--require", "--loader", "--experimental-loader", "--input-type", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--conditions", "-C"]);
/// The options of node whose value is code, not a script.
const NODE_EVAL_OPTIONS = new Set(["-e", "--eval", "-p", "--print"]);
/// The words that end a command: an operator, or a redirection.
const OPERATOR = /^(\||;|&&|\|\||\)|\$\(|\(|[0-9]*>>?|[0-9]*>&[0-9]+|<|&)$/;

/// The words of a logical line of a script, each with its quotes taken off: split at blanks
/// outside quotes, and at the shell's operators that start or end a command (`|`, `;`, `&&`,
/// `||`, `&`, `$(`, `(`, `)`), which stand as words of their own, so that a quoted string is
/// one word, a path inside it none. A reading aid for where node starts what, not a parser of the
/// shell: a backslash escapes the next character, and nothing else is expanded.
export function shellWords(line) {
  const words = [];
  let word = null;
  let quote = null;
  const text = String(line);
  const end = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && i + 1 < text.length) word = (word ?? "") + text[++i];
    else if (c === " " || c === "\t") end();
    else if (c === "$" && text[i + 1] === "(") {
      end();
      words.push("$(");
      i++;
    } else if ((c === "|" || c === "&") && text[i + 1] === c) {
      end();
      words.push(c + c);
      i++;
    } else if ("|;()&".includes(c)) {
      end();
      words.push(c);
    } else word = (word ?? "") + c;
  }
  end();
  return words;
}

/// Each start of node in a logical line: the words of its environment (the `NAME=value` words
/// right before it), its options, the script it runs, the first word after its options, or null
/// where it runs code from its options (`-e`, `-p`) or nothing, and the script's arguments, up to
/// the command's end. A start is a word that is `node` or ends in `/bin/node`. Each word is as
/// written, its quotes taken off, variables and all.
export function nodeStarts(line) {
  const words = shellWords(line);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (!(words[i] === "node" || words[i].endsWith("/bin/node"))) continue;
    const env = [];
    for (let j = i - 1; j >= 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j]); j--) env.unshift(words[j]);
    const options = [];
    let k = i + 1;
    let evaluated = false;
    while (k < words.length && words[k].startsWith("-") && !OPERATOR.test(words[k])) {
      if (NODE_EVAL_OPTIONS.has(words[k])) evaluated = true;
      if (NODE_VALUE_OPTIONS.has(words[k]) || NODE_EVAL_OPTIONS.has(words[k])) {
        options.push(words[k], words[k + 1] ?? "");
        k += 2;
      } else options.push(words[k++]);
    }
    const script = evaluated || k >= words.length || OPERATOR.test(words[k]) ? null : words[k];
    let end = k + 1;
    while (script !== null && end < words.length && !OPERATOR.test(words[end])) end++;
    out.push({ binary: words[i], env, options, script, args: script === null ? [] : words.slice(k + 1, end) });
  }
  return out;
}
