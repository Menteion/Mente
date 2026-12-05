// The floor of work for "Mutants in the diff" (.github/workflows/mutants.yml; X6 of the guard
// audit): when a pull request changes code where cargo-mutants finds mutants, the run must test
// them, every one. The expected set here is independent of cargo-mutants' own diff filter: it takes
// every mutant cargo-mutants lists for the whole tree, under the BASE's .cargo/mutants.toml so that
// a pull request cannot exclude what it changes, and keeps those whose span holds a line the diff
// adds, and every mutant of each function that encloses a deleted line, which the job runs too
// (`deleted`). Each name of that set must be in the run's lists, or the floor fails (`missing`). A
// diff that changes only tests, comments or files outside the compiler holds no such mutant. An
// exclusion added to .cargo/mutants.toml therefore lands in a pull request of its own, before the
// change to the function it excludes.
//
//   node .github/scripts/mutants-floor.mjs expected <pr.diff> <base-all.json>
//   node .github/scripts/mutants-floor.mjs deleted <pr.diff> <all.json> <diff.json>
//   node .github/scripts/mutants-floor.mjs missing <pr.diff> <base-all.json> <diff.json> <deleted.json>
//   node .github/scripts/mutants-floor.mjs count <list.json>
//
// <all.json> is `cargo mutants --list --json` over the whole tree, <base-all.json> the same under
// the base's settings, <diff.json> cargo-mutants' list for the diff, <deleted.json> its list for
// the `deleted` regexes. `expected` prints how many mutants the diff must have tested; `deleted`
// prints, one a line, an anchored regex for each mutant around a deletion that <diff.json> leaves
// out, for `cargo mutants --re`; `missing` prints, one a line, each expected name neither list
// holds; `count` prints how many mutants a list holds: cargo-mutants prints nothing at all when a
// diff matches no mutant, which counts as 0. A list it cannot read fails, so that a change in
// cargo-mutants' output never reads as "no mutant".
//
//   node .github/scripts/mutants-floor.mjs plan <diff.json> <deleted.json> <seconds> <dir>
//   node .github/scripts/mutants-floor.mjs assigned <shard.json> <list.json | mutants.out>
//
// `plan` deals the run's mutants, those of <diff.json> and those of <deleted.json> it does not
// hold, to as many shards as <seconds>, the time the tests took once without a mutant, needs
// (planShards); it writes each shard's names and exact regexes into <dir>, and prints the plan's
// outputs for the workflow. `assigned` prints each name a shard was dealt that a list cargo-mutants
// made for it, or its run's outcomes, hold other than as often, and each they hold that it was
// not dealt.
//
//   node .github/scripts/mutants-floor.mjs tree
//   node .github/scripts/mutants-floor.mjs evidence <mutants.out>...
//
// `tree` prints each place where code of the tree judged, the working directory, reads its own
// source, where it stands or the environment as it compiles: by its tokens (`treeReads`), and by
// rustc's own record of the files and variables each crate read, every dep-info file under
// DEP_INFO_DIR, the build of the tree without a mutant (`depInfoReads`); a build that left none
// fails. It runs in its own step, right after that build and right before the mutants' run, which
// rebuilds into the same directory. `evidence` prints each mutant whose outcome its log does not
// show, reading each log by the sections cargo-mutants writes (`mutantLog`), never its quoted diff:
// caught without nextest's exit for a failed run, a failed test and nextest's own line, before the
// tests start, that it hands them to the sandbox; unviable without a failed build with an error of
// the compiler, read from rustc's JSON diagnostics in the build's output, whose code is another
// than a constant's evaluation. What they stop, and
// what they do not: they catch a test tool that is missing or broken, and a stub
// left in its place that exits at once. They do not stop code of the change that sets out to
// defeat it, which runs with the job's rights: a stub that prints a failing test and exits as
// nextest does, logs or outcomes rewritten after the run, or this script rewritten before it runs.
// Against that, the mutation runs' tests run in a sandbox, on Linux, where every mutation run is:
// cargo-mutants and nextest write the outcomes and the logs outside it, where no test can
// (.github/scripts/test-sandbox.sh; docs/design-review.md, untrusted-test-isolation).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listedMembers } from "./build-time-code.mjs";

/// What a unified diff changes, by the new file's line numbers: the lines each file gains, and the
/// lines next to each deleted line (`deletions`), where cargo-mutants' `affected_lines` marks the line
/// before and the line after.
export function parseDiff(diff) {
  const added = new Map();
  const deletions = new Map();
  const add = (map, file, line) => {
    if (!map.has(file)) map.set(file, new Set());
    map.get(file).add(line);
  };
  let file = null;
  let hunk = null;
  const closeHunk = () => {
    if (hunk && file && hunk.points.length > 0) {
      for (const p of hunk.points) add(deletions, file, p);
    }
    hunk = null;
  };
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      closeHunk();
      file = null;
      continue;
    }
    // A file git wrote as binary has no lines here, so its mutants would count for none: the job
    // reads the diff with --text, and a diff that still holds one is refused, not read as empty.
    if (/^Binary files .* differ$/.test(text) || text === "GIT binary patch") {
      throw new Error(`the diff holds a file git wrote as binary (${text}), whose changed lines the floor cannot count: read it with git diff --text --no-ext-diff --no-textconv`);
    }
    if (!hunk) {
      // A path git quotes, for a character outside plain ASCII or a quote, would be read as no
      // file and its lines counted for none: refused, as a binary file is.
      if (/^(\+\+\+|---) "/.test(text)) throw new Error(`the diff names a file git quoted (${text}), whose changed lines the floor would not count: git quotes a path only for a quote, a backslash or a control character, which no file may hold`);
      const target = /^\+\+\+ (?:b\/(.+)|\/dev\/null)$/.exec(text);
      if (target) {
        // git ends a path that holds a space with a tab.
        file = target[1]?.replace(/\t$/, "") ?? null;
        continue;
      }
      if (text.startsWith("--- ")) continue;
    }
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) {
      closeHunk();
      hunk = { line: Number(header[1]), inserts: 0, points: [], prevRemoved: false };
      continue;
    }
    if (!hunk || !file) continue;
    const kind = text[0];
    if (kind === "+" || kind === " ") {
      if (hunk.prevRemoved) {
        hunk.points.push(hunk.line);
        hunk.prevRemoved = false;
      }
      if (kind === "+") {
        hunk.inserts++;
        add(added, file, hunk.line);
      }
      hunk.line++;
    } else if (kind === "-") {
      hunk.prevRemoved = true;
      if (hunk.line > 1) hunk.points.push(hunk.line - 1);
    } else if (kind !== "\\") {
      closeHunk();
    }
  }
  closeHunk();
  return { added, deletions };
}

function checkMutant(m, k) {
  const start = m?.span?.start?.line;
  const end = m?.span?.end?.line;
  if (typeof m?.file !== "string" || typeof m?.name !== "string" || !Number.isInteger(start) || !Number.isInteger(end)) {
    throw new Error(`mutant ${k} has no file, name and span this script reads: ${JSON.stringify(m).slice(0, 200)}`);
  }
  // A function named without its span means cargo-mutants' output changed, not a mutant outside
  // any function, which has no function at all.
  const f = m.function;
  if (f !== null && f !== undefined && (!Number.isInteger(f.span?.start?.line) || !Number.isInteger(f.span?.end?.line))) {
    throw new Error(`mutant ${JSON.stringify(m.name)} names a function without its span: cargo-mutants' output changed`);
  }
}

const holds = (span, lines) => [...lines].some((l) => l >= span.start.line && l <= span.end.line);

const inFunction = (m) => Number.isInteger(m.function?.span?.start?.line) && Number.isInteger(m.function?.span?.end?.line);

/// What a deleted line takes in with a mutant: its whole function, by a key for it, or, for a
/// mutant outside any function (a constant's initializer, say), the mutant alone, by its span. None
/// is dropped: each is weighed by one span or the other.
function deletionKey(m) {
  if (!inFunction(m)) return `mutant\n${m.name}`;
  const f = m.function;
  return `${m.file}\n${f.function_name}\n${f.span.start.line}\n${f.span.end.line}`;
}

/// The mutants whose span holds a line the diff adds.
export function touched(mutants, added) {
  if (!Array.isArray(mutants)) throw new Error("the mutants list is not a JSON array");
  return mutants.filter((m, k) => {
    checkMutant(m, k);
    const lines = added.get(m.file.replace(/\\/g, "/"));
    return lines ? holds(m.span, lines) : false;
  });
}

