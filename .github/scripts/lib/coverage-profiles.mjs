// The Coverage job's profiles (ci.yml, coverage). llvm-profdata merges no set that holds one
// profile it cannot read ("no profile can be merged"), and a child killed in its own exit writes
// its profile half: main's push run at 77069f28 failed so, with every test green. Each profile
// llvm-profdata cannot read is dropped by name before the merge, so that none can fail the job,
// and the job plants one, a real profile's header cut short, which must be dropped, so that the
// check is seen to be real. The CLI is .github/scripts/coverage-profiles.mjs.

/// The profiles of `names` (the `.profraw` files of the profile directory) sorted by `check`,
/// which gives null for a profile llvm-profdata reads and its message for one it does not: those
/// to merge, and those dropped with why. A `check` that throws, the tool not running at all, throws
/// here, since that is no verdict on a profile.
export function sortProfiles(names, check) {
  const kept = [];
  const dropped = [];
  for (const name of [...names].filter((n) => n.endsWith(".profraw")).sort()) {
    const why = check(name);
    if (why === null) kept.push(name);
    else dropped.push([name, why]);
  }
  return { kept, dropped };
}

/// A message as one line of a workflow command, which ends at a line break and reads `%` as an
/// escape.
const commandText = (text) => (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "no message").replace(/%/g, "%25");

/// What the command prints and its status: a warning naming each dropped profile and why, and a
/// failure where no profile is left, which would be no coverage at all.
export function report({ kept, dropped }) {
  const lines = dropped.map(([name, why]) => `::warning title=Coverage::dropped ${name}, which llvm-profdata cannot read: ${commandText(why)}`);
  if (kept.length === 0) return { lines: [...lines, "::error title=Coverage::no profile is left to merge"], status: 1 };
  return { lines: [...lines, `coverage profiles: ${kept.length} kept, ${dropped.length} dropped`], status: 0 };
}
