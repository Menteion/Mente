// The Commits check (.github/workflows/commits.yml): node .github/scripts/commits.mjs. The logic is
// lib/commits.mjs; this file only runs it, unconditionally, however it is started.
import { catFileBatch, isShallow, revList } from "./lib/git.mjs";
import { commitsBetween, main } from "./lib/commits.mjs";

/// The commits reachable from `head` and not from `base`, oldest first (commitsBetween), each git
/// it starts one of lib/git.mjs's fixed reads, isolated.
const between = (cwd) => (base, head) =>
  commitsBetween({ isShallow: () => isShallow(cwd), revList: (b, h) => revList(cwd, b, h), catFileBatch: (ids) => catFileBatch(cwd, ids) }, base, head);

try {
  process.exitCode = await main({ ...process.env }, between(process.cwd()));
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