/// The mutants of every function that encloses a deleted line.
export function enclosingDeleted(mutants, deletions) {
  if (!Array.isArray(mutants)) throw new Error("the mutants list is not a JSON array");
  const keys = new Set();
  for (const [k, m] of mutants.entries()) {
    checkMutant(m, k);
    const points = deletions.get(m.file.replace(/\\/g, "/"));
    if (!points) continue;
    if (holds(inFunction(m) ? m.function.span : m.span, points)) keys.add(deletionKey(m));
  }
  return mutants.filter((m) => deletions.has(m.file.replace(/\\/g, "/")) && keys.has(deletionKey(m)));
}

/// How many mutants a pull request's run must test: those whose span holds an added line, and
/// those of a function that encloses a deleted line.
export function expected(mutants, diff) {
  const { added, deletions } = parseDiff(diff);
  const names = new Set([...touched(mutants, added), ...enclosingDeleted(mutants, deletions)].map((m) => m.name));
  return names.size;
}

/// A regex that matches exactly one name, in the syntax of Rust's regex crate.
export function exactRegex(name) {
  return `^${name.replace(/[\\.+*?()|[\]{}^$#&\-~]/g, "\\$&")}$`;
}

/// Each name the base's settings expect that neither of the run's lists holds.
export function missing(baseMutants, diff, inDiff, deleted) {
  const ran = new Set([...inDiff, ...deleted].map((m) => m.name));
  const { added, deletions } = parseDiff(diff);
  const want = new Set([...touched(baseMutants, added), ...enclosingDeleted(baseMutants, deletions)].map((m) => m.name));
  return [...want].filter((n) => !ran.has(n)).sort();
}

/// The mutants of functions enclosing a deleted line that cargo-mutants' list for the diff
/// leaves out, as regexes for `--re`.
export function deletedRegexes(mutants, diff, inDiff) {
  const listed = new Set(inDiff.map((m) => m.name));
  const { deletions } = parseDiff(diff);
  return [...new Set(enclosingDeleted(mutants, deletions).map((m) => m.name))].filter((n) => !listed.has(n)).map(exactRegex);
}

/// The mutants of a `--list --json` output; an empty output is no mutant.
export function readList(text) {
  if (text.trim() === "") return [];
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error("the mutants list is not a JSON array");
  list.forEach(checkMutant);
  return list;
}

// ------------------------------------------------------------------------- the plan of the shards

/// The most shards a run takes (the Manager, 2026-11-17): beyond sixteen, PR 158's slowest shard
/// gained at most six minutes, and each shard costs about seven runner-minutes of setup out of the
/// organisation's twenty concurrent jobs.
export const MAX_SHARDS = 16;
/// The time the plan gives one shard's mutants, in minutes: half the six hours GitHub allows a job,
/// so that a shard's setup and the estimate's error stay well inside the limit (the Manager,
/// 2026-11-22: a shard of PR 191, one of four, was cancelled at six hours with 184 mutants tested).
export const SHARD_MINUTES = 180;
/// The time a mutant's own build may take, beside its tests, in seconds: PR 191's 795 mutants built
/// in 2 s at the median and 7 s at the most, each rebuilding only what its change reaches.
export const BUILD_SECONDS = 30;
/// The reasons a plan gives: shards made, nothing to mutate, or more time than MAX_SHARDS shards of
/// SHARD_MINUTES hold, which fails "Mutants in the diff" with that reason rather than a shard at
/// GitHub's limit.
export const PLAN_REASONS = ["sharded", "no-mutants", "too-large"];

/// The run's mutants: cargo-mutants' list for the diff, then each mutant around a deleted line
/// that list does not hold, in cargo-mutants' order.
export function runList(inDiff, deleted) {
  const listed = new Set(inDiff.map((m) => m.name));
  return [...inDiff, ...deleted.filter((m) => !listed.has(m.name))];
}

/// How two lists of names differ, each name counted as often as it stands, since cargo-mutants does
/// not promise its names unique: one message a name, none when they hold the same.
export function nameProblems(assigned, ran) {
  const count = new Map();
  for (const n of assigned) count.set(n, (count.get(n) ?? 0) + 1);
  for (const n of ran) count.set(n, (count.get(n) ?? 0) - 1);
  return [...count]
    .filter(([, c]) => c !== 0)
    .map(([n, c]) => (c > 0 ? `${n}: dealt ${c} more time(s) than it ran` : `${n}: ran ${-c} more time(s) than it was dealt`))
    .sort();
}

/// The shards of a run, sized from the baseline. `seconds`, the time every test took once without a
/// mutant, built beforehand, with BUILD_SECONDS for its build, stands for each mutant: the time of
/// one that no test catches, which runs every test, as the baseline did, and fails the run; one a
/// test catches stops at that test, and an unviable one at its build. The run takes as many shards
/// as that estimate needs at SHARD_MINUTES each, and none above MAX_SHARDS, nor more than it has
/// names: the plan then refuses it, since one name's mutants alone would outlast a shard's time
/// and a shard would stand empty (the review of 560ccd9). The mutants are dealt round-robin in the list's order, all
/// of one name to one shard, since a shard runs its share by an exact regex of each name: a slice
/// of a list ordered by file put the slowest files in one shard (PR 158's run 43865236938: 226
/// minutes against 40; PR 191's run 44959802577: 353 against 162).
export function planShards(mutants, seconds) {
  if (!Number.isInteger(seconds) || seconds <= 0) throw new Error(`the baseline's time is no whole number of seconds above 0: ${seconds}`);
  if (mutants.length === 0) return { reason: "no-mutants", needed: 0, shards: [] };
  const needed = Math.ceil((mutants.length * (seconds + BUILD_SECONDS)) / (SHARD_MINUTES * 60));
  if (needed > MAX_SHARDS) return { reason: "too-large", needed, shards: [] };
  const byName = new Map();
  for (const m of mutants) byName.set(m.name, [...(byName.get(m.name) ?? []), m]);
  if (needed > byName.size) return { reason: "too-large", needed, shards: [] };
  const shards = Array.from({ length: needed }, () => []);
  [...byName.values()].forEach((group, k) => shards[k % needed].push(...group));
  // Every mutant of the run lies in exactly one shard.
  const problems = nameProblems(
    mutants.map((m) => m.name),
    shards.flat().map((m) => m.name),
  );
  if (problems.length > 0) throw new Error(`the shards do not hold the run's mutants, each once: ${problems.join("; ")}`);
  return { reason: "sharded", needed, shards };
}

/// The names of the mutants a cargo-mutants run tested, from its outcomes.
function testedNames(outcomes) {
  if (!Array.isArray(outcomes?.outcomes)) throw new Error("the outcomes hold no list of outcomes");
  return outcomes.outcomes
    .filter((o) => o.scenario !== "Baseline")
    .map((o) => {
      const name = o.scenario?.Mutant?.name;
      if (typeof name !== "string") throw new Error(`an outcome names no mutant: ${JSON.stringify(o.scenario).slice(0, 200)}`);
      return name;
    });
}

/// The names a shard was dealt, from its file: a JSON array of strings.
function dealtNames(text) {
  const names = JSON.parse(text);
  if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) throw new Error("a shard's file is no JSON array of names");
  return names;
}

/// Whether a line, its colours stripped, is nextest's own for a test that failed, as nextest writes
/// it in a mutant's Test section: its status, FAIL, a timeout, a leak that fails, or a signal or an
/// abort, right-aligned in twelve columns from column 0, then the test's time and, as nextest 0.9
/// writes it, its place in the run (the logs of the full run 47546669805: `        FAIL [   0.018s]
/// (  5/891) mente-ast tests::x`).
export function failedTestLine(line) {
  const status = line.slice(0, 12);
  return /^ *(FAIL|TIMEOUT|LEAK-FAIL|SIG[A-Z]+|ABORT)$/.test(status) && /^ \[ *\d+\.\d{3}s\] (?:\( *\d+\/\d+\) )?\S/.test(line.slice(12));
}

