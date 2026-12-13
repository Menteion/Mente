// The Commits check (.github/workflows/commits.yml): node .github/scripts/commits.mjs. The logic is
// lib/commits.mjs; this file only runs it, unconditionally, however it is started.
import { execFileSync } from "node:child_process";
import { GIT_ISOLATION, gitEnv } from "./lib/git-isolation.mjs";
import { commitsBetween, main } from "./lib/commits.mjs";

/// The commits reachable from `head` and not from `base`, oldest first (commitsBetween), each git
/// it starts isolated as the gate scripts run git.
const between = (cwd) => (base, head) =>
  commitsBetween((args, input) => execFileSync("git", [...GIT_ISOLATION, ...args], { cwd, input, maxBuffer: 64 * 1024 * 1024, env: gitEnv(process.env) }), base, head);

try {
  process.exitCode = await main(process.env, between(process.cwd()));
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
