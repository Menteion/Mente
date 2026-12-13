// The one door to the file system for every module of a secret step (Step 3b, S1, in the gate
// classes' design; T1): the runtime's hook resolves `node:fs` for this file alone (`fsFiles` in
// benchmark/harness/permission.json), so every read and write the step's modules make by design
// goes through the functions below, each with its options fixed here and no parameter for a flag,
// a mode or an encoding. Since revision 7 the boundary that holds every write of a secret step is
// the kernel (K1, benchmark/harness/step-root.sh); this is its defence in depth.
//
// The root cause it removes: a child process is outside node's permission model, and inside a
// directory it was given writable it can make a link under any name, so a write by the step into
// that directory afterwards, under a name the child chose to plant, goes wherever the link points.
// So the step never writes into a directory a child was given:
//   - a registry of directories, each a step directory, which no child is ever given, or a child
//     directory, open until the child that uses it starts and sealed from then on;
//   - every directory the step makes is made without `recursive`, so it fails on any existing
//     name, link or not, and every directory a child is given is fresh;
//   - every write is `wx`, or a `wx` temporary file and a rename, at a name where `lstat` shows
//     nothing, and lands only in a directory the step made: its parent must be exactly a registered
//     step directory or an open child directory, never merely under one;
//   - every read reads only the regular file that stood at its name, never one a link there leads
//     to; a read in a child directory goes through `readChild` alone.
//
// A read holds that on every platform by one path (T3): an `lstat` of the name must show a
// regular file, the open adds O_NOFOLLOW where `fs.constants.O_NOFOLLOW` is a number, and an
// `fstat` of the descriptor must show that same file, by its device and inode read as bigints.
// On Windows the constant is undefined (measured), so there the comparison alone refuses a link
// put at the name, before the open or between the two calls: the descriptor would then name the
// link's target, another file. The secret steps run only on Linux; the comparison is what lets the
// corpus check and the harness's tests run on a Windows laptop, where tools/quick.mjs runs them.
// The comparison holds only where the identity tells files apart, so it fails closed where it
// cannot: an inode of 0, which FAT and some network or virtual file systems on Windows report for
// every file, or a device or inode either call does not give as a bigint (`identityProblem`).
//
// A write on Windows: a create there reparses a link at its name, where POSIX O_EXCL refuses one,
// so a `wx` create through a dangling junction makes a directory at the junction's target
// (measured). So every create first refuses any entry at its name, a link or a dangling one
// included, by `lstat`. A rename onto a junction fails there with EPERM (measured), and onto a link
// to a file it replaces the link or fails, never writing the link's target (planted on Windows CI);
// a failed rename's temporary file is removed. What is left on Windows is the window between that `lstat` and the create, in which
// only a process outside the step could plant a link: no child is ever given a step directory, and
// a child directory is sealed before its child starts. On Linux O_EXCL closes that window too. No
// secret runs on Windows.
//
// What the identity does not cover: a hard link at the name is a regular file whose identity is
// its target's own, so `lstat` and `fstat` agree and the read goes through. On Linux the kernel
// boundary holds that (protected_hardlinks, and the hard-link plants of 13o in the gate classes'
// design): a child cannot link a file it does not own into a directory it was given. On Windows no
// secret is present.

import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** The most a step reads of one file. */
export const READ_CAP = 64 * 1024 * 1024;

type Entry = { kind: "step" } | { kind: "child"; sealed: boolean };
const registry = new Map<string, Entry>();
let counter = 0;

/** The flags of every open for a read: O_NOFOLLOW where the platform has it (T3). */
const READ_FLAGS: number = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

/** Whether `path` lies strictly under `dir`. */
function under(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  // By its first component, split at the platform's separator: a name that merely starts with ".."
  // lies under `dir`, and so on Linux does a name holding a backslash, such as "..\x".
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** A directory the step may adopt or make a root in: a real directory the step's user owns, named as its real path. */
function checkDirectory(path: string, what: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error(`step-fs: ${what} ${path} does not exist`);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`step-fs: ${what} ${path} is a link or no directory`);
  // Decided by the locked platform, never by a guard on getuid, which would read a member the runtime
  // does not keep as absent (F3 of the design review of step 3b-2): POSIX has getuid, PROCESS_KEPT keeps it.
  if (process.platform !== "win32" && stat.uid !== process.getuid!()) throw new Error(`step-fs: ${what} ${path} is not the step's user's`);
  if (realpathSync(path) !== path) throw new Error(`step-fs: ${what} ${path} is not its real path: a directory above it is a link`);
}

/** One component of a path: no separator, and neither empty, `.` nor `..`. */
function component(name: string): string {
  if (name === "" || name === "." || name === ".." || /[\\/\0]/.test(name)) throw new Error(`step-fs: ${JSON.stringify(name)} is not one component of a path`);
  return name;
}