/// The sandbox's one program, as setup installs it and test-sandbox.sh names it cargo's runner,
/// `test-sandbox run` (.github/scripts/test-sandbox.rs). The policy holds the script, the program
/// and this to the one path.
export const SANDBOX_PROGRAM = "/opt/mente-test-sandbox/test-sandbox";
/// What nextest prints before a run whose test executables it hands to the sandbox
/// (.github/scripts/test-sandbox.sh): its own line, for each mutant, in that mutant's Test section,
/// naming that program exactly. The count of sandboxed commands at the step's end cannot tell one
/// mutant's tests from another's. A test's own output lands in the same section, so the line counts
/// only where nextest alone writes: before its line that starts the tests, and so before any failed
/// test.
/// It stands at column 0, as nextest writes it.
const SANDBOX_RUNNER = new RegExp(`^info: (?:for the \\w+ platform, )?using target runner \`${SANDBOX_PROGRAM.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} run\` defined by `);
/// nextest's line that starts the tests, after which a test's output may appear: its status
/// right-aligned in twelve columns from column 0.
const TESTS_START = /^ {4}Starting \d+ tests? across \d+ binar(?:y|ies)\b/;

/// What a Test section shows of nextest's own lines, each read whole by its shape: the index of the
/// line naming the sandbox as the runner, of the first line that starts the tests, and of the first
/// line of a failed test after it, each -1 where there is none. Before the line that starts the
/// tests only cargo and nextest write, so the runner's line counts only there. Both echo text of
/// their configuration raw, line feeds and all, cargo a manifest's keys and values, nextest its own
/// keys, so that text the change chose could stand there as a line of nextest's. `treeReads` holds
/// every TOML key bare and no string of a manifest with a line break, so no such echo starts a line
/// (the first review of 37871d9, L1; the Fable pass over d12e0457). Held by review only: an echo of
/// a value of nextest's configuration, whose filters may span lines, none known. A test's own output,
/// which nextest prints after it indented by four columns, can still spell a failed test's line;
/// nextest's exit for a failed run, which the floor requires beside it, needs a test that failed.
export function nextestLines(section) {
  const lines = String(section).split("\n");
  const start = lines.findIndex((l) => TESTS_START.test(l));
  const runner = lines.findIndex((l, k) => (start < 0 || k < start) && SANDBOX_RUNNER.test(l));
  const failed = start < 0 ? -1 : lines.findIndex((l, k) => k > start && failedTestLine(l));
  return { runner, start, failed };
}

/// A command as cargo-mutants writes it into a log before the command's output: its arguments joined
/// by a space, each tab, line feed and carriage return written as its escape, and each space,
/// backslash and quote after a backslash (`quote_argv`, src/process.rs of the pinned revision).
/// An empty argument leaves its separating space here, where cargo-mutants writes nothing for it,
/// so a command with one fails closed: its log does not parse and its mutant counts for nothing
/// (the first review of 37871d9, B3). No command the Mutants jobs run has one.
export function quoteArgv(argv) {
  return argv
    .map((a) =>
      [...a]
        .map((c) => ({ "\t": "\\t", "\n": "\\n", "\r": "\\r", " ": "\\ ", "\\": "\\\\", "'": "\\'", '"': '\\"' })[c] ?? c)
        .join(""),
    )
    .join(" ");
}

/// A process's end as cargo-mutants writes it into a log after the process's output, `{status:?}` of
/// its `Exit`, from the form outcomes.json gives it: `Success`, `Failure(n)`, `Timeout`,
/// `Signalled(n)` or `Other`; null for any other form.
export function exitText(status) {
  if (["Success", "Timeout", "Other"].includes(status)) return status;
  const [kind, ...more] = Object.keys(status ?? {});
  if (more.length === 0 && ["Failure", "Signalled"].includes(kind) && Number.isInteger(status[kind])) return `${kind}(${status[kind]})`;
  return null;
}

/// A mutant's log read by the grammar cargo-mutants writes it in, rebuilt from the outcome, never
/// by a pattern over the whole text: `{ phases }`, each `{ phase, body }`, the output of that phase's
/// command alone; or `{ refused }`, why the log is not as cargo-mutants writes one. At the pinned
/// revision every line of its own is `"\n*** " message "\n"` (`ScenarioOutput::message`,
/// src/output.rs): the mutant's name; `mutation diff:` and the diff, the same text it writes to the
/// outcome's diff_path (`write_diff`); and, for each phase in turn, the command (`quoteArgv`) before
/// its output and `result: ` its end (`exitText`) after it (src/process.rs). So the quoted diff is
/// skipped by its length, read from its own file, and no text inside it is read as a tool's, as a
/// comment or a string beside a mutated line could be written to look like one (the blind trial
/// review of 2026-12-05). A middle phase's output ends at the first end of its own followed by the
/// next phase's command; the last phase's runs to the log's end, which must be its own end. A tool
/// that echoed those marks into a phase's output could end it early: cargo echoes a manifest's keys
/// and values raw, and nextest its configuration's keys, and `treeReads` holds every TOML key bare
/// and no string of a manifest with a line break (the first review of 37871d9, L1; the Fable pass
/// over d12e0457); rustc's own output, which `global_asm!` could spell, is held by the workspace's
/// `unsafe_code = "forbid"`. `read` reads a file of the run by the path the outcome names.
export function mutantLog(o, read) {
  const name = o.scenario?.Mutant?.name;
  let log;
  let diff;
  try {
    log = String(read(o.log_path));
    diff = String(read(o.diff_path));
  } catch (e) {
    return { refused: `its log or its diff cannot be read: ${e.message}` };
  }
  const head = `\n*** ${name}\n\n*** mutation diff:\n${diff}\n`;
  if (typeof o.diff_path !== "string" || !log.startsWith(head)) return { refused: "its log does not start with its name and its diff, as cargo-mutants writes them" };
  const phases = o.phase_results ?? [];
  const marks = [];
  for (const r of phases) {
    const end = exitText(r?.process_status);
    if (!Array.isArray(r?.argv) || r.argv.some((a) => typeof a !== "string") || end === null) return { refused: `its ${r?.phase} phase names no command and end the floor reads` };
    marks.push({ phase: r.phase, open: `\n*** ${quoteArgv(r.argv)}\n`, close: `\n*** result: ${end}\n` });
  }
  if (marks.length === 0) return { refused: "it ran no phase" };
  const out = [];
  let at = head.length;
  for (const [k, m] of marks.entries()) {
    if (!log.startsWith(m.open, at)) return { refused: `its log does not hold its ${m.phase} phase's command where cargo-mutants writes it` };
    const from = at + m.open.length;
    let to;
    if (k + 1 < marks.length) {
      to = log.indexOf(`${m.close}${marks[k + 1].open}`, from);
      if (to < 0) return { refused: `its log does not end its ${m.phase} phase as cargo-mutants does` };
    } else {
      to = log.length - m.close.length;
      if (to < from || !log.endsWith(m.close)) return { refused: `its log does not end with its ${m.phase} phase's end as cargo-mutants writes it` };
    }
    out.push({ phase: m.phase, body: log.slice(from, to) });
    at = to + m.close.length;
  }
  return { phases: out };
}

/// Each error rustc reported in a build's output, from the JSON diagnostics cargo forwards there
/// (each run of mutants passes `--cargo-arg=--cargo-message-format=json`, which the policy requires):
/// one `compiler-message` line each, at the level `error`, as rustc structures it, never its
/// rendering for people, with its code or null. rustc's summary, "aborting due to ...", has none, so
/// it makes no mutant count.
/// A message counts only where cargo writes one: as the whole line from column 0, one JSON object
/// that parses whole, so that text the change chose after cargo's own on a line, such as the key in
/// `warning: unused manifest key: <key>`, cannot hold one. cargo echoes a manifest's keys and
/// values raw, line feeds and all (`warning: invalid feature` for a required feature), so a quoted
/// key or a value with a line break could still start a line of its own with one: `treeReads`
/// holds every TOML key bare and no string of a manifest with a line break, so no echo of a
/// manifest's text starts a line (the first review of 37871d9, L1, and the Fable pass over
/// d12e0457, each with cargo 1.97.1). cargo-mutants writes a build's stdout and
/// stderr into one log, and cargo writes its status word to stderr apart from the rest of its line,
/// so a message may follow that word alone, right-aligned in twelve columns (the review of 47f423d:
/// `   Compiling{"reason":"compiler-message",...}`); nothing else may stand before it. A message that
/// does not parse whole is no error: an error counts only as rustc wrote it. `evidence` gives it the
/// Build phase's output alone (`mutantLog`), its colours stripped.
export function compilerErrors(log) {
  const out = [];
  const OPEN = '{"reason":"compiler-message"';
  for (const line of String(log).split("\n")) {
    const at = line.startsWith(OPEN) ? 0 : /^ *[A-Z][a-z]+$/.test(line.slice(0, 12)) && line.startsWith(OPEN, 12) ? 12 : -1;
    if (at < 0) continue;
    let m;
    try {
      m = JSON.parse(line.slice(at)).message;
    } catch {
      continue;
    }
    if (m?.level !== "error") continue;
    const code = typeof m.code?.code === "string" ? m.code.code : null;
    out.push({ code, text: `error${code ? `[${code}]` : ""}: ${m.message}` });
  }
  return out;
}

