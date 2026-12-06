// The Coverage job's dropped profiles (ci.yml, coverage). A child killed in its own exit writes its
// coverage profile half, and llvm-profdata merges no set that holds one (main's push run at
// 77069f28). Under --failure-mode=all, which cargo-llvm-cov passes it, llvm-profdata merge skips
// each profile it cannot read, names each in a warning line `warning: <path>.profraw: <message>`,
// and fails only where it can read none; an empty profile it skips without a word. This reads those
// lines, counts the empty profiles beside them, and gives the verdict: the plant, a real profile cut
// at half its size, dropped; its source kept; a report that is not empty; and no more than
// DROP_BUDGET profiles besides the plant lost. The CLI is .github/scripts/coverage-drops.mjs.

/// How many profiles besides the plant the job may lose, dropped or empty, before it fails: a kill
/// in a child's exit is rare, and more means a kill of a whole kind, whose cause must be found.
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

/// What is wrong with a merge: `dropped`, droppedProfiles' pairs; `empty`, the paths of the empty
/// profiles; `plant` and `source`, the planted profile's path and the real one it was cut from;
/// `lcovBytes`, the report's size. Profiles are matched by file name.
export function dropProblems({ dropped, empty, plant, source, lcovBytes }) {
  const names = new Set(dropped.map(([p]) => base(p)));
  const found = [];
  if (!names.has(base(plant))) found.push(`the planted profile ${base(plant)} was not dropped, so the merge is not seen to drop what it cannot read`);
  if (names.has(base(source))) found.push(`the profile ${base(source)}, which the plant was cut from, was dropped, so the merge drops a profile it can read`);
  if (lcovBytes === 0) found.push("the report lcov.info is empty");
  const lost = [...names].filter((n) => n !== base(plant)).length + empty.filter((p) => !names.has(base(p))).length;
  if (lost > DROP_BUDGET) found.push(`${lost} profiles besides the plant were dropped or empty, more than DROP_BUDGET (${DROP_BUDGET}): a kill in a child's exit is no longer rare, and its cause must be found`);
  return found;
}

/// The step summary's lines: how many profiles were dropped and how many were empty, then each
/// with its message, the plant marked.
export function dropSummary({ dropped, empty, plant }) {
  const lines = ["## Coverage profiles dropped", "", `${dropped.length} dropped by llvm-profdata, ${empty.length} empty (budget ${DROP_BUDGET} besides the plant)`, ""];
  for (const [p, why] of dropped) lines.push(`- \`${base(p)}\`${base(p) === base(plant) ? " (the plant)" : ""}: ${why}`);
  for (const p of empty) lines.push(`- \`${base(p)}\`: empty`);
  return lines;
}
