// The Commits check (.github/workflows/commits.yml): node .github/scripts/commits.mjs. The logic is
// lib/commits.mjs; this file only runs it, unconditionally, however it is started.
import { execFileSync } from "node:child_process";
import { gitEnv } from "./lib/git-isolation.mjs";
import { idsArgs, main, objectsArgs, readCommits } from "./lib/commits.mjs";

/// The commits reachable from `head` and not from `base`, oldest first: git's list of their ids,
/// then each commit object as it is stored, read for exactly those ids.
const between = (cwd) => (base, head) => {
  const git = (args, input) => execFileSync("git", args, { cwd, input, env: gitEnv(process.env), maxBuffer: 64 * 1024 * 1024 });
  const ids = git(idsArgs(base, head)).toString("latin1").split("\n").filter((id) => id !== "");
  return readCommits(ids, ids.length === 0 ? Buffer.alloc(0) : git(objectsArgs(), `${ids.join("\n")}\n`));
};

try {
  process.exitCode = await main(process.env, between(process.cwd()));
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
