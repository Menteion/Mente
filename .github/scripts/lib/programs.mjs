// The one place a gate module starts a program (policy/starters.mjs holds it, by OPERATIONS): one
// function for each operation the gates need, each with its program, arguments, environment and
// limits fixed here and its data checked, so that no caller names a program, an option, an
// environment or a working directory a program is looked up in. A free argument list would start
// any program: `-c alias.x=!cmd x`, a later `-c core.fsmonitor=...` that overrides GIT_ISOLATION's,
// `--exec-path`, `-C` or `--git-dir` (the review of the design for pull request 274's N1, its C1).
// Each program is started by the absolute path locate finds on PATH, never by a bare name, which
// Windows looks up in the working directory first (the verification of cdeee7d5, N3), with the
// environment envFor gives it (lib/program-isolation.mjs). Each git runs isolated, GIT_ISOLATION
// before its arguments (lib/git-isolation.mjs). None of its subcommands runs an alias, a hook, a
// pager, a filter or textconv driver, or a fetch; GIT_ISOLATION turns off fsmonitor and every other
// program git's configuration could name. That this module calls execFileSync once, in start, with
// the path where gives it, is held by its pin and by review.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolchainProblems } from "./build-time-code.mjs";
import { GIT_ISOLATION, GIT_READS, batchInput } from "./git-isolation.mjs";
import { CARGO_METADATA, envFor, gitEnvOutside, locate } from "./program-isolation.mjs";

/// The limits of each kind of start: its output's size, and how long it may run. A read of the
/// repository and cargo's report run to their end; a question to GitHub gives up after a minute.
const LOCAL = Object.freeze({ maxBuffer: 256 * 1024 * 1024 });
const REMOTE = Object.freeze({ maxBuffer: 1024 * 1024, timeout: 60_000 });
const CARGO = Object.freeze({ maxBuffer: 256 * 1024 * 1024 });

const found = new Map();
/// The absolute path of `program`, found once in the process's PATH.
function where(program) {
  if (!found.has(program)) found.set(program, locate(program, process.env.PATH, process.platform, (file) => fs.statSync(file, { throwIfNoEntry: false })));
  return found.get(program);
}

const absolute = (cwd) => {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error(`a program starts only in an absolute directory, not ${JSON.stringify(cwd)}`);
  return cwd;
};

/// `program` with `args` in the absolute directory `cwd`, `input` on its standard input, under
/// `limits`, with `env` as its environment; its output's bytes.
function start(program, args, cwd, { input, env, stderr = "pipe" }, limits) {
  return execFileSync(where(program), args, { cwd: absolute(cwd), input, env, windowsHide: true, stdio: ["pipe", "pipe", stderr], ...limits });
}

/// git with `args` in the absolute directory `cwd`, isolated, `input` on its standard input.
const git = (cwd, args, input) => start("git", [...GIT_ISOLATION, ...args], cwd, { input, env: envFor("git", { ...process.env }) }, LOCAL);

/// git's answer to whether the repository is shallow, as it prints it, trimmed.
export const isShallow = (cwd) => git(cwd, GIT_READS.isShallow()).toString("latin1").trim();
/// The ids of the commits reachable from `head` and not from `base`, oldest first.
export const revList = (cwd, base, head) => git(cwd, GIT_READS.revList(base, head)).toString("latin1").split("\n").filter((line) => line !== "");
/// The bytes `cat-file --batch` prints for `ids`, each a full commit id.
export const catFileBatch = (cwd, ids) => (ids.length === 0 ? Buffer.alloc(0) : git(cwd, GIT_READS.catFileBatch(), batchInput(ids)));
/// The full id of the commit `rev` names, a full id or HEAD.
export const commitOf = (cwd, rev) => git(cwd, GIT_READS.commitOf(rev)).toString("latin1").trim();
/// The merge base of HEAD and origin/main.
export const mergeBaseOfMain = (cwd) => git(cwd, GIT_READS.mergeBaseOfMain()).toString("latin1").trim();
/// The files of the index, as their paths.
export const lsFiles = (cwd) => git(cwd, GIT_READS.lsFiles()).toString("utf8").split("\0").filter(Boolean);
/// The index's entries as `ls-files -s -z` prints them.
export const lsFilesStaged = (cwd) => git(cwd, GIT_READS.lsFilesStaged()).toString("utf8");
/// The files of the index and the untracked files not ignored, as `ls-files -z` prints them.
export const lsFilesWithOthers = (cwd) => git(cwd, GIT_READS.lsFilesWithOthers());
/// The files of the index deleted from the working tree, as `ls-files -z` prints them.
export const lsFilesDeleted = (cwd) => git(cwd, GIT_READS.lsFilesDeleted());
/// The files changed from the merge base of `base` and `head` to `head`, each a full commit id.
export const diffNames = (cwd, base, head) => git(cwd, GIT_READS.diffNames(base, head)).toString("utf8").split("\0").filter(Boolean);
/// The repository's tags.
export const tags = (cwd) => git(cwd, GIT_READS.tags()).toString("utf8").split(/\r?\n/).filter(Boolean);
/// The text of `name` in `commit`'s tree, as stored.
export const blob = (cwd, commit, name) => git(cwd, GIT_READS.blob(commit, name)).toString("utf8");

/// What `git ls-remote` prints for `tag` of the GitHub repository `repo`: asked from a directory
/// made empty for it, outside every repository, so that no repository's configuration is read
/// (the design review of 274's redesign, F2).
export function lsRemoteTag(repo, tag) {
  const args = [...GIT_ISOLATION, ...GIT_READS.lsRemoteTag(repo, tag)];
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gate-ls-remote-"));
  try {
    return start("git", args, dir, { env: gitEnvOutside({ ...process.env }, dir) }, REMOTE).toString("utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/// cargo's report of the workspace at `root`, as it prints it, once the toolchain checks pass: a
/// configuration file of cargo's in the tree or above it, or a toolchain file, could name a program
/// cargo starts, so this refuses one before cargo runs (the design review of 274's redesign, F1).
export function cargoMetadata(root) {
  const problems = toolchainProblems(absolute(root), { tracked: lsFiles(root) });
  if (problems.length > 0) throw new Error(`cargo metadata does not run here:\n${problems.join("\n")}`);
  return start("cargo", CARGO_METADATA, root, { env: envFor("cargo", { ...process.env }), stderr: "inherit" }, CARGO).toString("utf8");
}