/**
 * The path of a root step-fs may register: neither a directory it already holds nor one under such
 * a directory, so that a sealed child directory, or a directory a child made in its own, is never
 * registered again as a step directory, which would undo its seal (the Fable final pass of PR 260,
 * L3). A root above one it holds is let be: it replaces no entry, and the directories under it keep
 * theirs.
 */
function unheld(root: string): string {
  for (const dir of registry.keys()) if (dir === root || under(dir, root)) throw new Error(`step-fs: ${root} is or lies under ${dir}, a directory step-fs already holds`);
  return root;
}

/**
 * Registers an output root as a step directory, and gives its resolved path. The workflow's shell
 * makes the root before the step; outside a workflow it is made here, without `recursive`, under a
 * parent that passes the same checks. A root that is a link, no directory, not the step's user's,
 * or not its own real path is refused.
 */
export function adoptRoot(path: string): string {
  const root = unheld(resolve(path));
  if (lstatSync(root, { throwIfNoEntry: false }) === undefined) {
    checkDirectory(dirname(root), "the parent of the root");
    // The shards of one bench step adopt one root at once, so another may make it first: the check
    // below then holds it to a real directory, never a link.
    try {
      mkdirSync(root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  checkDirectory(root, "the root");
  registry.set(root, { kind: "step" });
  return root;
}

/** As `adoptRoot`, but the root must not exist yet. */
export function freshRoot(path: string): string {
  const root = unheld(resolve(path));
  checkDirectory(dirname(root), "the parent of the root");
  mkdirSync(root);
  checkDirectory(root, "the root");
  registry.set(root, { kind: "step" });
  return root;
}

function made(parent: string, name: string, entry: Entry): string {
  const p = resolve(parent);
  if (registry.get(p)?.kind !== "step") throw new Error(`step-fs: ${p} is no step directory, so the step makes no directory in it`);
  const dir = join(p, component(name));
  mkdirSync(dir);
  registry.set(dir, entry);
  return dir;
}

/** A new step directory `name` in the step directory `parent`: it fails if the name exists, link or not. */
export function stepDir(parent: string, name: string): string {
  return made(parent, name, { kind: "step" });
}

/**
 * The step directory `name` in the step directory `parent`, which the processes of one step share,
 * as the bench step's shards share its `runs` and `held-out` (V1 (ii) of the design of step 3b):
 * made here if no process of the step made it first, and otherwise taken only as a root is, a real
 * directory of the step's user named as its real path. No child is ever given it, so only a process
 * of the step made it, the same way; and never a directory this process already holds, so that no
 * child directory, sealed or not, is taken again as a step directory.
 */
export function sharedStepDir(parent: string, name: string): string {
  const p = resolve(parent);
  if (registry.get(p)?.kind !== "step") throw new Error(`step-fs: ${p} is no step directory, so the step shares no directory in it`);
  const dir = join(p, component(name));
  if (registry.has(dir)) throw new Error(`step-fs: ${dir} is a directory step-fs already holds, so it is not taken again as shared`);
  try {
    mkdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  checkDirectory(dir, "the shared directory");
  registry.set(dir, { kind: "step" });
  return dir;
}

/** A new child directory `name` in the step directory `parent`, open until `seal`: it fails if the name exists, link or not. */
export function childDir(parent: string, name: string): string {
  return made(parent, name, { kind: "child", sealed: false });
}

/**
 * Seals a child directory before a child starts in it, so that the step writes there no more. It
 * may be sealed again: a sealed directory may host further children, such as a build's case runs.
 */
export function seal(dir: string): string {
  const d = resolve(dir);
  if (registry.get(d)?.kind !== "child") throw new Error(`step-fs: ${d} is no child directory, so no child is given it`);
  registry.set(d, { kind: "child", sealed: true });
  return d;
}

/** The path of a file the step writes, whose directory is exactly a step directory or an open child directory. */
function writable(path: string): string {
  const p = resolve(path);
  const entry = registry.get(dirname(p));
  if (entry === undefined || (entry.kind === "child" && entry.sealed)) throw new Error(`step-fs: ${dirname(p)} is no step directory or open child directory, so the step writes nothing in it`);
  return p;
}

/** A name a file is created at: nothing may stand there, a link, a dangling one included, or not. */
function vacant(p: string): string {
  if (lstatSync(p, { throwIfNoEntry: false }) !== undefined) throw new Error(`step-fs: ${p} exists, a link or not, so the step creates no file there`);
  return p;
}

/** Writes a new file; it fails if the name exists, link or not. */
export function createFile(path: string, data: string): void {
  writeFileSync(vacant(writable(path)), data, { flag: "wx" });
}

/**
 * Creates a file with its whole content at once (L2 of the first review of PR 261): the data goes
 * to a new temporary file named for its writer, which is then linked to `path`, a link that fails
 * if anything stands there; the temporary name goes either way. So no reader sees the file at
 * `path` empty or half written, and of writers that race, the first one's content stands.
 * `writer` tells the writers apart, as each shard of the bench step is: lowercase letters, digits
 * and hyphens.
 */
export function publishFile(path: string, data: string, writer: string): void {
  if (!/^[a-z0-9-]+$/.test(writer)) throw new Error(`step-fs: ${writer} names no writer`);
  const p = vacant(writable(path));
  const staged = vacant(join(dirname(p), `.${basename(p)}.${writer}.tmp`));
  writeFileSync(staged, data, { flag: "wx" });
  try {
    linkSync(staged, p);
  } finally {
    rmSync(staged, { force: true });
  }
}

/**
 * Writes a file whole, by a new temporary file renamed onto it: a link at the name is replaced on
 * Linux, and on Windows the rename fails; never followed. A failed rename removes the temporary file.
 */
export function replaceFile(path: string, data: string): void {
  const p = writable(path);
  const temp = vacant(join(dirname(p), `.${basename(p)}.tmp-${counter++}`));
  writeFileSync(temp, data, { flag: "wx" });
  try {
    renameSync(temp, p);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

/** The child directory `path` is or lies under, if any. */
function childAbove(path: string): string | undefined {
  for (const [dir, entry] of registry) if (entry.kind === "child" && (dir === path || under(dir, path))) return dir;
  return undefined;
}

/** The identity of a file as `lstat` and `fstat` give it: what the read's comparison reads. */
export interface Identity {
  dev: unknown;
  ino: unknown;
  isFile(): boolean;
}

/**
 * Why the file a descriptor names is not shown to be the one `lstat` showed at the name, or "":
 * both must give their device and inode as bigints, neither inode may be 0, which tells no file
 * from another, and the descriptor must name a regular file of that same device and inode (T3).
 */
export function identityProblem(seen: Identity, opened: Identity): string {
  for (const s of [seen, opened]) {
    if (typeof s.dev !== "bigint" || typeof s.ino !== "bigint") return "its file system gives no device and inode as bigints, so a link at its name cannot be told from the file";
    if (s.ino === 0n) return "its file system reports an inode of 0, which tells no file from another, so a link at its name cannot be told from the file";
  }
  if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino) return "it changed while it was opened, or was reached through a link";
  return "";
}

/**
 * Reads the regular file at `path`, as UTF-8, and refuses one a link at its name would lead to:
 * the file the descriptor names must be the one `lstat` showed at the name, a regular file (T3).
 */
function readNoFollow(path: string): string {
  const seen = lstatSync(path, { bigint: true });
  if (!seen.isFile()) throw new Error(`step-fs: ${path} is a link or no regular file`);
  const fd = openSync(path, READ_FLAGS);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const problem = identityProblem(seen, stat);
    if (problem !== "") throw new Error(`step-fs: ${path}: ${problem}`);
    if (stat.size > BigInt(READ_CAP)) throw new Error(`step-fs: ${path} is larger than ${READ_CAP} bytes`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Reads a regular file the step may read, as UTF-8: never one in a child directory, and never through a link at its name. */
export function readStep(path: string): string {
  const p = resolve(path);
  const child = childAbove(p);
  if (child !== undefined) throw new Error(`step-fs: ${p} lies in the child directory ${child}, which only readChild reads`);
  return readNoFollow(p);
}

/** Reads a regular file directly in a child directory, as UTF-8, never through a link at its name. */
export function readChild(path: string): string {
  const p = resolve(path);
  if (registry.get(dirname(p))?.kind !== "child") throw new Error(`step-fs: ${dirname(p)} is no child directory`);
  return readNoFollow(p);
}

/** The names in a directory `readStep` could read in. */
export function listStep(dir: string): string[] {
  const d = resolve(dir);
  const child = childAbove(d);
  if (child !== undefined) throw new Error(`step-fs: ${d} lies in the child directory ${child}`);
  return readdirSync(d);
}

/** Whether a name exists, its last component never followed. */
export function existsStep(path: string): boolean {
  return lstatSync(resolve(path), { throwIfNoEntry: false }) !== undefined;
}

/** What a name is, its last component never followed. */
export function kindStep(path: string): "file" | "directory" | "socket" | "link" | "other" | "none" {
  const stat = lstatSync(resolve(path), { throwIfNoEntry: false });
  if (stat === undefined) return "none";
  if (stat.isSymbolicLink()) return "link";
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "directory";
  if (stat.isSocket()) return "socket";
  return "other";
}

/** Removes a registered directory and all it holds, never following a link inside it, and forgets it and every directory under it. */
export function removeTree(dir: string): void {
  const d = resolve(dir);
  if (!registry.has(d)) throw new Error(`step-fs: ${d} is no directory the step made or adopted`);
  rmSync(d, { recursive: true, force: true });
  for (const key of [...registry.keys()]) if (key === d || under(d, key)) registry.delete(key);
}

/**
 * A path as the file system resolves it, links and all, or as written when it is not there yet.
 * Any other failure throws: under the permission model a read refused is no missing file, and
 * reading it as one would compare a path as written where its links decide (the gate classes'
 * design, page A). It reads no file, so it acts on every platform.
 */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return resolve(path);
    throw e;
  }
}