/// rustc's code for an error in evaluating a constant. Every way code reads its own source, where it
/// stands or the environment takes effect as it compiles through evaluation, so a mutant whose build
/// fails only there, or only by errors with no code (`compile_error!`, which a macro arm that matches
/// the mutated tokens would expand to), is no evidence that the mutation broke the build.
export const CONSTANT_EVALUATION = "E0080";

/// Why a run's outcomes do not show the work they claim, one message a mutant. Each log is read by
/// its sections (`mutantLog`), and a log that is not as cargo-mutants writes one shows nothing. A
/// mutant counts as caught only when its tests ran in the sandbox and one failed: nextest exiting 100,
/// with a failing test in its Test section after nextest's line there that names the sandbox as its
/// runner. It counts as unviable only when its build failed with an error of the compiler, in its
/// Build section, whose code is another than CONSTANT_EVALUATION; one whose errors are all that, or
/// carry no code, stands as not tested. The tree without a mutant built: the step before the mutants
/// runs its tests, and the job stops where it fails. No error is placed against the mutant's change:
/// every rule that placed one guessed the mutation's effect from rustc's columns, and each was wrong
/// once (the reviews of 41a54b6, 47f423d, 75e5eeb and da58409, and the run of #234 at 58ac59b, which
/// refused `budget * GRACE` over two `Duration`s for an error at `GRACE`). What a fake still has, held
/// by review only: a value a constant computes from its own source, position or environment that
/// reaches a type and fails there, a macro arm that matches the mutated tokens and expands to a type
/// error, a line that starts with text the change controls, should cargo print one so, in a Build
/// section, and a test's own output that spells nextest's line for a failed test after the tests
/// started, beside nextest's exit for a failed run, which needs a test that failed. A stub in
/// place of nextest or cargo, which exits at once, would otherwise make every mutant caught or
/// unviable, and the floor count them all as tested. Times cannot tell: a caught mutant's tests took
/// 0.15 s in the runs of #120. `read` reads a file of the run by the path an outcome names.
export function evidence(outcomes, read) {
  const found = [];
  const strip = (text) => String(text).replace(/\x1b\[[0-9;]*m/g, "");
  for (const o of outcomes.outcomes ?? []) {
    const name = o.scenario?.Mutant?.name;
    if (!name || !["CaughtMutant", "Unviable"].includes(o.summary)) continue;
    const phase = (p) => (o.phase_results ?? []).find((r) => r.phase === p);
    const parsed = mutantLog(o, read);
    if (parsed.refused) {
      found.push(`${name}: ${o.summary === "CaughtMutant" ? "caught" : "unviable"}, but ${parsed.refused}`);
      continue;
    }
    const section = (p) => strip(parsed.phases.find((s) => s.phase === p)?.body ?? "");
    if (o.summary === "CaughtMutant") {
      const test = phase("Test");
      const log = section("Test");
      if (test?.process_status?.Failure !== 100) found.push(`${name}: caught, but its tests did not end as nextest ends a failed run (${JSON.stringify(test?.process_status ?? null)})`);
      else {
        const seen = nextestLines(log);
        if (seen.start < 0) found.push(`${name}: caught, but its Test section holds no line of nextest's that starts the tests`);
        else if (seen.failed < 0) found.push(`${name}: caught, but no test failed in its Test section after nextest started the tests`);
        else if (seen.runner < 0) found.push(`${name}: caught, but its Test section does not show nextest handing its tests to the sandbox before they started`);
      }
    } else {
      const build = phase("Build");
      const errors = compilerErrors(section("Build"));
      if (!build || build.process_status === "Success" || phase("Test")) found.push(`${name}: unviable, but its build did not fail`);
      else if (errors.length === 0) found.push(`${name}: unviable, but no error of the compiler is in its Build section, as JSON diagnostics`);
      else if (!errors.some((e) => e.code !== null && e.code !== CONSTANT_EVALUATION)) {
        found.push(`${name}: unviable, but every error of its build is a constant's evaluation (${CONSTANT_EVALUATION}) or has no code, as code that reads its own source, where it stands or the environment fails: it stands as not tested`);
      }
    }
  }
  return found;
}

/// The spaces Rust reads between tokens: ASCII's and Pattern_White_Space beyond it, NEL, the
/// left-to-right and right-to-left marks, and the line and paragraph separators.
const RUST_SPACE = new RegExp(`[\t\n\v\f\r ${String.fromCharCode(0x85, 0x200e, 0x200f, 0x2028, 0x2029)}]`);
const RUST_IDENT = /r#[\p{XID_Start}_]\p{XID_Continue}*|[\p{XID_Start}_]\p{XID_Continue}*/uy;
const RUST_RAW_STRING = /(?:br|cr|r)(#*)"/y;
const RUST_STRING = /[bc]?"/y;
const RUST_NUMBER = /[0-9][0-9A-Za-z_]*/y;
const RUST_PUNCT_PAIRS = new Set(["::", "!=", "==", "=>", "->", "<=", ">=", "..", "&&", "||"]);

/// A Rust source as its tokens, each `{ kind, text, line, start }`, `start` its offset in the text: `ident` (a raw identifier without its
/// `r#`), `str` (a string literal, with its `value` between the quotes and whether it is `raw`),
/// `char`, `number` or `punct`. Comments, nested block comments among them, and spaces are no
/// tokens, so no text in a comment or a string reads as code, and no comment between two tokens
/// parts them. A `'` is a character literal where Rust lexes one (an escape, or one character and
/// its closing quote), and otherwise the start of a lifetime or a label. Lines count from 1 at
/// each line feed, as rustc counts them.
export function rustTokens(text) {
  const out = [];
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  const lines = (from, to) => {
    for (let k = from; k < to; k++) if (text[k] === "\n") line++;
  };
  const push = (kind, from, to, extra = {}) => {
    out.push({ kind, text: text.slice(from, to), line, start: from, ...extra });
    lines(from, to);
    i = to;
  };
  const sticky = (re) => {
    re.lastIndex = i;
    return re.exec(text);
  };
  while (i < n) {
    const c = text[i];
    let m;
    if (RUST_SPACE.test(c)) {
      lines(i, i + 1);
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? n : end;
    } else if (c === "/" && text[i + 1] === "*") {
      const from = i;
      let depth = 0;
      do {
        if (text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      } while (depth > 0 && i < n);
      lines(from, i);
    } else if ((m = sticky(RUST_RAW_STRING))) {
      const close = `"${m[1]}`;
      const end = text.indexOf(close, i + m[0].length);
      const to = end < 0 ? n : end + close.length;
      push("str", i, to, { value: text.slice(i + m[0].length, end < 0 ? n : end), raw: true });
    } else if ((m = sticky(RUST_STRING))) {
      let j = i + m[0].length;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      push("str", i, Math.min(j + 1, n), { value: text.slice(i + m[0].length, Math.min(j, n)), raw: false });
    } else if (c === "'" || (c === "b" && text[i + 1] === "'")) {
      const q = c === "'" ? i : i + 1;
      if (text[q + 1] === "\\") {
        let j = q + 3;
        while (j < n && text[j] !== "'" && text[j] !== "\n") j++;
        push("char", i, Math.min(j + 1, n));
      } else {
        const width = q + 1 < n ? (text.codePointAt(q + 1) > 0xffff ? 2 : 1) : 0;
        if (width > 0 && text[q + 1] !== "\n" && text[q + 1 + width] === "'") push("char", i, q + 2 + width);
        else if (c === "'") push("punct", i, i + 1);
        else push("ident", i, i + 1);
      }
    } else if ((m = sticky(RUST_IDENT))) {
      const to = i + m[0].length;
      out.push({ kind: "ident", text: m[0].startsWith("r#") ? m[0].slice(2) : m[0], line, start: i });
      i = to;
    } else if ((m = sticky(RUST_NUMBER))) {
      push("number", i, i + m[0].length);
    } else {
      const width = text.codePointAt(i) > 0xffff ? 2 : 1;
      push("punct", i, RUST_PUNCT_PAIRS.has(text.slice(i, i + 2)) ? i + 2 : i + width);
    }
  }
  return out;
}

/// The macros by which Rust code reads its own source, or where it stands in it, as it compiles,
/// each with what it reads. A constant over any of them can fail every mutant's build of its file
/// by the file's text, cargo-mutants' marker or a column it moves, and not by the mutation (the
/// review of 41a54b6: `const _: () = assert!(!has_marker(include_str!("g.rs")))`).
export const SOURCE_READERS = new Map([
  ["include", "compiles another file's text into this one"],
  ["include_str", "reads a file's text as it compiles"],
  ["include_bytes", "reads a file's bytes as it compiles"],
  ["file", "names the file it stands in"],
  ["line", "names the line it stands on, which a mutant may move"],
  ["column", "names the column it stands at, which cargo-mutants' marker moves"],
  ["stringify", "turns the tokens it is given, which a mutant changes, into text"],
]);
/// The one other way stable Rust reads where code stands as it compiles: `Location::caller`, a
/// `const fn`, named by its last segment, however its type is named.
const CALLER = "caller";
/// The macros by which Rust code reads a variable of the environment as it compiles. Each may name
/// only one of COMPILE_TIME_VARIABLES, by one plain string literal, so that no variable the mutants'
/// builds alone have reaches the code by its tokens; rustc's dep-info of the baseline's build is the
/// authority behind this (`depInfoReads`), which sees a name a pinned macro or `concat!` spells.
const VARIABLE_READERS = new Set(["env", "option_env"]);

/// The macro definitions the floor allows, a file the code owner holds (.github/CODEOWNERS): one a
/// line, `<file> <macro> <SHA-256 of its definition's text>`, the text from `macro_rules!` through its
/// closing bracket, as the file holds it. Every other definition is refused.
export const ALLOWED_MACROS = ".config/allowed-macros.txt";

/// The entries of ALLOWED_MACROS, each `{ file, name, digest }`; a line that is none fails.
export function allowedMacros(text) {
  const entries = [];
  for (const [n, raw] of String(text).split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^(\S+) ([\p{XID_Start}_][\p{XID_Continue}]*) ([0-9a-f]{64})$/u.exec(line);
    if (!m) throw new Error(`${ALLOWED_MACROS}:${n + 1}: not "<file> <macro> <sha256>": ${raw}`);
    entries.push({ file: m[1], name: m[2], digest: m[3] });
  }
  return entries;
}

/// A bare key of TOML: ASCII letters, digits, `_` and `-`.
export const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/// Whether the escape at `text[k]`, a backslash in a basic string, writes a line feed or a carriage
/// return: `\n`, `\r`, or `\u` or `\U` with the code point of either, in any case.
function escapesABreak(text, k) {
  const e = text[k + 1];
  if (e === "n" || e === "r") return true;
  if (e === "u") return /^0{3}[aAdD]$/.test(text.slice(k + 2, k + 6));
  if (e === "U") return /^0{7}[aAdD]$/.test(text.slice(k + 2, k + 10));
  return false;
}

/// The tokens of a TOML file, each `{ t, v, line }`: `nl`, a line's end; `str`, a string of any of
/// the four forms; `bare`, a run of the characters of a bare key, a number, a date or a word; `p`,
/// one of `[]{}=,.`. Comments are dropped. Anything else throws: a file this does not read is
/// refused, not guessed at. A string's token says whether its value may hold a line feed or a
/// carriage return (`breaks`): one written raw in a multi-line string, a backslash that ends a line
/// included, or by an escape (`escapesABreak`).
function tomlTokens(text) {
  const out = [];
  let line = 1;
  let i = 0;
  const fail = (why) => {
    throw new Error(`line ${line}: ${why}`);
  };
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t") i++;
    else if (c === "\n" || (c === "\r" && text[i + 1] === "\n")) {
      out.push({ t: "nl", line });
      i += c === "\r" ? 2 : 1;
      line++;
    } else if (c === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      const q = text.slice(i, i + 3);
      const at = line;
      let breaks = false;
      i += 3;
      for (;;) {
        if (i >= text.length) {
          line = at;
          fail("a multi-line string with no end");
        }
        if (q === '"""' && text[i] === "\\") {
          // An escape, or a backslash that ends a line, whose raw line feed counts too.
          breaks ||= escapesABreak(text, i) || text[i + 1] === "\n" || text[i + 1] === "\r";
          if (text[i + 1] === "\n") line++;
          i += 2;
        } else if (text.startsWith(q, i)) {
          i += 3;
          // Up to two more quotes belong to the string.
          for (let k = 0; k < 2 && text[i] === q[0]; k++) i++;
          break;
        } else {
          if (text[i] === "\n" || text[i] === "\r") breaks = true;
          if (text[i] === "\n") line++;
          i++;
        }
      }
      out.push({ t: "str", line: at, breaks });
    } else if (c === '"' || c === "'") {
      let breaks = false;
      i++;
      for (;;) {
        if (i >= text.length || text[i] === "\n" || text[i] === "\r") fail("a string with no end on its line");
        if (c === '"' && text[i] === "\\") {
          breaks ||= escapesABreak(text, i);
          i += 2;
        } else if (text[i] === c) {
          i++;
          break;
        } else i++;
      }
      out.push({ t: "str", line, breaks });
    } else if ("[]{}=,.".includes(c)) {
      out.push({ t: "p", v: c, line });
      i++;
    } else {
      const m = /[A-Za-z0-9_\-+:]+/y;
      m.lastIndex = i;
      const r = m.exec(text);
      if (!r) fail(`a character the floor does not read, ${JSON.stringify(c)}`);
      out.push({ t: "bare", v: r[0], line });
      i = m.lastIndex;
    }
  }
  return out;
}

/// Each key of a TOML file that is not bare, one message a key, or the one reason the file is not
/// read: a quoted key, of either quote, at a line's start, in a table's header, after a dot, or in
/// an inline table, and a key with a character a bare key does not hold. cargo echoes a manifest's
/// key raw in its warning for a key it does not use, the key's own line feeds included, and so does
/// nextest for its configuration, so a quoted key can put a line of any shape the change chooses
/// into a build's or a test's output, a diagnostic as JSON from column 0 or a mark of
/// cargo-mutants' own among them (the first review of 37871d9, L1, with cargo 1.97.1). A bare key
/// holds no line feed, no space, no brace and no quote, so no echo of one can. cargo echoes a
/// manifest's values raw too (`warning: invalid feature` for a `required-features` entry, the
/// Fable pass over d12e0457), so in a manifest (`manifest`) every string, key or value, whose value
/// may hold a line feed or a carriage return is refused as well, and no echo of a manifest's text
/// can start a line. Other TOML files may hold such strings, nextest's filters among them; their
/// keys stay bare.
export function tomlKeyProblems(text, { manifest = false } = {}) {
  let toks;
  try {
    toks = tomlTokens(String(text));
  } catch (e) {
    return [`a TOML file the floor does not read: ${e.message}`];
  }
  const found = manifest ? toks.filter((t) => t.t === "str" && t.breaks).map((t) => `line ${t.line}: a string that holds a line break, which cargo can echo raw to start a line of its output`) : [];
  let i = 0;
  const isP = (v) => toks[i]?.t === "p" && toks[i].v === v;
  const skipNl = () => {
    while (toks[i]?.t === "nl") i++;
  };
  const fail = (why) => {
    throw new Error(`line ${toks[Math.min(i, toks.length - 1)]?.line ?? 1}: ${why}`);
  };
  const expect = (v) => {
    if (!isP(v)) fail(`no ${v} where TOML has one`);
    i++;
  };
  const keyPath = (where) => {
    for (;;) {
      const k = toks[i++];
      if (k?.t === "str") found.push(`line ${k.line}: a quoted key ${where}, which a tool can echo raw`);
      else if (k?.t === "bare" && !BARE_KEY.test(k.v)) found.push(`line ${k.line}: the key ${JSON.stringify(k.v)} ${where}, which is not bare`);
      else if (k?.t !== "bare") fail("no key where one stands");
      if (!isP(".")) return;
      i++;
    }
  };
  const value = () => {
    const v = toks[i++];
    if (v?.t === "str") return;
    if (v?.t === "bare") {
      while (isP(".") && toks[i + 1]?.t === "bare") i += 2;
      // A date and a time apart, by one space.
      if (/^\d{4}-\d{2}-\d{2}$/.test(v.v) && toks[i]?.t === "bare" && /^\d{2}:/.test(toks[i].v)) {
        i++;
        while (isP(".") && toks[i + 1]?.t === "bare") i += 2;
      }
      return;
    }
    if (v?.t === "p" && v.v === "[") {
      for (;;) {
        skipNl();
        if (isP("]")) return void i++;
        value();
        skipNl();
        if (isP(",")) i++;
        else return expect("]");
      }
    }
    if (v?.t === "p" && v.v === "{") {
      if (isP("}")) return void i++;
      for (;;) {
        keyPath("in an inline table");
        expect("=");
        value();
        if (isP(",")) i++;
        else return expect("}");
      }
    }
    i--;
    fail("no value where one stands");
  };
  try {
    for (;;) {
      skipNl();
      if (i >= toks.length) break;
      if (isP("[")) {
        i++;
        const many = isP("[");
        if (many) i++;
        keyPath("in a table's header");
        expect("]");
        if (many) expect("]");
      } else {
        keyPath("at a line's start");
        expect("=");
        value();
      }
      if (i < toks.length && toks[i].t !== "nl") fail("more on a line after its key and value");
    }
  } catch (e) {
    return [`a TOML file the floor does not read: ${e.message}`];
  }
  return found;
}

/// What code of the tree judged reads of its own source as it compiles, by its tokens: `found`, one
/// message a finding, each naming the file, the line and the token; and `data`, the files an
/// accepted `include_str!` or `include_bytes!` names, each a path in the tree. `tracked` is the files
/// git tracks, each `{ path, mode }`; `read` reads a tracked file's text; `allowed` is the entries of
/// ALLOWED_MACROS. What this reading refuses:
/// - Every macro definition but those ALLOWED_MACROS pins, each by its file, its name and its text's
///   digest, so that a definition changed by one character is refused until the code owner pins it
///   again; a definition inside a definition, which no pin holds to what it expands to, whatever
///   pins the outer one; and every `macro` of decl_macro, which a stable release refuses anyway. A
///   macro's transcriber can join its caller's tokens to any other, so that a reader's name stands
///   next to no position a rule over tokens could guard (rounds seven and eight of pull request
///   239: `$($t)!*`, `$a $($c)*`, `use join as jj`, `macro_rules! $n`). What an allowed macro may
///   expand to is held by the code owner's review of its pin.
/// - The macros of SOURCE_READERS, invoked by any path or as a raw identifier, and their names, or
///   `caller`, in a `use` item. `include_str!` and `include_bytes!` stay for data: one string
///   literal, with no escape, not absolute, naming a regular file git tracks, by a name that is not a
///   Rust source's (`.rs`, in any case).
/// - `Location::caller`, by any path that ends in it.
/// - `env!` and `option_env!`, by any path or as a raw identifier, unless their one argument is a
///   plain string literal with no escape that names one of COMPILE_TIME_VARIABLES (and, for `env!`,
///   a string literal after it, its message); and either name followed by `as` in a `use` item.
/// - A `#[path]` attribute, alone or under `cfg_attr`, which makes a file of any name a module.
/// - A symbolic link anywhere in the tree, which could give a Rust source another name.
/// - A key that is not bare in any TOML file the tree tracks, a manifest, cargo's or nextest's
///   configuration among them, a string of a manifest, key or value, that holds a line break, and
///   a TOML file this does not read (`tomlKeyProblems`): cargo and nextest echo such text raw into
///   the output the floor reads.
/// - A shebang line, `#!` with anything but Rust's spaces before a `[`, which rustc strips unread
///   (the first review of 8297b48: `#!/x /*` hid what followed from this lexer; the Fable pass over
///   5d26a39: U+00A0 before the `[`), and a frontmatter, which rustc 1.97.1 refuses and a later
///   release may strip.
/// What files rustc read, of any name, and what environment, the baseline's dep-info shows
/// (`depInfoReads`). Held by review only: what an allowed macro expands to, at each change of its
/// pin; and this lexer's agreement with a rustc release that adds syntax, a raise of
/// rust-toolchain.toml landing in a pull request of its own. The lexer reads edition 2021, which
/// .github/scripts/lib/build-time-code.mjs holds every target to.
/// It rests on what other checks hold: no build script and no procedural macro in the workspace,
/// no cargo configuration, a pinned release, and every target of the workspace built from a `.rs`
/// file in edition 2021 (.github/scripts/build-time-code.mjs, the first step of every Mutants job),
/// so no code of the tree runs as it compiles but rustc's own evaluation; a stable release, so no
/// intrinsic that names a location and no decl_macro; the approved crates (dependency-approval),
/// whose own macros and build scripts read nothing of the workspace; and the workspace's
/// `unsafe_code = "forbid"`, which refuses `global_asm!`, whose assembler directives can print to
/// rustc's output raw, the marks of cargo-mutants and nextest's lines among what they could spell
/// (the Fable pass over d12e0457).
export function treeReads(tracked, read, allowed = []) {
  const found = [];
  const data = new Set();
  const modes = new Map(tracked.map((t) => [t.path, t.mode]));
  const pinned = new Map(allowed.map((e) => [`${e.file} ${e.name}`, e.digest]));
  const defined = new Set();
  const leadingSpace = new RegExp(`^${RUST_SPACE.source}*`);
  for (const { path: file, mode } of tracked) {
    if (mode === "120000") {
      found.push(`${file}: a symbolic link, which could give a Rust source a name the floor's reading of its sources does not take for one`);
      continue;
    }
    if (/\.toml$/i.test(file)) {
      let toml;
      try {
        toml = read(file);
      } catch (e) {
        found.push(`${file}: a TOML file the floor cannot read: ${e.message}`);
        continue;
      }
      for (const p of tomlKeyProblems(toml, { manifest: /(?:^|\/)cargo\.toml$/i.test(file) })) found.push(`${file}: ${p}`);
      continue;
    }
    if (!/\.rs$/i.test(file)) continue;
    let text;
    let tokens;
    try {
      text = read(file);
      tokens = rustTokens(text);
    } catch (e) {
      found.push(`${file}: a Rust source the floor cannot read: ${e.message}`);
      continue;
    }
    const refuse = (token, line, why) => found.push(`${file}:${line}: ${token}: ${why}`);
    const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    if (text.startsWith("#!", start) && text.slice(start + 2).replace(leadingSpace, "")[0] !== "[") refuse("#!", 1, "a shebang line, which rustc strips unread, so that this reading and rustc's could part after it");
    const lead = text.slice(start).match(leadingSpace)[0];
    if (text.startsWith("---", start + lead.length)) refuse("---", 1 + (lead.match(/\n/g) ?? []).length, "a frontmatter, which a release of rustc may strip unread, so that this reading and rustc's could part after it");
    const at = (k) => tokens[k] ?? { kind: "end", text: "", line: 0 };
    // The index of the bracket that closes the one at `k`.
    const closing = (k) => {
      const pair = { "(": ")", "[": "]", "{": "}" }[at(k).text];
      let depth = 0;
      let j = k;
      for (; j < tokens.length; j++) {
        if (tokens[j].text === at(k).text) depth++;
        else if (tokens[j].text === pair && --depth === 0) break;
      }
      return j;
    };
    // The last token of the definition being read, so that one inside it is known for one.
    let inside = -1;
    for (let k = 0; k < tokens.length; k++) {
      const x = tokens[k];
      if (x.kind === "ident" && x.text === "macro_rules" && at(k + 1).text === "!") {
        const name = at(k + 2).kind === "ident" ? at(k + 2).text : null;
        let open = k + 2;
        while (open < tokens.length && !["(", "[", "{"].includes(tokens[open].text)) open++;
        const close = closing(open);
        const digest = crypto.createHash("sha256").update(text.slice(x.start, (tokens[close] ?? at(tokens.length - 1)).start + 1)).digest("hex");
        if (k < inside) refuse("macro_rules!", x.line, "a macro defined inside a macro's definition, which no pin of the outer one holds to what it expands to");
        else if (name === null) refuse("macro_rules!", x.line, "a macro whose name its definition does not write, which no pin can name");
        else if (pinned.get(`${file} ${name}`) !== digest) refuse("macro_rules!", x.line, `the macro ${name}, which ${ALLOWED_MACROS} does not pin with its text's digest ${digest}: a macro can join its caller's tokens into a reader of the source, so each is the code owner's to allow`);
        if (name !== null && k >= inside) defined.add(`${file} ${name}`);
        inside = Math.max(inside, close);
      } else if (x.kind === "ident" && x.text === "macro" && at(k + 1).kind === "ident") {
        refuse("macro", x.line, "a macro of decl_macro, which a stable release refuses and no pin allows");
      } else if (x.kind === "ident" && VARIABLE_READERS.has(x.text) && at(k + 1).text === "!") {
        const close = { "(": ")", "[": "]", "{": "}" }[at(k + 2).text];
        const literal = at(k + 3);
        let j = k + 4;
        if (x.text === "env" && at(j).text === "," && at(j + 1).kind === "str") j += 2;
        if (at(j).text === ",") j++;
        const plain = literal.kind === "str" && literal.text.startsWith('"') && !literal.value.includes("\\");
        if (!close || !plain || at(j).text !== close || !COMPILE_TIME_VARIABLES.has(literal.value)) {
          refuse(`${x.text}!`, x.line, "reads a variable of the environment other than one of COMPILE_TIME_VARIABLES by one plain string literal: it could differ between the baseline's build and a mutant's");
        }
      } else if (x.kind === "ident" && SOURCE_READERS.has(x.text) && at(k + 1).text === "!") {
        if (x.text === "include_str" || x.text === "include_bytes") {
          const got = dataFile(tokens, k, file, modes);
          if (got.refused) refuse(`${x.text}!`, x.line, got.refused);
          else data.add(got.data);
        } else refuse(`${x.text}!`, x.line, SOURCE_READERS.get(x.text));
      } else if (x.kind === "ident" && x.text === "use" && at(k - 1).text !== "$" && at(k + 1).text !== "<") {
        for (let j = k + 1; j < tokens.length && tokens[j].text !== ";"; j++) {
          const y = tokens[j];
          if (y.kind === "ident" && (SOURCE_READERS.has(y.text) || y.text === CALLER)) refuse(`use of ${y.text}`, y.line, "a reader of the source under another name");
          else if (y.kind === "ident" && VARIABLE_READERS.has(y.text) && at(j + 1).kind === "ident" && at(j + 1).text === "as") refuse(`use of ${y.text} as`, y.line, "a reader of the environment under another name");
        }
      } else if (x.text === "::" && at(k + 1).kind === "ident" && at(k + 1).text === CALLER) {
        refuse(`::${CALLER}`, x.line, "Location::caller names where it is called, which cargo-mutants' marker moves, in a constant as at run time");
      } else if (x.text === "#" && (at(k + 1).text === "[" || (at(k + 1).text === "!" && at(k + 2).text === "["))) {
        let depth = 0;
        for (let j = at(k + 1).text === "[" ? k + 1 : k + 2; j < tokens.length; j++) {
          const y = tokens[j];
          if (y.text === "[") depth++;
          else if (y.text === "]" && --depth === 0) break;
          else if (y.kind === "ident" && y.text === "path" && at(j + 1).text === "=") refuse("#[path]", y.line, "makes a file of any name a module, whose text a reader of data could then read");
        }
      }
    }
  }
  // Every pin names a macro the tree defines, so that the list holds no entry that allows nothing.
  for (const e of allowed) {
    if (!defined.has(`${e.file} ${e.name}`)) found.push(`${ALLOWED_MACROS}: ${e.file} ${e.name}, which pins no macro the tree defines`);
  }
  return { found, data };
}

/// The findings of `treeReads` alone.
export const sourceReads = (tracked, read, allowed = []) => treeReads(tracked, read, allowed).found;

/// Whether `include_str!` or `include_bytes!` at `tokens[k]`, in `file`, reads data: `{ data }`, the
/// path in the tree it reads, where its one argument is a string literal with no escape, not
/// absolute, which names a regular file git tracks by a name that is not a Rust source's in any
/// case; `{ refused }`, why not, otherwise.
function dataFile(tokens, k, file, modes) {
  const close = { "(": ")", "[": "]", "{": "}" }[tokens[k + 2]?.text];
  const literal = tokens[k + 3];
  const end = tokens[k + 4]?.text === "," ? tokens[k + 5] : tokens[k + 4];
  // A byte or C string rustc refuses here, so it reads nothing.
  if (!close || literal?.kind !== "str" || end?.text !== close) return { refused: "an argument other than one plain string literal, which could name a Rust source" };
  // rustc reads the literal's value, its escapes decoded, and an absolute path from the root: either
  // could name another file than a tracked one of the same spelling here.
  if (literal.value.includes("\\")) return { refused: "a path with a backslash, an escape or a separator, which could spell a Rust source's name" };
  if (literal.value.startsWith("/")) return { refused: `"${literal.value}", a path outside the tree` };
  // A path out of the tree names no tracked file, and is refused below.
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), literal.value));
  if (/\.rs$/i.test(target)) return { refused: `"${literal.value}", a Rust source: a constant over its text can fail every mutant's build by the text, not the mutation` };
  const mode = modes.get(target);
  if (mode !== "100644" && mode !== "100755") return { refused: `"${literal.value}", ${mode === "120000" ? "a symbolic link" : "not a file git tracks"}` };
  return { data: target };
}

