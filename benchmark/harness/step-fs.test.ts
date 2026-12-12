// Tests of benchmark/harness/step-fs.ts, the one door to the file system of every secret step,
// on every platform: the Debuggers job runs them on x86-64 Linux, AArch64 Linux and Windows,
// where the plants below must run (T3, option A, in the gate classes' design: a link, a junction
// and a linked parent directory). The plants that need a process outside node, or a FIFO, are in
// harness.test.ts.

import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { adoptRoot, childDir, createFile, existsStep, freshRoot, identityProblem, kindStep, listStep, READ_CAP, readChild, readStep, realPath, removeTree, replaceFile, seal, sharedStepDir, stepDir } from "./step-fs.ts";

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
    assert.throws(() => createFile(join(s, "a.txt"), "two"), /exists, a link or not/, "createFile over an existing name");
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
    // freshRoot: the root must not exist yet, and is neither a directory step-fs holds nor one under
    // such a directory (the Fable final pass of PR 260, L3).
    assert.throws(() => freshRoot(s), /already holds/, "freshRoot of a step directory");
    assert.throws(() => freshRoot(join(root, "fresh")), /already holds/, "freshRoot under a step directory");
    // A parent the test's user owns and step-fs does not hold, since the system's temporary
    // directory, which root owns on Linux, is no parent step-fs takes.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "mente-step-fs-outside-")));
    mkdirSync(join(outside, "exists"));
    assert.throws(() => freshRoot(join(outside, "exists")), /EEXIST/, "freshRoot of an existing path");
    const fresh = freshRoot(join(outside, "fresh"));
    createFile(join(fresh, "x"), "x");
    assert.equal(kindStep(join(fresh, "x")), "file");
    assert.equal(kindStep(join(fresh, "none")), "none");
    assert.equal(kindStep(fresh), "directory");
    assert.throws(() => readStep(fresh), /no regular file/, "a directory read as a file");
    rmSync(outside, { recursive: true, force: true });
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
      assert.throws(() => createFile(join(c, "s"), "x"), /exists, a link or not/, "a write through the link");
      assert.equal(readFileSync(join(target, "f"), "utf8"), "target");
    }
    // The control: the plain file beside the plants reads.
    assert.equal(readChild(join(c, "plain")), "plain");
    // A step directory reached through a linked parent is never adopted, nor read from as a child's:
    // a path in a child directory is never adopted at all (L3), and a link outside one is refused by
    // the checks of the guard table below.
    assert.throws(() => adoptRoot(join(c, "j")), /already holds/);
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
    assert.throws(() => createFile(join(s, "dj"), "x"), /exists, a link or not/, "a create at a dangling junction");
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
      assert.throws(() => createFile(join(s, "df"), "x"), /exists, a link or not/, "a create at a dangling link to a file");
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

/** step-fs's exports, as a copy of it gives them. */
type StepFs = typeof import("./step-fs.ts");

/**
 * Runs `act` with node's `lstatSync` swapped, through `syncBuiltinESMExports`, for one that calls
 * `hook` with each path just before and just after the real call: what a process racing a create
 * does around its look at the name.
 */
const lstatHooked = <T>(hook: (path: string, when: "before" | "after") => void, act: () => T): T => {
  const real = fs.lstatSync;
  fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
    hook(String(args[0]), "before");
    const r = real(...args);
    hook(String(args[0]), "after");
    return r;
  }) as typeof fs.lstatSync;
  syncBuiltinESMExports();
  try {
    return act();
  } finally {
    fs.lstatSync = real;
    syncBuiltinESMExports();
  }
};

/**
 * Each guard of step-fs, by the exact text that holds it in step-fs.ts, the text that disables it,
 * and its plant, which takes the module and a fresh directory of its own and throws when the guard
 * does not hold (the Fable final pass of PR 260, L1, L3 and L5: the third sighting of a guard no
 * test failed without). The test below runs each plant against step-fs; the one after it runs
 * each against a copy of step-fs with that guard alone disabled, and requires it to fail. A guard
 * added to step-fs gets its entry here, or no test shows that it guards anything.
 */
