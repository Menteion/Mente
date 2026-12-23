// The workflow policy's reading of the repository (README.md in this directory): its root, its
// files as git tracks them and the commit checked out, from the collector's facts.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_TIME_CODE, CRATES_IO, approvedCrates, listedMembers, lockPackages, lockProblems, main as buildTimeCode, metadataProblems, toolchainProblems } from "../lib/build-time-code.mjs";
/// .github/scripts, the directory every path the policy names from here is relative to: this module
/// lies in its policy/ directory.
export const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT = path.resolve(HERE, "../..");
export const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
/// The commit checked out at `root`, read from its .git as git keeps it: a directory or, in a
/// worktree, a file naming one, whose HEAD is a commit or a ref, found loose or packed, in it or in
/// the common directory its `commondir` names. The policy starts no process (policy-runtime-judge),
/// so it reads this from the files.
export function gitHead(root) {
  let gitDir = path.join(root, ".git");
  if (fs.statSync(gitDir).isFile()) gitDir = path.resolve(root, fs.readFileSync(gitDir, "utf8").replace(/^gitdir:\s*/, "").trim());
  const commonFile = path.join(gitDir, "commondir");
  const common = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim()) : gitDir;
  const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
  if (ref === undefined) return head;
  for (const dir of [gitDir, common]) {
    const loose = path.join(dir, ref);
    if (fs.existsSync(loose)) return fs.readFileSync(loose, "utf8").trim();
  }
  const packed = path.join(common, "packed-refs");
  const line = fs.existsSync(packed) ? fs.readFileSync(packed, "utf8").split(/\r?\n/).find((l) => l.endsWith(` ${ref}`)) : undefined;
  if (line === undefined) throw new Error(`${root}: HEAD names ${ref}, which no ref file holds`);
  return line.split(" ")[0];
}

