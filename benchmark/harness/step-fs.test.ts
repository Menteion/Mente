// Tests of benchmark/harness/step-fs.ts, the one door to the file system of every secret step,
// on every platform: tools/quick.mjs runs them on the Windows laptop through npm run test:harness,
// the Harness job on Linux, and the Debuggers job on Windows, where the plants below must run
// (T3, option A, in the gate classes' design: a link, a junction and a linked parent directory). The plants that need a process outside node, or a FIFO, are in harness.test.ts.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adoptRoot, childDir, createFile, existsStep, freshRoot, identityProblem, kindStep, listStep, readChild, readStep, realPath, removeTree, replaceFile, seal, stepDir } from "./step-fs.ts";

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
