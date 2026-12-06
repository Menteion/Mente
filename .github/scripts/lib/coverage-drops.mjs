// The Coverage job's dropped profiles (ci.yml, coverage). A child killed in its own exit writes its
// coverage profile half, and llvm-profdata merges no set that holds one (main's push run at
// 77069f28). Under --failure-mode=all, which cargo-llvm-cov passes it, llvm-profdata merge skips
// each profile it cannot read, names each in a warning line `warning: <path>.profraw: <message>`,
// and fails only where it can read none; an empty profile it skips without a word.
//
// The job merges twice. The first merge, of the tests' profiles alone, writes the report; what it
// dropped and the empty profiles count against DROP_BUDGET. Then a profile that merge kept, so one
// it reads, is cut at half its size into the plant, and the second merge, the summary's, must drop
// the plant and keep its source, so the check is seen to be real and not to drop what it can read.
// The CLI is .github/scripts/coverage-drops.mjs.

/// How many profiles the job may lose, dropped or empty, before it fails: a kill in a child's exit
/// is rare, and more means a kill of a whole kind, whose cause must be found.
export const DROP_BUDGET = 3;

/// The name of the planted profile, in the profile directory.
export const PLANT = "planted-corrupt.profraw";

/// The file name of a path, by either separator.
const base = (p) => p.split(/[\\/]/).at(-1);

/// The profiles llvm-profdata merge skipped, from its standard error `text`: each line
/// `warning: <path>.profraw: <message>`, each path once with its first message, in the order
/// first named. No other line is read: an error, a warning that names no `.profraw` path, or a
/// line with anything before `warning: `.
export function droppedProfiles(text) {
  const dropped = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^warning: (.+?\.profraw): (.*)$/.exec(line);
    if (m !== null && !dropped.has(m[1])) dropped.set(m[1], m[2]);
  }
  return [...dropped];
}

/// The empty profiles among `entries`, the profile directory's files as pairs of a path and a size
/// in bytes: each `.profraw` of size 0 but the plant, sorted, which llvm-profdata skips without a
/// word.
export const emptyProfiles = (entries) =>
  entries
    .filter(([p, size]) => p.endsWith(".profraw") && base(p) !== PLANT && size === 0)
    .map(([p]) => p)
    .sort();

/// The profile the plant is cut from: the first by path among `entries` (pairs of a path and a size)
/// that is a `.profraw` other than the plant, of at least two bytes, so that its half is not empty,
/// and that the first merge did not drop (`dropped`, droppedProfiles' pairs), so one it reads; or
/// null where there is none.
export function plantSource(entries, dropped) {
  const lost = new Set(dropped.map(([p]) => base(p)));
  const fit = entries.filter(([p, size]) => p.endsWith(".profraw") && base(p) !== PLANT && size >= 2 && !lost.has(base(p))).map(([p]) => p);
  return fit.sort()[0] ?? null;
}

/// What is wrong with the two merges: `dropped`, the first merge's droppedProfiles; `empty`, the
/// empty profiles; `planted`, the second merge's droppedProfiles; `source`, the plant's source;
/// `lcovBytes`, the first merge's report's size. Profiles are matched by file name.
export function dropProblems({ dropped, empty, planted, source, lcovBytes }) {
  const first = new Set(dropped.map(([p]) => base(p)));
  const second = new Set(planted.map(([p]) => base(p)));
  const found = [];
  if (!second.has(PLANT)) found.push(`the planted profile ${PLANT} was not dropped, so the merge is not seen to drop what it cannot read`);
  if (second.has(base(source))) found.push(`the profile ${base(source)}, which the first merge kept and the plant was cut from, was dropped, so the merge drops a profile it can read`);
  if (lcovBytes === 0) found.push("the report lcov.info is empty");
  const lost = first.size + empty.filter((p) => !first.has(base(p))).length;
  if (lost > DROP_BUDGET) found.push(`${lost} profiles were dropped or empty, more than DROP_BUDGET (${DROP_BUDGET}): a kill in a child's exit is no longer rare, and its cause must be found`);
  return found;
}

/// The step summary's lines: how many profiles the first merge dropped and how many were empty,
/// each with its message, then whether the second merge dropped the plant.
export function dropSummary({ dropped, empty, planted }) {
  const lines = ["## Coverage profiles dropped", "", `${dropped.length} dropped by llvm-profdata, ${empty.length} empty (budget ${DROP_BUDGET})`, ""];
  for (const [p, why] of dropped) lines.push(`- \`${base(p)}\`: ${why}`);
  for (const p of empty) lines.push(`- \`${base(p)}\`: empty`);
  const plant = planted.find(([p]) => base(p) === PLANT);
  lines.push("", plant === undefined ? `The plant \`${PLANT}\` was not dropped.` : `The plant \`${PLANT}\` was dropped: ${plant[1]}`);
  return lines;
}