/// The variables a crate of the workspace may read as it compiles (`env!`, `option_env!`), the
/// tree's whole use: each is the same for the baseline's build and every mutant's. Any other could
/// differ between them, as cargo-mutants sets INSTA_UPDATE and INSTA_FORCE_PASS for the mutants'
/// builds alone (the first review of 8297b48), and a constant over it would fail every mutant's
/// build, or a test compiled over it every mutant's tests.
export const COMPILE_TIME_VARIABLES = new Set(["CARGO_BIN_EXE_mn", "CARGO_MANIFEST_DIR", "CARGO_PKG_VERSION", "CARGO_TARGET_TMPDIR"]);

/// A dep-info file as rustc writes it: `deps`, every file named on the right of a rule, a space in a
/// path escaped with a backslash and a backslash read as a separator; and `env`, the name of each
/// `# env-dep:` line. A rule's colon is the first one followed by a space or the line's end, so a
/// drive's colon on Windows stays in its path.
export function depInfo(text) {
  const deps = new Set();
  const env = new Set();
  for (const raw of String(text).split(/\r?\n/)) {
    if (raw.startsWith("# env-dep:")) {
      const v = raw.slice("# env-dep:".length);
      env.add(v.includes("=") ? v.slice(0, v.indexOf("=")) : v);
      continue;
    }
    if (raw.startsWith("#") || raw.trim() === "") continue;
    const colon = raw.search(/:(?: |$)/);
    if (colon < 0) throw new Error(`a dep-info line that is no rule: ${raw}`);
    for (const m of raw.slice(colon + 1).matchAll(/(?:\\ |[^ ])+/g)) deps.add(m[0].replace(/\\ /g, " ").replace(/\\/g, "/"));
  }
  return { deps: [...deps], env: [...env] };
}