const GUARDS: { name: string; find: string; replace: string; skip?: string; plant: (m: StepFs, dir: string) => void }[] = [
  {
    name: "createFile opens with wx, which refuses a file made after the look at its name",
    find: 'writeFileSync(vacant(writable(path)), data, { flag: "wx" });',
    replace: 'writeFileSync(vacant(writable(path)), data, { flag: "w" });',
    plant: (m, dir) => {
      const name = join(m.stepDir(m.adoptRoot(dir), "s"), "a");
      let made = false;
      lstatHooked(
        (p, when) => {
          if (when === "after" && p === name && !made) {
            made = true;
            writeFileSync(name, "the other writer's");
          }
        },
        () => assert.throws(() => m.createFile(name, "mine"), (e: NodeJS.ErrnoException) => e.code === "EEXIST"),
      );
      assert.ok(made, "the plant made no file");
      assert.equal(readFileSync(name, "utf8"), "the other writer's");
    },
  },
  {
    name: "replaceFile opens its temporary file with wx, which refuses a file made after the look at its name",
    find: 'writeFileSync(temp, data, { flag: "wx" });',
    replace: 'writeFileSync(temp, data, { flag: "w" });',
    plant: (m, dir) => {
      const name = join(m.stepDir(m.adoptRoot(dir), "s"), "a");
      m.createFile(name, "old");
      let made = "";
      lstatHooked(
        (p, when) => {
          if (when === "after" && made === "" && basename(p).startsWith(".a.tmp-")) {
            made = p;
            writeFileSync(p, "the other writer's");
          }
        },
        () => assert.throws(() => m.replaceFile(name, "new"), (e: NodeJS.ErrnoException) => e.code === "EEXIST"),
      );
      assert.notEqual(made, "", "the plant made no file");
      assert.equal(readFileSync(name, "utf8"), "old");
      assert.equal(readFileSync(made, "utf8"), "the other writer's");
    },
  },
  // L2 of the first review of PR 261: the stop file, created with its content at once.
  {
    name: "publishFile names its writer by lowercase letters, digits and hyphens alone",
    find: 'if (!/^[a-z0-9-]+$/.test(writer)) throw new Error(`step-fs: ${writer} names no writer`);',
    replace: "",
    plant: (m, dir) => {
      const s = m.stepDir(m.adoptRoot(dir), "s");
      assert.throws(() => m.publishFile(join(s, "a"), "1", "../x"), /names no writer/);
    },
  },
  {
    name: "publishFile links its staged file to its name, which fails on a file made there after the look",
    find: "linkSync(staged, p);",
    replace: "renameSync(staged, p);",
    plant: (m, dir) => {
      const name = join(m.stepDir(m.adoptRoot(dir), "s"), "a");
      let made = false;
      lstatHooked(
        (p, when) => {
          if (when === "after" && p === name && !made) {
            made = true;
            writeFileSync(name, "the other writer's");
          }
        },
        () => assert.throws(() => m.publishFile(name, "mine", "w1"), (e: NodeJS.ErrnoException) => e.code === "EEXIST"),
      );
      assert.ok(made, "the plant made no file");
      assert.equal(readFileSync(name, "utf8"), "the other writer's");
    },
  },
  {
    name: "publishFile opens its staged file with wx, which refuses a file made after the look at its name",
    find: 'writeFileSync(staged, data, { flag: "wx" });',
    replace: 'writeFileSync(staged, data, { flag: "w" });',
    plant: (m, dir) => {
      const name = join(m.stepDir(m.adoptRoot(dir), "s"), "a");
      const staged = join(dirname(name), ".a.w1.tmp");
      let made = false;
      lstatHooked(
        (p, when) => {
          if (when === "after" && p === staged && !made) {
            made = true;
            writeFileSync(staged, "the other writer's");
          }
        },
        () => assert.throws(() => m.publishFile(name, "mine", "w1"), (e: NodeJS.ErrnoException) => e.code === "EEXIST"),
      );
      assert.ok(made, "the plant made no file");
      assert.equal(existsSync(name), false, "the file was published from another writer's staged file");
    },
  },
  {
    name: "createFile refuses any entry at its name, a dangling link included, before it opens",
    find: 'writeFileSync(vacant(writable(path)), data, { flag: "wx" });',
    replace: 'writeFileSync(writable(path), data, { flag: "wx" });',
    plant: (m, dir) => {
      const s = m.stepDir(m.adoptRoot(dir), "s");
      const missing = join(dir, "missing");
      symlinkSync(missing, join(s, "dj"), "junction");
      assert.throws(() => m.createFile(join(s, "dj"), "x"), /step-fs: .* exists, a link or not/);
      assert.equal(existsSync(missing), false, "the create made the link's target");
    },
  },
  {
    name: "replaceFile refuses any entry at its temporary name before it opens",
    find: "const temp = vacant(join(dirname(p), `.${basename(p)}.tmp-${counter++}`));",
    replace: "const temp = join(dirname(p), `.${basename(p)}.tmp-${counter++}`);",
    plant: (m, dir) => {
      const name = join(m.stepDir(m.adoptRoot(dir), "s"), "a");
      m.createFile(name, "old");
      const missing = join(dir, "missing");
      let planted = false;
      lstatHooked(
        (p, when) => {
          if (when === "before" && !planted && basename(p).startsWith(".a.tmp-")) {
            planted = true;
            symlinkSync(missing, p, "junction");
          }
        },
        () => assert.throws(() => m.replaceFile(name, "new"), /step-fs: .* exists, a link or not/),
      );
      assert.equal(readFileSync(name, "utf8"), "old");
      assert.equal(existsSync(missing), false, "the create made the link's target");
    },
  },
  {
    name: "a read refuses a file other than the one its lstat showed",
    find: 'if (problem !== "") throw new Error(`step-fs: ${path}: ${problem}`);',
    replace: "if (false) throw new Error(`step-fs: ${path}: ${problem}`);",
    plant: (m, dir) => {
      const name = join(m.childDir(m.adoptRoot(dir), "c"), "name");
      m.createFile(name, "first");
      const other = join(dir, "other");
      writeFileSync(other, "swapped");
      assert.throws(() => racing(() => renameSync(other, name), () => m.readChild(name)), /changed while it was opened, or was reached through a link/);
    },
  },
  {
    name: "a read opens with O_NOFOLLOW, which refuses a link renamed onto its name after its lstat",
    find: '(typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0)',
    replace: "0",
    skip: typeof fs.constants.O_NOFOLLOW === "number" ? undefined : "the platform defines no O_NOFOLLOW, and the identity check holds the read",
    plant: (m, dir) => {
      const name = join(m.childDir(m.adoptRoot(dir), "c"), "name");
      m.createFile(name, "first");
      const target = join(dir, "target");
      writeFileSync(target, "target");
      const link = join(dir, "link");
      symlinkSync(target, link, "file");
      assert.throws(() => racing(() => renameSync(link, name), () => m.readChild(name)), (e: NodeJS.ErrnoException) => e.code === "ELOOP");
    },
  },
  {
    name: "a root is its own real path, with no link above it",
    find: "if (realpathSync(path) !== path) throw new Error(",
    replace: "if (false) throw new Error(",
    plant: (m, dir) => {
      const real = join(dir, "real");
      mkdirSync(join(real, "x"), { recursive: true });
      symlinkSync(real, join(dir, "j"), "junction");
      assert.throws(() => m.adoptRoot(join(dir, "j", "x")), /not its real path/);
    },
  },
  {
    name: "adoptRoot checks the parent of a root it makes before it makes it",
    find: '    checkDirectory(dirname(root), "the parent of the root");\n    // The shards of one bench step',
    replace: "    // The shards of one bench step",
    plant: (m, dir) => {
      const real = join(dir, "real");
      mkdirSync(real);
      symlinkSync(real, join(dir, "j"), "junction");
      assert.throws(() => m.adoptRoot(join(dir, "j", "new")), /the parent of the root/);
      assert.equal(existsSync(join(real, "new")), false, "the root was made through the link");
    },
  },
  {
    name: "a sealed child directory takes no write",
    find: '(entry.kind === "child" && entry.sealed)',
    replace: "false",
    plant: (m, dir) => {
      const c = m.seal(m.childDir(m.adoptRoot(dir), "c"));
      assert.throws(() => m.createFile(join(c, "f"), "x"), /writes nothing in it/);
      assert.equal(existsSync(join(c, "f")), false);
    },
  },
  {
    name: "a path below a child directory is the child's, read only by readChild",
    find: 'return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);',
    replace: "return false;",
    plant: (m, dir) => {
      const c = m.childDir(m.adoptRoot(dir), "c");
      mkdirSync(join(c, "sub"));
      writeFileSync(join(c, "sub", "f"), "the child's");
      assert.throws(() => m.readStep(join(c, "sub", "f")), /only readChild reads/);
    },
  },
  {
    name: "a root is neither a directory step-fs holds nor one under such a directory",
    find: "if (dir === root || under(dir, root)) throw",
    replace: "if (false) throw",
    plant: (m, dir) => {
      const c = m.seal(m.childDir(m.adoptRoot(dir), "c"));
      assert.throws(() => m.adoptRoot(c), /already holds/);
      mkdirSync(join(c, "in"));
      assert.throws(() => m.adoptRoot(join(c, "in")), /already holds/);
      assert.throws(() => m.freshRoot(join(c, "new")), /already holds/);
      assert.equal(existsSync(join(c, "new")), false);
    },
  },
  {
    name: "a directory is made only in a step directory",
    find: 'if (registry.get(p)?.kind !== "step") throw new Error(`step-fs: ${p} is no step directory, so the step makes',
    replace: "if (false) throw new Error(`",
    plant: (m, dir) => {
      const c = m.childDir(m.adoptRoot(dir), "c");
      assert.throws(() => m.stepDir(c, "x"), /no step directory/);
      assert.equal(existsSync(join(c, "x")), false);
    },
  },
  {
    name: "a directory's name is one component of a path",
    find: 'if (name === "" || name === "." || name === ".." ||',
    replace: "if (false &&",
    plant: (m, dir) => {
      const root = m.adoptRoot(dir);
      for (const name of ["..", "a/b"]) assert.throws(() => m.stepDir(root, name), /one component/, name);
    },
  },
  {
    name: "the identity check refuses an identity that is not given as bigints",
    find: 'if (typeof s.dev !== "bigint" || typeof s.ino !== "bigint") return',
    replace: "if (false) return",
    plant: (m) => {
      const id = { dev: 1, ino: 1, isFile: () => true };
      assert.notEqual(m.identityProblem(id, id), "");
    },
  },
  {
    name: "the identity check refuses an inode of 0",
    find: "if (s.ino === 0n) return",
    replace: "if (false) return",
    plant: (m) => {
      const id = { dev: 1n, ino: 0n, isFile: () => true };
      assert.notEqual(m.identityProblem(id, id), "");
    },
  },
  {
    name: "a read refuses a file past READ_CAP",
    find: "if (stat.size > BigInt(READ_CAP)) throw",
    replace: "if (false) throw",
    plant: (m, dir) => {
      const name = join(m.childDir(m.adoptRoot(dir), "c"), "big");
      m.createFile(name, "");
      truncateSync(name, m.READ_CAP + 1);
      assert.throws(() => m.readChild(name), /larger than/);
    },
  },
  {
    name: "a root's directory must exist",
    find: 'if (stat === undefined) throw new Error(`step-fs: ${what} ${path} does not exist`);',
    replace: "if (false) throw new Error('');",
    plant: (m, dir) => {
      assert.throws(() => m.freshRoot(join(dir, "no", "root")), /the parent of the root .* does not exist/);
    },
  },
  {
    name: "a root is a directory, never a link or a file",
    find: "if (stat.isSymbolicLink() || !stat.isDirectory()) throw",
    replace: "if (false) throw",
    plant: (m, dir) => {
      const file = join(dir, "file");
      writeFileSync(file, "not a directory");
      assert.throws(() => m.adoptRoot(file), /is a link or no directory/);
    },
  },
  {
    name: "a root is the step's user's",
    find: "if (typeof process.getuid === \"function\" && stat.uid !== process.getuid()) throw",
    replace: "if (false) throw",
    skip: typeof process.getuid === "function" && process.getuid() !== 0 ? undefined : "no directory of another user to plant: the platform has no uids, or the test runs as root",
    plant: (m) => {
      assert.throws(() => m.adoptRoot("/"), /is not the step's user's/);
    },
  },
  {
    name: "only a child directory is sealed",
    find: 'if (registry.get(d)?.kind !== "child") throw',
    replace: "if (false) throw",
    plant: (m, dir) => {
      const s = m.stepDir(m.adoptRoot(dir), "s");
      assert.throws(() => m.seal(s), /no child directory/);
      m.createFile(join(s, "f"), "the step's");
    },
  },
  {
    name: "a file is written only in a directory step-fs holds",
    find: 'if (entry === undefined || (entry.kind',
    replace: 'if (entry !== undefined && (entry.kind',
    plant: (m, dir) => {
      assert.throws(() => m.createFile(join(dir, "f"), "x"), /writes nothing in it/);
      assert.equal(existsSync(join(dir, "f")), false);
    },
  },
  {
    name: "a create refuses a name where anything stands",
    find: "if (lstatSync(p, { throwIfNoEntry: false }) !== undefined) throw",
    replace: "if (false) throw",
    plant: (m, dir) => {
      const name = join(m.stepDir(m.adoptRoot(dir), "s"), "a");
      m.createFile(name, "first");
      assert.throws(() => m.createFile(name, "second"), /exists, a link or not/);
      assert.equal(readFileSync(name, "utf8"), "first");
    },
  },
  {
    name: "a read takes only what its lstat shows to be a regular file",
    find: "if (!seen.isFile()) throw",
    replace: "if (false) throw",
    plant: (m, dir) => {
      const c = m.childDir(m.adoptRoot(dir), "c");
      mkdirSync(join(c, "d"));
      assert.throws(() => m.readChild(join(c, "d")), /is a link or no regular file/);
    },
  },
  {
    name: "readStep reads nothing in a child directory",
    find: 'if (child !== undefined) throw new Error(`step-fs: ${p} lies in',
    replace: "if (false) throw new Error(`",
    plant: (m, dir) => {
      const c = m.childDir(m.adoptRoot(dir), "c");
      m.createFile(join(c, "f"), "the child's");
      assert.throws(() => m.readStep(join(c, "f")), /only readChild reads/);
    },
  },
  {
    name: "readChild reads only in a child directory",
    find: 'if (registry.get(dirname(p))?.kind !== "child") throw',
    replace: "if (false) throw",
    plant: (m, dir) => {
      const s = m.stepDir(m.adoptRoot(dir), "s");
      m.createFile(join(s, "f"), "the step's");
      assert.throws(() => m.readChild(join(s, "f")), /is no child directory/);
    },
  },
  {
    name: "listStep lists nothing in a child directory",
    find: 'if (child !== undefined) throw new Error(`step-fs: ${d} lies in',
    replace: "if (false) throw new Error(`",
    plant: (m, dir) => {
      const c = m.childDir(m.adoptRoot(dir), "c");
      mkdirSync(join(c, "sub"));
      assert.throws(() => m.listStep(join(c, "sub")), /lies in the child directory/);
    },
  },
  {
    name: "removeTree removes only a directory step-fs holds",
    find: "if (!registry.has(d)) throw",
    replace: "if (false) throw",
    plant: (m, dir) => {
      mkdirSync(join(dir, "other"));
      assert.throws(() => m.removeTree(join(dir, "other")), /no directory the step made/);
      assert.equal(existsSync(join(dir, "other")), true);
    },
  },
  {
    name: "a shared directory is made only in a step directory",
    find: 'if (registry.get(p)?.kind !== "step") throw new Error(`step-fs: ${p} is no step directory, so the step shares',
    replace: "if (false) throw new Error(`",
    plant: (m, dir) => {
      const c = m.childDir(m.adoptRoot(dir), "c");
      assert.throws(() => m.sharedStepDir(c, "x"), /shares no directory in it/);
      assert.equal(existsSync(join(c, "x")), false);
    },
  },
  {
    name: "a shared directory is never one step-fs already holds",
    find: "if (registry.has(dir)) throw",
    replace: "if (false) throw",
    plant: (m, dir) => {
      const root = m.adoptRoot(dir);
      const c = m.seal(m.childDir(root, "c"));
      assert.throws(() => m.sharedStepDir(root, "c"), /already holds/);
      assert.throws(() => m.createFile(join(c, "f"), "x"), /writes nothing in it/);
    },
  },
];

