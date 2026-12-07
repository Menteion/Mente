// Tests of benchmark/harness/step-fs.ts, the one door to the file system of every secret step,
// on every platform: the Debuggers job runs them on x86-64 Linux, AArch64 Linux and Windows,
// where the plants below must run (T3, option A, in the gate classes' design: a link, a junction
// and a linked parent directory). The plants that need a process outside node, or a FIFO, are in
// harness.test.ts.

import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { adoptRoot, childDir, createFile, existsStep, freshRoot, identityProblem, kindStep, listStep, READ_CAP, readChild, readStep, realPath, removeTree, replaceFile, seal, stepDir } from "./step-fs.ts";

/** A fresh root of step-fs's, adopted, under the system's temporary directory. */
const stepRoot = (tag: string) => adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), `mente-${tag}-`))));

/** Whether this run must plant every link: on CI it must, so a plant never passes by being skipped. */
const MUST_PLANT = process.env.GITHUB_ACTIONS === "true";

test("step-fs makes a directory only fresh, writes only where the step made, and reads only the file at a name", () => {
  // The unit tests of the gate classes' design, S1: each is refused, beside the call that passes.
  const root = stepRoot("step-fs");
  try {
    const s = stepDir(root, "s");
    assert.throws(() => stepDir(root, "s"), /EEXIST/, "stepDir on an existing name");
    assert.throws(() => childDir(root, "s"), /EEXIST/, "childDir on an existing name");
    for (const name of ["", ".", "..", "a/b", "a\\b"]) assert.throws(() => stepDir(root, name), /one component/, JSON.stringify(name));
    assert.throws(() => stepDir(join(root, "elsewhere"), "x"), /no step directory/);
    // A write: wx, into exactly a step directory or an open child directory.
    createFile(join(s, "a.txt"), "one");
    assert.equal(readStep(join(s, "a.txt")), "one");
    assert.throws(() => createFile(join(s, "a.txt"), "two"), /EEXIST/, "createFile over an existing name");
    replaceFile(join(s, "a.txt"), "two");
    assert.equal(readStep(join(s, "a.txt")), "two");
    assert.deepEqual(listStep(s), ["a.txt"], "replaceFile left its temporary file");
    mkdirSync(join(s, "deep"));
    assert.throws(() => createFile(join(s, "deep", "x"), "x"), /writes nothing in it/, "createFile two components below a registered directory");
    assert.throws(() => createFile(join(root, "..", "x"), "x"), /writes nothing in it/);
    // A child directory: open until sealed, read through readChild alone, and a step directory is no child's.
    const c = childDir(root, "c");
    createFile(join(c, "f"), "child");
    assert.equal(readChild(join(c, "f")), "child");
    assert.throws(() => readStep(join(c, "f")), /only readChild reads/, "readStep under a child directory");
    assert.throws(() => listStep(c), /lies in the child directory/);
    assert.throws(() => readChild(join(s, "a.txt")), /no child directory/);
    assert.throws(() => seal(s), /no child directory/, "seal of a step directory");
    assert.throws(() => stepDir(c, "x"), /no step directory/, "a directory made in a child directory");
    seal(c);
    seal(c);
    assert.throws(() => createFile(join(c, "g"), "x"), /writes nothing in it/, "createFile into a sealed directory");
    assert.throws(() => replaceFile(join(c, "f"), "x"), /writes nothing in it/, "replaceFile into a sealed directory");
    assert.equal(readChild(join(c, "f")), "child");
    // Removed, a directory is forgotten, and so is every one under it.
    removeTree(c);
    assert.equal(existsStep(c), false);
    assert.throws(() => seal(c), /no child directory/);
    assert.throws(() => removeTree(join(root, "elsewhere")), /no directory the step made/);
    // freshRoot: the root must not exist yet.
    assert.throws(() => freshRoot(s), /EEXIST/, "freshRoot of an existing path");
    const fresh = freshRoot(join(root, "fresh"));
    createFile(join(fresh, "x"), "x");
    assert.equal(kindStep(join(fresh, "x")), "file");
    assert.equal(kindStep(join(fresh, "none")), "none");
    assert.equal(kindStep(fresh), "directory");
    assert.throws(() => readStep(fresh), /no regular file/, "a directory read as a file");
    assert.equal(realPath(join(root, "no", "such")), join(root, "no", "such"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read's identity check fails closed where the identity cannot tell files apart", () => {
  // Option A of T3 holds only where the identity tells files apart: an inode of 0, which FAT and some network or
  // virtual file systems on Windows report, and a device or inode not given as a bigint, are each
  // refused, never taken for the same file.
  const id = (dev: unknown, ino: unknown, file = true) => ({ dev, ino, isFile: () => file });
  assert.equal(identityProblem(id(1n, 7n), id(1n, 7n)), "", "the same regular file");
  assert.match(identityProblem(id(1n, 0n), id(1n, 0n)), /inode of 0/, "an inode of 0 at the name and on the descriptor");
  assert.match(identityProblem(id(1n, 7n), id(1n, 0n)), /inode of 0/, "an inode of 0 on the descriptor alone");
  assert.match(identityProblem(id(1n, 0n), id(1n, 7n)), /inode of 0/, "an inode of 0 at the name alone");
  assert.match(identityProblem(id(1, 7), id(1, 7)), /no device and inode as bigints/, "numbers, not bigints");
  assert.match(identityProblem(id(1n, 7n), id(1n, 7)), /no device and inode as bigints/, "an inode not a bigint on the descriptor");
  assert.match(identityProblem(id(1n, 7n), id(1, 7n)), /no device and inode as bigints/, "a device not a bigint on the descriptor");
  assert.match(identityProblem(id(undefined, 7n), id(1n, 7n)), /no device and inode as bigints/, "no device at the name");
  assert.match(identityProblem(id(1n, 7n), id(1n, 8n)), /reached through a link/, "another inode");
  assert.match(identityProblem(id(1n, 7n), id(2n, 7n)), /reached through a link/, "another device");
  assert.match(identityProblem(id(1n, 7n), id(1n, 7n, false)), /reached through a link/, "no regular file on the descriptor");
});

test("step-fs never reads or writes through a link, a junction or a linked parent directory planted in a child directory, on every platform", () => {
  // Option A of T3 by its plants: on Windows, where O_NOFOLLOW is undefined,
  // the plants run on CI too. Each plant is made in a child directory, as a child would make it,
  // and each has its control: a plain file beside it reads, and the link itself leads to its
  // target, so that a refusal is the check's and not a plant that failed.
  const root = stepRoot("step-links-all");
  try {
    const target = join(root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "f"), "target");
    const c = childDir(root, "c");
    createFile(join(c, "plain"), "plain");
    // A junction (a link to a directory, on Linux), at a name and as a parent directory.
    symlinkSync(target, join(c, "j"), "junction");
    assert.equal(readFileSync(join(c, "j", "f"), "utf8"), "target", "the control of the junction does not lead to its target");
    assert.throws(() => readChild(join(c, "j")), /a link or no regular file/, "the junction read as a file");
    assert.throws(() => readChild(join(c, "j", "f")), /is no child directory/, "a read through the junction as a parent directory");
    assert.throws(() => createFile(join(c, "j", "new"), "x"), /writes nothing in it/, "a write through the junction as a parent directory");
    assert.equal(existsStep(join(target, "new")), false);
    // A symbolic link to a file, at a read's name and at a write's.
    let planted = true;
    try {
      symlinkSync(join(target, "f"), join(c, "s"), "file");
    } catch (e) {
      if (MUST_PLANT || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      planted = false;
    }
    if (planted) {
      assert.equal(readFileSync(join(c, "s"), "utf8"), "target", "the control of the link does not lead to its target");
      assert.equal(kindStep(join(c, "s")), "link");
      assert.throws(() => readChild(join(c, "s")), /a link or no regular file/, "a read through the link");
      assert.throws(() => createFile(join(c, "s"), "x"), /EEXIST/, "a write through the link");
      assert.equal(readFileSync(join(target, "f"), "utf8"), "target");
    }
    // The control: the plain file beside the plants reads.
    assert.equal(readChild(join(c, "plain")), "plain");
    // A step directory reached through a linked parent is never adopted, nor read from as a child's.
    assert.throws(() => adoptRoot(join(c, "j")), /is a link or no directory/);
    assert.throws(() => listStep(join(c, "j")), /lies in the child directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A symbolic link to a file at `at`, or false where this machine may not make one and the run need not. */
const fileLink = (to: string, at: string): boolean => {
  try {
    symlinkSync(to, at, "file");
    return true;
  } catch (e) {
    if (MUST_PLANT || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    return false;
  }
};

/**
 * Runs `read` with node's `openSync` swapped, through `syncBuiltinESMExports`, for one that first
 * calls `between`: what a process racing the read does between its `lstat` and its open.
 */
const racing = <T>(between: () => void, read: () => T): T => {
  const real = fs.openSync;
  let done = false;
  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    if (!done) {
      done = true;
      between();
    }
    return real(...args);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    return read();
  } finally {
    fs.openSync = real;
    syncBuiltinESMExports();
  }
};

test("a read refuses what is renamed onto its name between its lstat and its open (the race plants)", () => {
  // The first review of PR 260, M2: every link planted before the read is refused by the lstat, so
  // no plant reached the guards that exist for the window after it. Here the file is swapped in
  // that window. Another regular file must meet the identity comparison; a link must meet
  // O_NOFOLLOW where the platform defines it (ELOOP, before the comparison), and the comparison
  // where it does not.
  const root = stepRoot("step-race");
  try {
    const c = childDir(root, "c");
    const name = join(c, "name");
    const other = join(root, "other");
    const target = join(root, "target");
    writeFileSync(target, "target");
    // The control: with no swap the read takes the file at the name.
    createFile(name, "first");
    assert.equal(racing(() => {}, () => readChild(name)), "first");
    // Another regular file renamed onto the name.
    writeFileSync(other, "swapped");
    assert.throws(() => racing(() => renameSync(other, name), () => readChild(name)), /changed while it was opened, or was reached through a link/, "a regular file swapped in");
    assert.equal(readFileSync(name, "utf8"), "swapped", "the control of the swap: the other file stands at the name");
    // A symbolic link renamed onto the name.
    const link = join(root, "link");
    if (fileLink(target, link)) {
      const swapped = () => racing(() => renameSync(link, name), () => readChild(name));
      if (typeof fs.constants.O_NOFOLLOW === "number") {
        assert.throws(swapped, (e: NodeJS.ErrnoException) => e.code === "ELOOP", "a link swapped in, refused by O_NOFOLLOW at the open");
      } else {
        assert.throws(swapped, /changed while it was opened, or was reached through a link/, "a link swapped in, refused by the comparison");
      }
      assert.equal(readFileSync(name, "utf8"), "target", "the control of the link: it leads to its target");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a create refuses a dangling link at its name, which a create on Windows would follow", () => {
  // The first review of PR 260, M3: on Windows a create reparses a link at its name, where POSIX
  // O_EXCL refuses one, so a wx create through a dangling junction makes a directory at the
  // junction's target. step-fs refuses any entry at a create's name by lstat first.
  const root = stepRoot("step-dangling");
  try {
    const s = stepDir(root, "s");
    // A dangling junction (a dangling link to a directory, on Linux).
    const missing = join(root, "missing-j");
    symlinkSync(missing, join(s, "dj"), "junction");
    assert.throws(() => createFile(join(s, "dj"), "x"), /EEXIST/, "a create at a dangling junction");
    assert.equal(existsSync(missing), false, "the create made its target");
    // replaceFile renames over the link on Linux and fails on Windows; neither follows it, and no
    // temporary file is left.
    try {
      replaceFile(join(s, "dj"), "x");
      assert.notEqual(process.platform, "win32", "a rename onto a junction succeeded on Windows");
      assert.equal(kindStep(join(s, "dj")), "file");
    } catch (e) {
      assert.equal(process.platform, "win32", `replaceFile over a link failed: ${(e as Error).message}`);
    }
    assert.equal(existsSync(missing), false, "replaceFile made the link's target");
    assert.deepEqual(listStep(s).filter((n) => n.includes(".tmp-")), [], "replaceFile left its temporary file");
    // The control: a plain wx create at a dangling junction makes its target on Windows, and on
    // Linux is refused by O_EXCL.
    symlinkSync(join(root, "missing-control"), join(s, "control"), "junction");
    try {
      writeFileSync(join(s, "control"), "x", { flag: "wx" });
    } catch {
      // EISDIR on Windows, once the directory is made; EEXIST on Linux.
    }
    assert.equal(existsSync(join(root, "missing-control")), process.platform === "win32", "the control of the dangling junction");
    // A dangling symbolic link to a file.
    const missingFile = join(root, "missing-f");
    if (fileLink(missingFile, join(s, "df"))) {
      assert.equal(kindStep(join(s, "df")), "link", "the control: a link stands at the name");
      assert.throws(() => createFile(join(s, "df"), "x"), /EEXIST/, "a create at a dangling link to a file");
      assert.equal(existsSync(missingFile), false, "the create made the link's target");
      // replaceFile at it: the rename replaces the link, or fails where the platform refuses a
      // rename onto a link; it never writes the link's target, and leaves no temporary file.
      try {
        replaceFile(join(s, "df"), "x");
        assert.equal(kindStep(join(s, "df")), "file", "replaceFile left the link at the name");
      } catch (e) {
        assert.equal(kindStep(join(s, "df")), "link", `replaceFile failed and moved the link: ${(e as Error).message}`);
      }
      assert.equal(existsSync(missingFile), false, "replaceFile made the link's target");
      assert.deepEqual(listStep(s).filter((n) => n.includes(".tmp-")), [], "replaceFile left its temporary file");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a name that starts with two dots lies in its directory, not above it", () => {
  // The first review of PR 260, L1: under() took any relative path starting with ".." for one
  // outside, so a name such as "..plain" in a child directory passed readStep's check.
  const root = stepRoot("step-dots");
  try {
    const c = childDir(root, "c");
    createFile(join(c, "..plain"), "child's");
    mkdirSync(join(c, "..sub"));
    assert.throws(() => readStep(join(c, "..plain")), /only readChild reads/, "readStep of ..plain in a child directory");
    assert.throws(() => listStep(join(c, "..sub")), /lies in the child directory/, "listStep of ..sub in a child directory");
    assert.equal(readChild(join(c, "..plain")), "child's", "the control: readChild reads it");
    // removeTree forgets every directory under the one it removes, one named "..x" too.
    const s = stepDir(root, "s");
    const dots = stepDir(s, "..x");
    removeTree(s);
    assert.throws(() => stepDir(dots, "y"), /no step directory/, "a directory under a removed one is still registered");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read refuses a file past READ_CAP", () => {
  // The first review of PR 260, L3.
  const root = stepRoot("step-cap");
  try {
    createFile(join(root, "at-cap"), "");
    truncateSync(join(root, "at-cap"), READ_CAP);
    assert.equal(readStep(join(root, "at-cap")).length, READ_CAP, "the control: a file of READ_CAP bytes reads");
    createFile(join(root, "past-cap"), "");
    truncateSync(join(root, "past-cap"), READ_CAP + 1);
    assert.throws(() => readStep(join(root, "past-cap")), /larger than/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a root another user owns is never adopted", { skip: typeof process.getuid !== "function" || process.getuid() === 0 ? "the owner check needs a user other than root, on Linux" : false }, () => {
  // The first review of PR 260, L3: /tmp is a real directory, its own real path, root's.
  assert.throws(() => adoptRoot("/tmp"), /is not the step's user's/);
  const mine = realpathSync(mkdtempSync(join(tmpdir(), "mente-owner-")));
  try {
    assert.equal(adoptRoot(mine), mine, "the control: a root of the step's user is adopted");
  } finally {
    rmSync(mine, { recursive: true, force: true });
  }
});

test("on Linux a name holding a backslash, such as ..\\x, lies in its directory", { skip: sep === "/" ? false : "a backslash separates a path's components on Windows" }, () => {
  // The verification of PR 260, L1: under() split a path at either slash, so on Linux, where a
  // backslash is a character of a name, "..\\x" in a child directory was taken for a path above it.
  const root = stepRoot("step-backslash");
  try {
    const c = childDir(root, "c");
    createFile(join(c, "..\\x"), "child's");
    mkdirSync(join(c, "..\\d"));
    assert.throws(() => readStep(join(c, "..\\x")), /only readChild reads/, "readStep of ..\\x in a child directory");
    assert.throws(() => listStep(join(c, "..\\d")), /lies in the child directory/, "listStep of ..\\d in a child directory");
    assert.equal(readChild(join(c, "..\\x")), "child's", "the control: readChild reads it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