/// Why rustc's own record of the baseline's build shows a crate of the workspace reading what the
/// floor did not judge: `files`, each dep-info file as `{ name, text }`; `root`, the tree's directory;
/// `tracked` and `data` as `treeReads` gives them. A crate is the workspace's when it read a file git
/// tracks: a crate of crates.io reads its own sources and its build script's output, under the
/// target directory, which may lie in the tree, and no tracked file. Each file it read must be a
/// Rust source git tracks, which `treeReads` read, or a data file an accepted `include_str!` or `include_bytes!` names; each variable it read must be one of
/// COMPILE_TIME_VARIABLES. This sees what rustc read after expansion, whatever spelled it: a target
/// built from a file of any name, and a `#[path]`, an `include!` or a variable reached through a
/// macro. It cannot tell an include of a module's own file from the module, which dep-info lists once,
/// nor see `line!`, `column!`, `file!`, `stringify!` or `Location::caller`, which read no file:
/// `treeReads` refuses those by their tokens. And each member of `members`, the directories the root
/// manifest lists, must be judged: some crate read a file git tracks under it. Otherwise the build the
/// floor read is not the tree's, as a build for another target or profile would leave elsewhere (the
/// Fable pass over 5d26a39), and the rule would pass in silence.
export function depInfoReads(files, { root, tracked, data, members }) {
  const found = [];
  const modes = new Map(tracked.map((t) => [t.path, t.mode]));
  const judged = new Set();
  const inTree = (p) => {
    const rel = path.relative(root, path.resolve(root, p)).split(path.sep).join("/");
    return rel === "" || rel.startsWith("../") || rel === ".." || path.isAbsolute(rel) ? null : rel;
  };
  for (const { name, text } of files) {
    let info;
    try {
      info = depInfo(text);
    } catch (e) {
      found.push(`${name}: ${e.message}`);
      continue;
    }
    if (!info.deps.some((p) => modes.has(inTree(p)))) continue;
    for (const p of info.deps) {
      const rel = inTree(p);
      for (const m of members) if (rel !== null && modes.has(rel) && rel.startsWith(`${m}/`)) judged.add(m);
      if (rel === null) found.push(`${name}: a crate of the workspace read ${p}, outside the tree`);
      else if (/\.rs$/.test(rel) && (modes.get(rel) === "100644" || modes.get(rel) === "100755")) continue;
      else if (!data.has(rel)) found.push(`${name}: a crate of the workspace read ${rel}, which is neither a Rust source git tracks nor a data file an include_str! or include_bytes! names`);
    }
    for (const v of info.env) {
      if (!COMPILE_TIME_VARIABLES.has(v)) found.push(`${name}: a crate of the workspace read the variable ${v} as it compiled, which COMPILE_TIME_VARIABLES does not hold: it could differ between the baseline's build and a mutant's`);
    }
  }
  for (const m of members) if (!judged.has(m)) found.push(`${m}: no dep-info file the floor read names a source of this member of the workspace, so the build it read is not the tree's`);
  return found;
}