/**
 * The refusals of step-fs that no entry of GUARDS holds: each line of its source that throws must
 * hold the text of an entry, so that a guard added without its plant fails the test below (the
 * verification of the final pass of PR 260, V1: a refusal lost its plant when another came before
 * it, and the table was complete by review only).
 */
function unplanted(source: string): string[] {
  const finds = GUARDS.flatMap((g) => g.find.split("\n").map((x) => x.trim()));
  return source
    .split("\n")
    .filter((l) => l.includes("throw new Error("))
    .filter((l) => !finds.some((x) => l.includes(x)))
    .map((l) => l.trim());
}

/** A fresh directory for one plant, its real path, under the system's temporary directory. */
const plantDir = () => realpathSync(mkdtempSync(join(tmpdir(), "mente-guard-")));

test("a directory the processes of a step share is made by the first and taken by the next, never through a link", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mente-shared-")));
  try {
    const root = adoptRoot(dir);
    const first = sharedStepDir(root, "runs");
    createFile(join(first, "a"), "the first's");
    // Another process of the step makes or takes the same directory: here, the same name made
    // before this process asks for it.
    mkdirSync(join(root, "held-out"));
    const taken = sharedStepDir(root, "held-out");
    createFile(join(taken, "b"), "the next's");
    assert.equal(readStep(join(taken, "b")), "the next's");
    // A link at the name is no shared directory, and nothing is written through it.
    const real = join(dir, "real");
    mkdirSync(real);
    symlinkSync(real, join(root, "linked"), "junction");
    assert.throws(() => sharedStepDir(root, "linked"), /is a link or no directory|not its real path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each guard of step-fs holds against its plant", async () => {
  const m = await import("./step-fs.ts");
  for (const g of GUARDS) {
    if (g.skip !== undefined) continue;
    const dir = plantDir();
    try {
      g.plant(m, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("each guard of step-fs, disabled alone in a copy of it, lets its plant fail", async () => {
  const source = readFileSync(new URL("./step-fs.ts", import.meta.url), "utf8");
  assert.deepEqual(unplanted(source), [], "a refusal of step-fs has no entry in GUARDS");
  assert.deepEqual(unplanted(`${source}\nif (x) throw new Error("a new refusal");\n`), ['if (x) throw new Error("a new refusal");'], "the rule passes a refusal with no entry");
  for (const g of GUARDS) {
    assert.equal(source.split(g.find).length, 2, `${g.name}: its text is not in step-fs.ts exactly once`);
    if (g.skip !== undefined) continue;
    const copyDir = plantDir();
    const dir = plantDir();
    try {
      const copy = join(copyDir, "step-fs.ts");
      writeFileSync(copy, source.replace(g.find, () => g.replace));
      const m = (await import(pathToFileURL(copy).href)) as StepFs;
      assert.throws(() => g.plant(m, dir), `${g.name}: its plant passes with the guard disabled`);
    } finally {
      rmSync(copyDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
