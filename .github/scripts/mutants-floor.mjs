// The floor of work of "Mutants in the diff": node .github/scripts/mutants-floor.mjs <command> ...
// The logic is lib/mutants-floor.mjs; this file only runs it, unconditionally, however it is
// started, and prints what it returns: nothing at all when that is empty, so that a file of its
// output holds a line only for a finding (the review of 560ccd9: a line feed alone made every
// shard read its listing as wrong). It reads, for `tree`, the files git tracks in the working
// directory, the tree judged, with their modes, so that a symbolic link shows as one.
import { execFileSync } from "node:child_process";
import { GIT_ISOLATION, gitEnv } from "./lib/git-isolation.mjs";
import { main } from "./lib/mutants-floor.mjs";

/// The files git tracks in the working directory, each `{ path, mode }`, git isolated from every
/// program the repository's configuration names and from any fetch (lib/git-isolation.mjs).
const tracked = () =>
  execFileSync("git", [...GIT_ISOLATION, "ls-files", "-s", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: gitEnv(process.env) })
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const m = /^(\d{6}) [0-9a-f]+ \d\t([\s\S]+)$/.exec(entry);
      if (!m) throw new Error(`git ls-files gave an entry the floor does not read: ${JSON.stringify(entry)}`);
      return { mode: m[1], path: m[2] };
    });

try {
  const out = main(process.argv.slice(2), { tracked });
  if (out !== "") process.stdout.write(`${out}\n`);
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