/// What .github/scripts/policy-collect.mjs gave the policy, run just before it (the Documentation
/// job's step, and npm run test:ci): the files git tracks and the milestones' facts. Refused when
/// they are of another commit than the one checked out, so that no stale facts pass; and the stripped
/// text of each tracked TypeScript file.
export const FACTS_FILE = path.join(ROOT, "target", "policy-facts.json");
/// The collector's facts from their text, refused unless they are of `head` and whole: an object
/// whose files and tags are names, each a string that is not empty, and whose base is a full commit
/// id, so that nothing the policy reads from them is of another type than it expects (the review of
/// 100e1e5).
/// Whether the facts hold the stripped text of each tracked TypeScript file, exactly those, each a
/// string or null (the stripper refused it).
const stripped = (facts) => {
  const s = facts.stripped;
  if (s === null || typeof s !== "object" || Array.isArray(s) || !Array.isArray(facts.tracked)) return false;
  const want = facts.tracked.filter((f) => typeof f === "string" && f.endsWith(".ts"));
  const keys = Object.keys(s);
  return keys.length === want.length && want.every((f) => Object.hasOwn(s, f) && (s[f] === null || typeof s[f] === "string"));
};
/// The paths the index may hold: ASCII over a set with no `~`, which every 8.3 short name holds, no
/// `:`, space or backslash; and segments of Windows' reserved device names, by their stem.
const INDEX_NAME = /^[A-Za-z0-9_./-]+$/;
const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/// The problems of the index, from the collector's `tracked` and `modes` (lib/git-index.mjs), so
/// that every path the policy reads is one regular file, read as the same bytes, on every checkout
/// (the design of 274's S1, A1, as its review changed it, D1 and V1). Refused: an entry other than a
/// regular file at stage 0 (a link, which fs follows; a submodule; a conflict); a path outside
/// INDEX_NAME, with an empty segment, a segment ending in `.` or a reserved device name; and two
/// members equal but for ASCII case in the one set of every path and every directory prefix, which a
/// case-insensitive checkout writes as one file (a twin, or a file beside a directory of its name).
/// It reads only the index, never the disk: git's index is what every runner checks out.
export function indexProblems(tracked, modes) {
  if (modes === null || typeof modes !== "object" || Array.isArray(modes)) return ["the index's modes are not an object"];
  const problems = [];
  const paths = new Set(tracked);
  if (paths.size !== tracked.length) problems.push("a path tracked twice");
  for (const f of Object.keys(modes)) if (!paths.has(f)) problems.push(`${f}: a mode of no tracked path`);
  const members = new Set();
  for (const f of tracked) {
    if (!Object.hasOwn(modes, f)) problems.push(`${f}: no mode in the index`);
    else if (!/^10(0644|0755) 0$/.test(modes[f])) problems.push(`${f}: ${modes[f]}, not a regular file at stage 0 (a link, a submodule or a conflict), which node and a checkout read as another file`);
    const segments = f.split("/");
    if (!INDEX_NAME.test(f) || segments.some((s) => s === "" || s.endsWith("."))) problems.push(`${f}: a path outside [A-Za-z0-9_./-] or with a segment empty or ending in ".", which a checkout may write as another file (an 8.3 short name holds ~)`);
    else if (segments.some((s) => DEVICE.test(s.split(".")[0]))) problems.push(`${f}: a reserved device name of Windows as a segment`);
    for (let k = 1; k <= segments.length; k++) members.add(segments.slice(0, k).join("/"));
  }
  // One set of every path and every directory prefix, so that a file beside a directory of its
  // name in another case is a pair as much as two files are (V1).
  const folded = new Map();
  for (const member of members) {
    const key = member.replace(/[A-Z]/g, (c) => c.toLowerCase());
    if (folded.has(key)) problems.push(`${member} and ${folded.get(key)}: equal but for case, one file or directory on a case-insensitive checkout`);
    else folded.set(key, member);
  }
  return problems;
}
export function readFacts(text, head) {
  if (text === null) throw new Error("no facts from the collector: run node .github/scripts/policy-collect.mjs first, as npm run test:ci does");
  const facts = JSON.parse(text);
  if (facts === null || typeof facts !== "object" || Array.isArray(facts)) throw new Error("the collector's facts are not an object: run node .github/scripts/policy-collect.mjs again");
  if (facts.head !== head) throw new Error(`the collector's facts are of ${facts.head}, not of ${head}, the commit checked out: run node .github/scripts/policy-collect.mjs again, as npm run test:ci does`);
  const names = (list) => Array.isArray(list) && list.every((name) => typeof name === "string" && name !== "");
  const whole =
    names(facts.tracked) &&
    facts.tracked.length > 0 &&
    typeof facts.base === "string" &&
    /^[0-9a-f]{40}$/.test(facts.base) &&
    names(facts.tags) &&
    typeof facts.baseRoadmap === "string" &&
    facts.modes !== null &&
    typeof facts.modes === "object" &&
    !Array.isArray(facts.modes) &&
    stripped(facts);
  if (!whole) throw new Error("the collector's facts are not whole: run node .github/scripts/policy-collect.mjs again");
  const index = indexProblems(facts.tracked, facts.modes);
  if (index.length > 0) throw new Error(`the index holds what the policy cannot read as one file on every checkout: ${index[0]}`);
  return facts;
}
export const FACTS = readFacts(fs.existsSync(FACTS_FILE) ? fs.readFileSync(FACTS_FILE, "utf8") : null, gitHead(ROOT));

/// A module's text as node runs it: a TypeScript file's as the collector stripped it of its types
/// (policy-collect.mjs, with node's own stripper, which keeps every line and column), any other's as
/// it is. A TypeScript file the stripper refused, or one the facts do not hold, is refused.
export function moduleSource(file) {
  if (!file.endsWith(".ts")) return read(file);
  const text = FACTS.stripped[file];
  if (typeof text !== "string") throw new Error(`${file}: no text stripped of its types in the collector's facts, which refused it or do not hold it`);
  return text;
}

export let trackedCache;
export function tracked() {
  trackedCache ??= new Set(FACTS.tracked);
  return trackedCache;
}
export const filesUnder = (dir) => [...tracked()].filter((f) => f.startsWith(`${dir}/`));

