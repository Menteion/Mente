// The one place a gate module starts git (policy/starters.mjs holds it): one function for each read
// the gates need, each with git's arguments fixed here and its data checked, so that no caller can
// add an option of git's. A free argument list would start any program: `-c alias.x=!cmd x`, a later
// `-c core.fsmonitor=...` that overrides GIT_ISOLATION's, `--exec-path`, `-C` or `--git-dir` (the
// review of the design for pull request 274's N1, its C1). Each git runs isolated, GIT_ISOLATION
// before its arguments and gitEnv's environment (lib/git-isolation.mjs). None of these subcommands
// runs an alias, a hook, a pager, a filter or textconv driver, or a fetch; GIT_ISOLATION turns off
// fsmonitor and every other program git's configuration could name.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { GIT_ISOLATION, GIT_READS, batchInput, gitEnv } from "./git-isolation.mjs";

/// git with `args` in the absolute directory `cwd`, isolated, `input` on its standard input; its
/// output's bytes.
function run(cwd, args, input) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error(`git runs only in an absolute directory, not ${JSON.stringify(cwd)}`);
  return execFileSync("git", [...GIT_ISOLATION, ...args], { cwd, input, maxBuffer: 256 * 1024 * 1024, env: gitEnv({ ...process.env }) });
}

/// git's answer to whether the repository is shallow, as it prints it, trimmed.
export const isShallow = (cwd) => run(cwd, GIT_READS.isShallow()).toString("latin1").trim();
/// The ids of the commits reachable from `head` and not from `base`, oldest first.
export const revList = (cwd, base, head) => run(cwd, GIT_READS.revList(base, head)).toString("latin1").split("\n").filter((line) => line !== "");
/// The bytes `cat-file --batch` prints for `ids`, each a full commit id.
export const catFileBatch = (cwd, ids) => (ids.length === 0 ? Buffer.alloc(0) : run(cwd, GIT_READS.catFileBatch(), batchInput(ids)));
/// The full id of the commit `rev` names, a full id or HEAD.
export const commitOf = (cwd, rev) => run(cwd, GIT_READS.commitOf(rev)).toString("latin1").trim();
/// The merge base of HEAD and origin/main.
export const mergeBaseOfMain = (cwd) => run(cwd, GIT_READS.mergeBaseOfMain()).toString("latin1").trim();
/// The files of the index, as their paths.
export const lsFiles = (cwd) => run(cwd, GIT_READS.lsFiles()).toString("utf8").split("\0").filter(Boolean);
/// The index's entries as `ls-files -s -z` prints them.
export const lsFilesStaged = (cwd) => run(cwd, GIT_READS.lsFilesStaged()).toString("utf8");
/// The repository's tags.
export const tags = (cwd) => run(cwd, GIT_READS.tags()).toString("utf8").split(/\r?\n/).filter(Boolean);
/// The text of `name` in `commit`'s tree, as stored.
export const blob = (cwd, commit, name) => run(cwd, GIT_READS.blob(commit, name)).toString("utf8");