/// Where the build of the tree judged leaves its dep-info, from the working directory: cargo's target
/// directory for the dev profile, as every Mutants job builds, with no CARGO_TARGET_DIR. Read here,
/// not named on the job's line, where a path into target/ reads as a run of a built binary to the
/// sandbox's policy (.github/scripts/policy/sandbox.test.mjs).
export const DEP_INFO_DIR = "target/debug";

/// The CLI: returns what it prints. `tracked` gives the files git tracks in the working directory,
/// each `{ path, mode }`, for `tree`: .github/scripts/mutants-floor.mjs runs git for it, and
/// this module starts no process.
export function main(args, { tracked } = {}) {
  const [command, ...files] = args;
  const read = (f) => fs.readFileSync(f, "utf8");
  if (command === "tree" && files.length === 0) {
    // The tree judged: its code's reads by its tokens, then rustc's record of what each crate read
    // in the build of the tree without a mutant. The step that runs this stands right after that
    // build and right before the mutants' run, which rebuilds into the same directory (the policy
    // check "the Mutants floor judges the tree in its own step, between the baseline and the
    // mutants"): read after it, the dep-info would be the last mutant's, which a read inside the
    // code that mutant replaces leaves out (the blind trial review of 2026-12-05).
    if (typeof tracked !== "function") throw new Error("tree needs the files git tracks, which its caller reads");
    const target = DEP_INFO_DIR;
    const tree = tracked();
    const { found, data } = treeReads(tree, read, allowedMacros(read(ALLOWED_MACROS)));
    const depFiles = fs.existsSync(target) ? fs.readdirSync(target, { recursive: true }).map(String).filter((f) => f.endsWith(".d") && fs.statSync(path.join(target, f)).isFile()) : [];
    if (depFiles.length === 0) throw new Error(`no dep-info file under ${target}, which the build of the tree without a mutant writes there`);
    found.push(...depInfoReads(depFiles.map((f) => ({ name: path.join(target, f).split(path.sep).join("/"), text: read(path.join(target, f)) })), { root: path.resolve("."), tracked: tree, data, members: listedMembers(read("Cargo.toml")) }));
    return found.join("\n");
  }
  if (command === "evidence" && files.length > 0) {
    // Each output directory of the run, by its outcomes and logs alone; one cargo-mutants did not
    // write (no deleted lines) holds nothing to check. The tree is judged before the run (`tree`).
    const found = [];
    for (const dir of files) {
      if (!fs.existsSync(`${dir}/outcomes.json`)) continue;
      found.push(...evidence(JSON.parse(read(`${dir}/outcomes.json`)), (file) => read(`${dir}/${file}`)));
    }
    return found.join("\n");
  }
  if (command === "expected" && files.length === 2) {
    const mutants = readList(read(files[1]));
    if (mutants.length === 0) throw new Error("cargo-mutants lists no mutant in the whole tree");
    return String(expected(mutants, read(files[0])));
  }
  if (command === "deleted" && files.length === 3) {
    const mutants = readList(read(files[1]));
    if (mutants.length === 0) throw new Error("cargo-mutants lists no mutant in the whole tree");
    return deletedRegexes(mutants, read(files[0]), readList(read(files[2]))).join("\n");
  }
  if (command === "missing" && files.length === 4) {
    const base = readList(read(files[1]));
    if (base.length === 0) throw new Error("cargo-mutants lists no mutant in the whole tree");
    return missing(base, read(files[0]), readList(read(files[2])), readList(read(files[3]))).join("\n");
  }
  if (command === "count" && files.length === 1) return String(readList(read(files[0])).length);
  if (command === "plan" && files.length === 4) {
    const [diffList, deletedList, seconds, dir] = files;
    if (!/^[1-9][0-9]*$/.test(seconds)) throw new Error(`the baseline's time is no whole number of seconds above 0: '${seconds}'`);
    const run = runList(readList(read(diffList)), readList(read(deletedList)));
    const plan = planShards(run, Number(seconds));
    fs.mkdirSync(dir, { recursive: true });
    for (const [k, shard] of plan.shards.entries()) {
      const names = shard.map((m) => m.name);
      fs.writeFileSync(`${dir}/shard-${k}.json`, `${JSON.stringify(names)}\n`);
      fs.writeFileSync(`${dir}/shard-${k}.re`, `${[...new Set(names)].map(exactRegex).join("\n")}\n`);
    }
    // The partition as the shards will read it: the directory holds the shards' files and nothing
    // else, which a shard could read as its own; each shard's names, read once more, hold every
    // mutant of the run in exactly one; and each shard's regexes are those of its names.
    const onDisk = fs.readdirSync(dir).sort();
    const want = plan.shards.flatMap((_, k) => [`shard-${k}.json`, `shard-${k}.re`]).sort();
    if (onDisk.join("\n") !== want.join("\n")) throw new Error(`${dir} holds ${onDisk.join(", ")}, not the files of ${plan.shards.length} shards`);
    const dealt = plan.shards.map((_, k) => dealtNames(read(`${dir}/shard-${k}.json`)));
    const written = nameProblems(
      plan.reason === "sharded" ? run.map((m) => m.name) : [],
      dealt.flat(),
    );
    if (written.length > 0) throw new Error(`the shards written do not hold the run's mutants, each once: ${written.join("; ")}`);
    for (const [k, names] of dealt.entries()) {
      if (names.length === 0) throw new Error(`shard ${k} was dealt no mutant`);
      const regexes = read(`${dir}/shard-${k}.re`).split("\n").filter((l) => l !== "");
      if (regexes.join("\n") !== [...new Set(names)].map(exactRegex).join("\n")) throw new Error(`shard ${k}'s regexes are not those of its names`);
    }
    const count = plan.reason === "sharded" ? plan.needed : 0;
    const said = {
      sharded: `${run.length} mutants at ${seconds} s of tests and ${BUILD_SECONDS} s of build each need ${count} shard(s) of ${SHARD_MINUTES} minutes at most`,
      "no-mutants": "the diff changes no line where a mutant lies",
      "too-large": `${run.length} mutants at ${seconds} s of tests and ${BUILD_SECONDS} s of build each need ${plan.needed} shards of ${SHARD_MINUTES} minutes, ${plan.needed > MAX_SHARDS ? `more than the ${MAX_SHARDS} a run takes` : "more than the run has names, so one name's mutants alone outlast a shard's time"}: split the pull request`,
    }[plan.reason];
    fs.writeFileSync(`${dir}/summary.md`, `Mutants plan: ${said}.\n`);
    return [`reason=${plan.reason}`, `count=${count}`, `shards=${JSON.stringify(plan.shards.map((_, k) => k))}`, `needed=${plan.needed}`].join("\n");
  }
  if (command === "assigned" && files.length === 2) {
    // Against a list cargo-mutants made for the shard, or against the outcomes of its run.
    const ran = fs.statSync(files[1]).isDirectory() ? testedNames(JSON.parse(read(`${files[1]}/outcomes.json`))) : readList(read(files[1])).map((m) => m.name);
    return nameProblems(dealtNames(read(files[0])), ran).join("\n");
  }
  throw new Error(
    "usage: mutants-floor.mjs tree | evidence <mutants.out>... | expected <pr.diff> <base-all.json> | deleted <pr.diff> <all.json> <diff.json> | missing <pr.diff> <base-all.json> <diff.json> <deleted.json> | count <list.json> | plan <diff.json> <deleted.json> <seconds> <dir> | assigned <shard.json> <list.json | mutants.out>",
  );
}