/// Every tracked file that starts with `#!` under a name other than *.sh, with its first line. A
/// shell file is named *.sh or stands here, so each reader of the shell files asks isShellFile, and
/// none asks a pattern of its own (the review of 289, F1). Review alone holds what is left, a
/// file of another name with no `#!`, which a line starts as `bash x` or sources.
export const SHEBANG_FILES = new Map([
  ["tools/gate-entries/hooks/pre-push", "#!/bin/sh"],
  ["tools/git-hooks/pre-push", "#!/bin/sh"],
  ...["capped", "cargo", "git-hooks/pre-push", "mn", "push-guard", "quick", "raw-build-guard"].map((f) => [`tools/${f}.mjs`, "#!/usr/bin/env node"]),
]);
/// The files of SHEBANG_FILES a shell reads: each line there is node's or sh's own, exactly.
export const HOOKS = [...SHEBANG_FILES].filter(([, line]) => line !== "#!/usr/bin/env node").map(([f]) => f);
export const isShellFile = (f) => f.endsWith(".sh") || HOOKS.includes(f);

/// A line of the TOML subset the policy reads, without its trailing comment and the whitespace
/// around it: everything from the first `#` outside a string on goes.
export function uncomment(line) {
  let quote = null;
  for (let k = 0; k < line.length; k++) {
    const c = line[k];
    if (quote !== null) {
      if (c === "\\" && quote === '"') k++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, k).trim();
  }
  return line.trim();
}

/// A file of the TOML subset the policy reads: its tables in order, each with its keys and their
/// values as written. nextest and rustup at most warn about a key they do not know, and TOML has
/// spellings a narrower reader would pass over (quoted and dotted keys, a key before the first
/// table), so every line must be a blank, a comment, a table's header, a bare `key = value`, or a
/// line of a `"""` string, each with an optional trailing comment. Any other line is an error
/// rather than a line skipped, and so is a table or a key twice.
export function tomlSubset(text, file) {
  const tables = [];
  const lines = text.split(/\r?\n/);
  let current = null;
  const fail = (k, why) => {
    throw new Error(`${file}:${k + 1}: ${why}: ${lines[k]}`);
  };
  for (let k = 0; k < lines.length; k++) {
    const line = uncomment(lines[k]);
    if (line === "") continue;
    const header = /^(\[\[?)([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*)(\]\]?)$/.exec(line);
    if (header) {
      const array = header[1] === "[[";
      if (array !== (header[3] === "]]")) fail(k, "a header whose brackets do not match");
      if (tables.some((t) => t.name === header[2] && (!array || !t.array))) fail(k, "a table twice");
      current = { name: header[2], array, keys: new Map() };
      tables.push(current);
      continue;
    }
    const entry = /^([a-z][a-z0-9-]*) = (.+)$/.exec(line);
    if (!entry) fail(k, "not a line the policy reads");
    if (current === null) fail(k, "a key outside any table");
    if (current.keys.has(entry[1])) fail(k, "a key twice");
    let value = entry[2];
    if (value.startsWith('"""')) {
      const start = k;
      value = lines[k].slice(lines[k].indexOf('"""'));
      while (value.indexOf('"""', 3) < 0) {
        if (++k >= lines.length) fail(start, "a string never closed");
        value += `\n${lines[k]}`;
      }
      const end = value.indexOf('"""', 3);
      if (uncomment(value.slice(end + 3)) !== "") fail(k, "more after the string's end");
      value = value.slice(0, end + 3);
    }
    current.keys.set(entry[1], value);
  }
  return tables;
}

export const strings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");

/// The digest a pin holds: SHA-256 of the text, Windows line ends read as Unix ones.
export const digest = (text) => crypto.createHash("sha256").update(String(text).replace(/\r\n/g, "\n")).digest("hex");

/// The workspace's members, each with the members it depends on by path.
export function workspace() {
  // Every member the root manifest lists, in either quote, comments aside; a glob is refused,
  // since cargo would expand it to members this list never names (lib/build-time-code.mjs, which
  // also holds the list against the packages cargo itself reads).
  const members = listedMembers(read("Cargo.toml"));
  assert.ok(members.length > 0, "Cargo.toml lists no workspace members");
  const crates = new Map();
  for (const dir of members) {
    const manifest = read(`${dir}/Cargo.toml`);
    const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(manifest)?.[1];
    const deps = [...manifest.matchAll(/^\s*([\w-]+)\s*=\s*\{[^}]*\bpath\s*=\s*"([^"]+)"/gm)].map((m) => path.posix.normalize(path.posix.join(dir, m[2])));
    crates.set(name, { dir, deps });
  }
  return crates;
}
