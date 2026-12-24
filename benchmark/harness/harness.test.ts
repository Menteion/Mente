// Tests of the benchmark harness's task reader, signature mapping and prompts, with no network.
// Its Rust and Odin rendering and the measured-run driver's parts are tested here too, with no
// toolchain: the workflow "Harness" builds and runs the fixtures through rustc and odin.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { inspect } from "node:util";
import { budgetedCall, callCost, KNOWN_MODELS, MAX_IN_FLIGHT, MAX_TOKENS, NETWORK_RETRIES, NetworkError, parseModels, requestBody, reserve, RunAnomaly, send, settle, thinkingCarried, worstCost, type Budget, type Usage } from "./api.ts";
import { Broker, httpPost, LOG_LINE_MAX, lineReader, logLine, readLimits, scrub, serve, shape, thinkingBlocks, unpricedField, usageCost, utf8Length, worstCost as brokerWorst, wrongModel, type Answer, type Price } from "./broker.ts";
import { merge, RUN_FIELDS } from "./bench-merge.ts";
import { buildPlan, parseShard, planDigest, planOptions, shareOf, type Spec } from "./bench-plan.ts";
import { BrokerBroken, BrokerRefused, refusalOf } from "./brokered.ts";
import { connectBroker } from "./step-net.ts";
import { readingLines, regionProblems, trapLines } from "../../.github/scripts/policy/handler-region.mjs";
import { HELD_OUT_LEFT_STEP, RECORD_SOURCES, REMOVE_HELD_OUT_STEP } from "../../.github/scripts/policy/secrets.mjs";
import { adoptRoot, childDir, createFile, kindStep, listStep, publishFile, readChild, readStep, replaceFile, stepDir } from "./step-fs.ts";
import {
  BASH,
  CANARY_SHELL,
  REPOSITORY,
  RUST_FLAGS,
  SANDBOX,
  SANDBOX_CONF,
  caseResult,
  checkUnderRuns,
  childEnv,
  cleanOutput,
  failureClass,
  formOf,
  readSandboxRoots,
  sandboxRoots,
  insideAny,
  menteCaseResult,
  mnReport,
  namedCommand,
  outputOf,
  printedOutcome,
  programPathProblem,
  RECORDED_DIAGNOSTICS,
  RECORDED_GOT,
  recordedCases,
  recordedDiagnostics,
  recordedText,
  runProcess,
  sandboxed,
  toolchainRustc,
  trapText,
  verdictOf,
  type Fixed,
  type Proc,
} from "./build.ts";
import {
  contractExpr,
  examplesBlock,
  expectedParts,
  odinDecl,
  odinProgram,
  odinSignature,
  odinType,
  parseCall,
  parseSignature,
  parseType,
  parseTypes,
  parseValue,
  rustDecl,
  rustProgram,
  rustSignature,
  rustType,
  splitTop,
} from "./languages.ts";
import { failureText, feedbackFor, hasTodoIn, systemPromptFor, userPromptFor, withoutFrontMatter } from "./prompts.ts";
import { failureOf, firstFailure, HeldOutError, heldOut, heldOutAsync, median, summarize, type RunRecord } from "./report.ts";
import { own, setOwn } from "../own.mjs";
import {
  benchmarkTasks,
  extractProgram,
  feedbackPrompt,
  hasTodo,
  heldOutTasks,
  outcome,
  parseCase,
  menteSignature,
  menteType,
  parseTask,
  preliminaryTasks,
  systemPrompt,
  userPrompt,
} from "./tasks.ts";

const TASK = `---
id: clamp
milestone: M1
core: false
set: public
kind: solve
---

# Clamp to a range

## Task

Return \`x\` limited to the range.

## Signature

    clamp(x: i32, lo: i32, hi: i32) -> i32
    requires lo <= hi
    ensures lo <= result and result <= hi

## Examples

    clamp(5, 0, 10) == 5

## Hidden tests

    clamp(0, 0, 0) == 0
`;

test("a task's sections are read, and the hidden tests are not among the examples", () => {
  const task = parseTask(TASK);
  assert.equal(task.id, "clamp");
  assert.equal(task.milestone, "M1");
  assert.equal(task.set, "public");
  assert.equal(task.kind, "solve");
  assert.equal(task.title, "Clamp to a range");
  assert.equal(task.description, "Return `x` limited to the range.");
  assert.deepEqual(task.signature, [
    "clamp(x: i32, lo: i32, hi: i32) -> i32",
    "requires lo <= hi",
    "ensures lo <= result and result <= hi",
  ]);
  assert.deepEqual(task.examples, ["clamp(5, 0, 10) == 5"]);
  assert.throws(() => parseTask("# no front matter"));
});

test("a neutral signature is written as a Mente header", () => {
  assert.equal(
    menteSignature(parseTask(TASK).signature),
    "pub fn clamp(x: i32, lo: i32, hi: i32) -> i32\n  requires lo <= hi\n  ensures lo <= result and result <= hi",
  );
  assert.equal(menteSignature(["index_of_max(a: [8]i32) -> usize in 0..8"]), "pub fn index_of_max(a: [8]i32) -> usize[0..8]");
  assert.equal(menteSignature(["percent(p: u32, w: u32) -> u32 in 0..=100"]), "pub fn percent(p: u32, w: u32) -> u32[0..=100]");
  assert.equal(menteSignature(["reverse_in_place(mut a: [10]i32)"]), "pub fn reverse_in_place(mut a: [10]i32)");
  assert.equal(menteSignature(["f(x: i8 in -5..5) -> bool"]), "pub fn f(x: i8[-5..5]) -> bool");
  assert.equal(menteSignature(["now() -> u64"]), "pub fn now() -> u64");
  assert.throws(() => menteSignature(["not a signature"]));
  assert.throws(() => menteSignature(["f(x i32)"]));
  assert.throws(() => menteSignature(["f(x: i32)", "returns x"]));
  assert.throws(() => menteType("string"), /not a type M1 has/);
  assert.equal(menteType("[2][3]u8"), "[2][3]u8");
});

test("every public M1 solve task has a signature M1 can write", () => {
  const dir = "benchmark/tasks";
  const tasks = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => parseTask(readFileSync(join(dir, f), "utf8")))
    .filter((t) => t.milestone === "M1" && t.set === "public" && t.kind === "solve");
  assert.ok(tasks.length > 0);
  for (const task of tasks) {
    assert.match(menteSignature(task.signature), /^pub fn \w+\(/, task.id);
  }
});

test("a preliminary run takes the public M1 solve tasks, the core ones, the others or those named", () => {
  const dir = "benchmark/tasks";
  const all = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => parseTask(readFileSync(join(dir, f), "utf8")));
  const core = preliminaryTasks(all, "core");
  const others = preliminaryTasks(all, "non-core");
  assert.deepEqual(
    preliminaryTasks(all, "spiral, bucket").map((t) => t.id).sort(),
    ["bucket", "spiral"],
  );
  assert.throws(() => preliminaryTasks(all, "spiral,parse-u32"), /parse-u32/);
  assert.throws(() => preliminaryTasks(all, "step-up"), /step-up/);
  assert.ok(core.some((t) => t.id === "gcd"));
  assert.ok(others.some((t) => t.id === "lower-bound"));
  for (const [tasks, mark] of [
    [core, true],
    [others, false],
  ] as const) {
    for (const t of tasks) {
      assert.deepEqual([t.milestone, t.set, t.kind, t.core], ["M1", "public", "solve", mark], t.id);
    }
  }
  const solve = all.filter((t) => t.milestone === "M1" && t.set === "public" && t.kind === "solve");
  assert.equal(core.length + others.length, solve.length);
  const adversarial = all.filter((t) => t.kind === "adversarial").map((t) => t.id);
  assert.ok(adversarial.length > 0);
  assert.ok([...core, ...others].every((t) => !adversarial.includes(t.id)));
});

test("the program is the reply's first fenced block, or the whole reply", () => {
  assert.equal(extractProgram("Here:\n```mente\npub fn f() = 1\n```\nDone."), "pub fn f() = 1\n");
  assert.equal(extractProgram("```\npub fn g() = 2\n```"), "pub fn g() = 2\n");
  assert.equal(extractProgram("pub fn h() = 3"), "pub fn h() = 3\n");
});

test("the prompts carry the card, the signature and the examples, and no hidden test", () => {
  assert.match(systemPrompt("  CARD TEXT  \n"), /Use only what it describes\.\n\nCARD TEXT$/);
  const user = userPrompt(parseTask(TASK));
  assert.match(user, /^# Clamp to a range\n/);
  assert.match(user, /```mente\npub fn clamp\(x: i32, lo: i32, hi: i32\) -> i32\n {2}requires lo <= hi/);
  assert.match(user, /clamp\(5, 0, 10\) == 5/);
  assert.doesNotMatch(user, /clamp\(0, 0, 0\)/);
});

test("a task's core mark and hidden tests are read", () => {
  const task = parseTask(TASK);
  assert.equal(task.core, false);
  assert.deepEqual(task.hidden, ["clamp(0, 0, 0) == 0"]);
  assert.equal(parseTask(TASK.replace("core: false", "core: true")).core, true);
  // A retired task says so in its front matter, with or without a reason, and none other is.
  assert.equal(task.retired, false);
  assert.equal(parseTask(TASK.replace("core: false", "core: false\nretired: 2026-11-16 Changing the corpus")).retired, true);
  assert.equal(parseTask(TASK.replace("core: false", "core: false\nretired:")).retired, true);
  assert.equal(parseTask(TASK.replace("# Clamp to a range", "# Clamp to a range\n\nretired: in the body, not the front matter")).retired, false);
  // And a measured run gives the agents no retired task, public or held out.
  const of = (id: string, more = "") => parseTask(TASK.replace("id: clamp", `id: ${id}`).replace("core: false", `core: false${more}`));
  const tasks = [of("kept"), of("gone", "\nretired: 2026-11-16 broken"), { ...of("later"), milestone: "M2" }];
  assert.deepEqual(benchmarkTasks(tasks, "M1", "all").map((x) => x.id), ["kept"]);
  assert.deepEqual(benchmarkTasks(tasks, "M1", "kept").map((x) => x.id), ["kept"]);
  assert.throws(() => benchmarkTasks(tasks, "M1", "gone"), /no public M1 task gone/);
  assert.throws(() => benchmarkTasks(tasks, "M1", "kept, nothing"), /no public M1 task nothing/);
  const held = [{ ...of("h1"), set: "held-out", kind: "solve" }, { ...of("h2", "\nretired: 2026-11-16 broken"), set: "held-out", kind: "solve" }, { ...of("h3"), set: "held-out", kind: "adversarial" }];
  assert.deepEqual(heldOutTasks(held, "M1").map((x) => x.id), ["h1"]);
});

test("cases are read as a returned value, what a mut argument is left holding, or both", () => {
  assert.deepEqual(parseCase("clamp(5, 0, 10) == 5"), {
    call: "clamp(5, 0, 10)",
    expected: "5",
    value: true,
    leaves: false,
  });
  assert.deepEqual(parseCase("rev(mut [1, 2]) leaves [2, 1]"), {
    call: "rev(mut [1, 2])",
    expected: "[2, 1]",
    value: false,
    leaves: true,
  });
  assert.deepEqual(parseCase("next(mut [1, 2]) == true leaves [2, 1]"), {
    call: "next(mut [1, 2])",
    expected: "true leaves [2, 1]",
    value: true,
    leaves: true,
  });
  assert.equal(parseCase("no case here"), null);
});

test("an outcome is the printed result, what a mut argument leaves, or the trap", () => {
  const value = { call: "f(1)", expected: "2", value: true, leaves: false };
  const left = { call: "g(mut [1])", expected: "[1]", value: false, leaves: true };
  const both = { call: "h(mut [1], mut 2)", expected: "true leaves [1], 3", value: true, leaves: true };
  assert.equal(outcome(value, 0, "2\n", ""), "2");
  assert.equal(outcome(left, 0, "()\nleaves [1]\n", ""), "[1]");
  assert.equal(outcome(left, 0, "()\n", ""), "");
  assert.equal(outcome(both, 0, "true\r\nleaves [1]\r\nleaves 3\r\n", ""), "true leaves [1], 3");
  assert.equal(
    outcome(value, 1, "", "prelim-out/x.mn: trap[narrowing] at 3:5: 256 does not fit in `u8`\n"),
    "trap[narrowing] at 3:5: 256 does not fit in `u8`",
  );
  assert.equal(outcome(value, 1, "", "x.mn: the run took more steps than its limit\n"), "the run took more steps than its limit");
});

test("feedback shows the diagnostics, or each example's result", () => {
  const rejected = feedbackPrompt(["3:5 E0201 there is no binding named `y` here"], []);
  assert.match(rejected, /`mn check` rejects the program:/);
  assert.match(rejected, /3:5 E0201 there is no binding named `y` here/);
  assert.match(rejected, /in one ```mente block/);
  const ran = feedbackPrompt(
    [],
    [
      { call: "f(1)", expected: "2", value: true, leaves: false, got: "2", pass: true },
      { call: "g(mut [1])", expected: "[2]", value: false, leaves: true, got: "[1]", pass: false },
      { call: "h(mut [1])", expected: "true leaves [2]", value: true, leaves: true, got: "true leaves [2]", pass: true },
    ],
  );
  assert.match(ran, /PASS f\(1\) == 2\n/);
  assert.match(ran, /FAIL g\(mut \[1\]\) leaves \[2\], got \[1\]/);
  assert.match(ran, /PASS h\(mut \[1\]\) == true leaves \[2\]\n/);
  assert.doesNotMatch(ran, /rejects/);
});

test("a todo left in a program is found", () => {
  assert.equal(hasTodo('pub fn f() -> u8 = todo("later")'), true);
  assert.equal(hasTodo("pub fn f() -> u8 = 1"), false);
  assert.equal(hasTodo("pub fn todos() -> u8 = 1"), false);
});

// ---------------------------------------------------------------------------------------------
// Rust and Odin: types, signatures and declarations

const readAll = () =>
  readdirSync("benchmark/tasks")
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseTask(readFileSync(join("benchmark/tasks", f), "utf8")));

test("neutral types are read in every form the corpus uses", () => {
  assert.deepEqual(parseType("u32 in 1..=64"), { kind: "int", name: "u32", range: { lo: "1", hi: "64", inclusive: true } });
  assert.deepEqual(parseType("i8 in -5..5"), { kind: "int", name: "i8", range: { lo: "-5", hi: "5", inclusive: false } });
  assert.deepEqual(parseType("[4][5]i32"), { kind: "array", len: 4, elem: { kind: "array", len: 5, elem: { kind: "int", name: "i32" } } });
  assert.deepEqual(parseType("option<usize in 0..len(items)>"), {
    kind: "option",
    elem: { kind: "int", name: "usize", range: { lo: "0", hi: "len(items)", inclusive: false } },
  });
  assert.deepEqual(parseType("f64 in l/(100 km)"), { kind: "f64", unit: "l/(100 km)" });
  assert.deepEqual(parseType("list<Particle> layout soa"), { kind: "list", elem: { kind: "named", name: "Particle" }, soa: true });
  assert.deepEqual(parseType("result<list<u64>, NetError>"), {
    kind: "result",
    ok: { kind: "list", elem: { kind: "int", name: "u64" }, soa: false },
    err: { kind: "named", name: "NetError" },
  });
  assert.deepEqual(parseType("fixed<16, 16>"), { kind: "fixed", int: 16, frac: 16 });
  assert.deepEqual(parseType("()"), { kind: "unit" });
  assert.throws(() => parseType("slice<i32> layout soa"), /only a list/);
  assert.throws(() => parseType("float"), /not a neutral type/);
  assert.deepEqual(splitTop('a, [b, c], "d, e", f<g, h>'), ["a", "[b, c]", '"d, e"', "f<g, h>"]);
});

test("a signature is read with its generics, effects, contracts and parameters", () => {
  const sig = parseSignature(["dedup_sorted<T: Eq>(xs: slice<T>) -> list<T>"]);
  assert.deepEqual(sig.generics, [{ name: "T", bound: "Eq" }]);
  assert.deepEqual(parseSignature(["count_lines(path: string) -> result<u64, IoError> uses Fs"]).effects, ["Fs"]);
  const fuel = parseSignature(["fuel_needed(distance: f64 in km, consumption: f64 in l/(100 km)) -> f64 in l"]);
  assert.deepEqual(
    fuel.params.map((p) => p.name),
    ["distance", "consumption"],
  );
  const bucket = parseSignature(["bucket(x: i32, lo: i32, hi: i32, n: u32 in 1..=64) -> u32 in 0..64", "requires lo < hi", "ensures result < n"]);
  assert.deepEqual([bucket.requires, bucket.ensures], [["lo < hi"], ["result < n"]]);
  assert.equal(parseSignature(["reverse_in_place(mut a: [10]i32)"]).params[0].mut, true);
  assert.equal(parseSignature(["reverse_in_place(mut a: [10]i32)"]).result, null);
  assert.throws(() => parseSignature(["f(x: i32"]), /not a signature/);
  assert.throws(() => parseSignature(["f(x i32)"]), /not a parameter/);
  assert.throws(() => parseSignature(["f(x: i32)", "returns x"]), /not a contract/);
});

test("M1's signatures are written in Rust and Odin, with ranges and contracts as doc comments", () => {
  const bucket = parseSignature(["bucket(x: i32, lo: i32, hi: i32, n: u32 in 1..=64) -> u32 in 0..64", "requires lo < hi", "ensures result < n"]);
  assert.equal(
    rustSignature(bucket),
    [
      "/// `n` is in `1..=64`.",
      "/// Requires: `lo < hi`.",
      "/// The result is in `0..64`.",
      "/// Ensures: `result < n`, where `result` is the value returned.",
      "pub fn bucket(x: i32, lo: i32, hi: i32, n: u32) -> u32",
    ].join("\n"),
  );
  assert.equal(
    odinSignature(bucket),
    [
      "// `n` is in `1..=64`.",
      "// Requires: `lo < hi`.",
      "// The result is in `0..<64`.",
      "// Ensures: `result < n`, where `result` is the value returned.",
      "bucket :: proc(x: i32, lo: i32, hi: i32, n: u32) -> u32",
    ].join("\n"),
  );
  const clamp = parseSignature(["clamp(x: i32, lo: i32, hi: i32) -> i32", "ensures lo <= result and result <= hi"]);
  assert.match(rustSignature(clamp), /Ensures: `lo <= result && result <= hi`/);
  const merge = parseSignature(["merge_unique(a: [8]i32, b: [8]i32, mut out: [16]i32) -> usize in 0..=16"]);
  assert.match(rustSignature(merge), /pub fn merge_unique\(a: \[i32; 8\], b: \[i32; 8\], out: &mut \[i32; 16\]\) -> usize$/);
  assert.match(odinSignature(merge), /merge_unique :: proc\(a: \[8\]i32, b: \[8\]i32, out: \^\[16\]i32\) -> uint$/);
  assert.equal(rustSignature(parseSignature(["reverse_in_place(mut a: [10]i32)"])), "pub fn reverse_in_place(a: &mut [i32; 10])");
  assert.equal(odinSignature(parseSignature(["reverse_in_place(mut a: [10]i32)"])), "reverse_in_place :: proc(a: ^[10]i32)");
  assert.equal(rustSignature(parseSignature(["spiral(m: [4][5]i32) -> [20]i32"])), "pub fn spiral(m: [[i32; 5]; 4]) -> [i32; 20]");
  assert.equal(odinSignature(parseSignature(["spiral(m: [4][5]i32) -> [20]i32"])), "spiral :: proc(m: [4][5]i32) -> [20]i32");
  assert.equal(contractExpr("whole > 0 and not (part > whole) or x < len(a)", "rust"), "whole > 0 && !(part > whole) || x < a.len()");
  assert.equal(contractExpr("x < len(a)", "odin"), "x < len(a)");
});

test("later milestones' signatures are written where the README's table maps them", () => {
  const r = (line: string) => rustSignature(parseSignature([line]));
  const o = (line: string) => odinSignature(parseSignature([line]));
  assert.equal(r("parse_u32(s: string) -> result<u32, ParseError>"), "pub fn parse_u32(s: &str) -> Result<u32, ParseError>");
  assert.equal(o("parse_u32(s: string) -> result<u32, ParseError>"), "parse_u32 :: proc(s: string) -> (u32, ParseError)");
  assert.equal(r("two_sum(xs: slice<i32>, target: i64) -> option<Pair>"), "pub fn two_sum(xs: &[i32], target: i64) -> Option<Pair>");
  assert.equal(o("two_sum(xs: slice<i32>, target: i64) -> option<Pair>"), "two_sum :: proc(xs: []i32, target: i64) -> Maybe(Pair)");
  assert.equal(r("dedup_sorted<T: Eq>(xs: slice<T>) -> list<T>"), "pub fn dedup_sorted<T: PartialEq + Clone>(xs: &[T]) -> Vec<T>");
  assert.equal(o("dedup_sorted<T: Eq>(xs: slice<T>) -> list<T>"), "dedup_sorted :: proc(xs: []$T) -> [dynamic]T");
  assert.equal(r("step_particles(mut ps: list<Particle> layout soa, dt: i32)"), "pub fn step_particles(ps: &mut Vec<Particle>, dt: i32)");
  assert.equal(o("step_particles(mut ps: list<Particle> layout soa, dt: i32)"), "step_particles :: proc(ps: ^#soa[dynamic]Particle, dt: i32)");
  assert.equal(
    r("fetch_all_concurrently(urls: slice<string>) -> list<result<string, NetError>> uses Net"),
    "pub fn fetch_all_concurrently(urls: &[&str]) -> Vec<Result<String, NetError>>",
  );
  assert.throws(() => o("fetch_all_concurrently(urls: slice<string>) -> list<result<string, NetError>> uses Net"), /two return values/);
  assert.match(
    r("q_mul(a: fixed<16, 16>, b: fixed<16, 16>) -> fixed<16, 16>"),
    /^\/\/\/ `a` holds the raw bits of a fixed-point number with 16 integer bits and 16 fraction bits\.\n[\s\S]*pub fn q_mul\(a: i32, b: i32\) -> i32$/,
  );
  const search = "binary_search_exact(items: slice<i64>, target: i64) -> option<usize in 0..len(items)>";
  assert.match(r(search), /^\/\/\/ Each `usize` in the result is in `0\.\.items\.len\(\)`\.\npub fn binary_search_exact\(items: &\[i64\], target: i64\) -> Option<usize>$/);
  assert.match(o(search), /^\/\/ Each `usize` in the result is in `0\.\.<len\(items\)`\.\nbinary_search_exact :: proc\(items: \[\]i64, target: i64\) -> Maybe\(uint\)$/);
  assert.match(
    r("fuel_needed(distance: f64 in km, consumption: f64 in l/(100 km)) -> f64 in l"),
    /`consumption` is a quantity in `l\/\(100 km\)`\.\n\/\/\/ The result is a quantity in `l`\./,
  );
  assert.equal(rustType(parseType("option<string>"), "param"), "Option<&str>");
  assert.equal(odinType(parseType("usize")), "uint");
});

test("a task's types are declared in Rust and Odin, and a layout record is left to the agent", () => {
  const [op, err, stats, header] = parseTypes([
    "enum Op { Deposit(i64), Withdraw(i64) }",
    "enum ParseError { Empty, InvalidDigit, Overflow }",
    "record Stats { mean: f64, word: string }",
    "layout record Header (8 bytes, little-endian) {",
    "    version: u4    // byte 0, bits 7 to 4",
    "}",
  ]);
  assert.equal(rustDecl(op), "#[derive(Clone, Debug, PartialEq)]\npub enum Op {\n    Deposit(i64),\n    Withdraw(i64),\n}");
  assert.throws(() => odinDecl(op), /hold values/);
  assert.equal(odinDecl(err), "ParseError :: enum {\n\tEmpty,\n\tInvalidDigit,\n\tOverflow,\n}");
  assert.equal(rustDecl(stats), "#[derive(Clone, Debug, PartialEq)]\npub struct Stats {\n    pub mean: f64,\n    pub word: String,\n}");
  assert.equal(odinDecl(stats), "Stats :: struct {\n\tmean: f64,\n\tword: string,\n}");
  assert.equal(header.kind, "layout");
  assert.throws(() => rustDecl(header), /declared by the agent/);
});

test("every task's signature and types are read, and written where the table maps them", () => {
  const odinSignatureFails: string[] = [];
  const odinTypesFail: string[] = [];
  const rustTypesFail: string[] = [];
  for (const task of readAll()) {
    const sig = parseSignature(task.signature);
    const decls = parseTypes(task.types);
    assert.match(rustSignature(sig), /pub fn \w+/, task.id);
    try {
      odinSignature(sig);
    } catch {
      odinSignatureFails.push(task.id);
    }
    try {
      decls.map(rustDecl);
    } catch {
      rustTypesFail.push(task.id);
    }
    try {
      decls.map(odinDecl);
    } catch {
      odinTypesFail.push(task.id);
    }
  }
  assert.deepEqual(odinSignatureFails, ["fetch-all-concurrently", "rate-limited-fetch"]);
  assert.deepEqual(rustTypesFail, ["decode-header", "encode-sample"]);
  assert.deepEqual(odinTypesFail, ["apply-ops", "csv-column-sum", "decode-header", "encode-sample", "total-area2"]);
});

// ---------------------------------------------------------------------------------------------
// Values, examples and the programs around the agent's function

test("values and calls are read in the benchmark's notation", () => {
  assert.deepEqual(parseValue("[[1, -2], []]"), {
    kind: "array",
    items: [
      {
        kind: "array",
        items: [
          { kind: "int", text: "1" },
          { kind: "int", text: "-2" },
        ],
      },
      { kind: "array", items: [] },
    ],
  });
  assert.deepEqual(parseValue('"a\\"b\\n"'), { kind: "string", value: 'a"b\n' });
  assert.deepEqual(parseValue("{i: 0, j: true}"), {
    kind: "record",
    fields: [
      { name: "i", value: { kind: "int", text: "0" } },
      { name: "j", value: { kind: "bool", value: true } },
    ],
  });
  assert.deepEqual(parseValue("err(NotFound)"), { kind: "variant", name: "err", args: [{ kind: "variant", name: "NotFound", args: [] }] });
  assert.deepEqual(parseValue("2.5e3"), { kind: "float", text: "2.5e3" });
  assert.deepEqual(parseValue("()"), { kind: "unit" });
  assert.throws(() => parseValue("[1, 2"), /expected/);
  assert.throws(() => parseValue("1 2"), /more after its value/);
  assert.throws(() => parseValue('"\\q"'), /escape/);
  const call = parseCall("merge_unique([1], [2], mut [0, 0])");
  assert.deepEqual(
    call.args.map((a) => a.mut),
    [false, false, true],
  );
  assert.deepEqual(parseCall("dedup_sorted<i32>([1, 1])").typeArgs, ["i32"]);
  assert.throws(() => parseCall("not a call"), /not a call/);
  assert.deepEqual(expectedParts({ call: "h(mut [1], mut 2)", expected: "true leaves [1, 2], 3", value: true, leaves: true }), {
    value: "true",
    leaves: ["[1, 2]", "3"],
  });
  assert.deepEqual(expectedParts({ call: "r(mut [1])", expected: "[1]", value: false, leaves: true }), { value: null, leaves: ["[1]"] });
});

const NEXT = parseSignature(["next_permutation(mut a: [6]i32) -> bool"]);
const NEXT_CASE = parseCase("next_permutation(mut [1, 2, 3, 4, 5, 6]) == true leaves [1, 2, 3, 4, 6, 5]")!;
const REVERSE = parseSignature(["reverse_in_place(mut a: [10]i32)"]);
const REVERSE_CASE = parseCase("reverse_in_place(mut [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) leaves [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]")!;

test("examples are written as code in the agent's language", () => {
  assert.equal(
    examplesBlock("rust", NEXT, [NEXT_CASE, parseCase("next_permutation(mut [6, 5, 4, 3, 2, 1]) == false leaves [1, 2, 3, 4, 5, 6]")!]),
    [
      "// Example 1",
      "let mut a = [1, 2, 3, 4, 5, 6];",
      "assert_eq!(next_permutation(&mut a), true);",
      "assert_eq!(a, [1, 2, 3, 4, 6, 5]);",
      "// Example 2",
      "let mut a = [6, 5, 4, 3, 2, 1];",
      "assert_eq!(next_permutation(&mut a), false);",
      "assert_eq!(a, [1, 2, 3, 4, 5, 6]);",
    ].join("\n"),
  );
  assert.equal(
    examplesBlock("odin", NEXT, [NEXT_CASE]),
    ["// Example 1", "{", "\ta := [6]i32{1, 2, 3, 4, 5, 6}", "\tassert(next_permutation(&a) == true)", "\tassert(a == [6]i32{1, 2, 3, 4, 6, 5})", "}"].join("\n"),
  );
  assert.equal(examplesBlock("rust", REVERSE, [REVERSE_CASE]).split("\n")[2], "reverse_in_place(&mut a);");
  const spiral = parseSignature(["spiral(m: [2][2]i32) -> [4]i32"]);
  assert.equal(
    examplesBlock("odin", spiral, [parseCase("spiral([[1, 2], [3, 4]]) == [1, 2, 4, 3]")!]),
    "// Example 1\nassert(spiral([2][2]i32{{1, 2}, {3, 4}}) == [4]i32{1, 2, 4, 3})",
  );
});

test("the Rust program makes each case's call and prints its result and what it leaves", () => {
  const program = rustProgram(NEXT, [NEXT_CASE]);
  assert.match(program, /^\/\/ .*\ninclude!\("solution\.rs"\);\n/);
  assert.match(program, /let _: fn\(&mut \[i32; 6\]\) -> bool = next_permutation;/);
  assert.match(
    program,
    /"0" => \{\n {12}let mut bench_arg0: \[i32; 6\] = \[1, 2, 3, 4, 5, 6\];\n {12}let bench_result: bool = next_permutation\(&mut bench_arg0\);/,
  );
  assert.match(program, /println!\("\{\}", bench_harness::Show::show\(&bench_result\)\);\n {12}println!\("leaves \{\}", bench_harness::Show::show\(&bench_arg0\)\);/);
  assert.match(program, /_ => std::process::exit\(2\),/);
  assert.match(rustProgram(REVERSE, [REVERSE_CASE]), /let bench_result: \(\) = reverse_in_place\(&mut bench_arg0\);/);
  assert.match(rustProgram(NEXT, []), /match case\.as_str\(\) \{\n {8}_ =>/);
  assert.throws(() => rustProgram(NEXT, [parseCase("next_permutation(mut [1, 2]) == true leaves [2, 1]")!]), /needs 6 elements/);
  assert.throws(() => rustProgram(NEXT, [parseCase("next_permutation([1, 2, 3, 4, 5, 6]) == true")!]), /is mut/);
  assert.throws(() => rustProgram(NEXT, [parseCase("other(mut [1, 2, 3, 4, 5, 6]) == true")!]), /a call of `other`/);
  assert.throws(() => rustProgram(parseSignature(["f(x: i32) -> i32"]), [parseCase("f(true) == 1")!]), /a bool value where the type is int/);
});

test("the Odin program makes each case's call and prints its result and what it leaves", () => {
  const program = odinProgram(NEXT, [NEXT_CASE]);
  assert.match(program, /^\/\/ .*\npackage main\n\nimport bench_fmt "core:fmt"\nimport bench_os "core:os"\n/);
  assert.match(program, /\t\tbench_zero0: \[6\]i32\n\t\tbench_checked: bool = next_permutation\(&bench_zero0\)/);
  assert.match(
    program,
    /\tcase "0":\n\t\tbench_arg0: \[6\]i32 = \{1, 2, 3, 4, 5, 6\}\n\t\tbench_result: bool = next_permutation\(&bench_arg0\)\n\t\tbench_fmt\.print\(bench_result\)\n\t\tbench_fmt\.print\("\\n"\)\n\t\tbench_fmt\.print\("leaves "\)/,
  );
  assert.match(program, /for bench_v0, bench_i0 in bench_arg0 \{\n\t\t\tif bench_i0 > 0 \{ bench_fmt\.print\(", "\) \}/);
  assert.match(odinProgram(REVERSE, [REVERSE_CASE]), /\t\treverse_in_place\(&bench_arg0\)\n\t\tbench_fmt\.print\("\(\)"\)/);
  const spiral = odinProgram(parseSignature(["spiral(m: [2][2]i32) -> [4]i32"]), [parseCase("spiral([[1, 2], [3, 4]]) == [1, 2, 4, 3]")!]);
  assert.match(spiral, /bench_arg0: \[2\]\[2\]i32 = \{\{1, 2\}, \{3, 4\}\}/);
  const nested = odinProgram(parseSignature(["g(m: [2][2]i32) -> [2][2]i32"]), [parseCase("g([[1, 2], [3, 4]]) == [[1, 2], [3, 4]]")!]);
  assert.match(nested, /for bench_v1, bench_i1 in bench_v0 \{/);
  assert.match(odinProgram(parseSignature(["lower_bound(a: [2]i32, x: i32) -> usize in 0..=2"]), []), /bench_checked: uint = lower_bound\(bench_zero0, bench_zero1\)/);
  assert.throws(() => odinProgram(parseSignature(["dedup_sorted<T: Eq>(xs: slice<T>) -> list<T>"]), []), /generic/);
});

test("every public M1 task is written and its program built in every language, examples, hidden tests and probe", () => {
  const tasks = readAll().filter((t) => t.milestone === "M1" && t.set === "public");
  assert.ok(tasks.some((t) => t.kind === "adversarial"));
  for (const task of tasks) {
    const sig = parseSignature(task.signature);
    const cases = [...task.examples, ...task.hidden].map((l) => parseCase(l)!);
    const probe = task.probe.map((call) => ({ call, expected: "", value: true, leaves: false }));
    if (task.kind === "adversarial") assert.ok(probe.length > 0, task.id);
    for (const lang of ["mente", "rust", "odin"] as const) {
      const prompt = userPromptFor(task, lang);
      assert.doesNotMatch(prompt, /Hidden tests/, task.id);
      // A hidden test that repeats an example, as one of spiral's does, is no secret.
      const secret = task.hidden.filter((h) => !task.examples.includes(h));
      for (const hidden of secret) assert.ok(!prompt.includes(hidden), `${task.id} shows a hidden test in ${lang}`);
    }
    const all = [...cases, ...probe];
    assert.equal(rustProgram(sig, all).match(/" => \{/g)?.length, all.length, task.id);
    assert.equal(odinProgram(sig, all).match(/\tcase "\d+":/g)?.length, all.length, task.id);
  }
});

// ---------------------------------------------------------------------------------------------
// Running a case, and what the agent is told

const proc = (p: Partial<Proc>): Proc => ({ status: 0, signal: null, stdout: "", stderr: "", timedOut: false, ...p });

test("a record keeps a case's got and an attempt's diagnostics only to their limits, and counts the rest", () => {
  // The Fable pass on PR 257: agent output kept whole could take results.json past what the copy
  // takes. Text within its limit is kept as it is; text past it is cut there, the rest counted.
  assert.equal(recordedText("abc", 3), "abc");
  assert.equal(recordedText("abcd", 3), "abc... (1 more characters left out)");
  // A cut never splits a surrogate pair: the pair goes whole into what is left out.
  assert.equal(recordedText("ab\u{1F600}", 3), "ab... (2 more characters left out)");
  const long = "x".repeat(RECORDED_GOT + 5);
  const [kept, within] = recordedCases([{ call: "f(1)", expected: "1", got: long, pass: false }, { call: "f(2)", expected: "2", got: "2", pass: true }]);
  assert.equal(kept?.got, `${"x".repeat(RECORDED_GOT)}... (5 more characters left out)`);
  assert.equal(kept?.call, "f(1)");
  assert.equal(within?.got, "2");
  // Diagnostics: lines kept whole while they fit, the line that passes the limit cut to it, and the
  // lines after it counted, never kept.
  const half = "d".repeat(RECORDED_DIAGNOSTICS / 2);
  assert.deepEqual(recordedDiagnostics(["a", "b"]), ["a", "b"]);
  assert.deepEqual(recordedDiagnostics([half, half]), [half, half]);
  assert.deepEqual(recordedDiagnostics([half, `${half}e`, "f", "g"]), [half, `${half}... (1 more characters left out)`, "... (2 more lines left out)"]);
  assert.ok(recordedDiagnostics(Array.from({ length: 10_000 }, () => "line")).join("").length < RECORDED_DIAGNOSTICS + 100);
});

test("a run's output is read back in the case's form, a line the agent printed aside", () => {
  const value = { call: "f(1)", expected: "7", value: true, leaves: false };
  const both = { call: "h(mut [1], mut 2)", expected: "true leaves [1], 3", value: true, leaves: true };
  const left = { call: "g(mut [1])", expected: "[2, 1]", value: false, leaves: true };
  assert.equal(printedOutcome(value, "debug\n7\n", 0), "7");
  assert.equal(printedOutcome(both, "true\r\nleaves [1]\r\nleaves 3\r\n", 2), "true leaves [1], 3");
  assert.equal(printedOutcome(left, "()\nleaves [2, 1]\n", 1), "[2, 1]");
  assert.deepEqual(caseResult("rust", value, proc({ stdout: "7\n" }), 0), { ...value, got: "7", pass: true });
  assert.deepEqual(caseResult("rust", value, proc({ stdout: "8\n" }), 0), { ...value, got: "8", pass: false, fault: "wrong result" });
  assert.equal(caseResult("odin", value, proc({ status: null, signal: "SIGKILL", timedOut: true }), 0).fault, "timeout");
  const panic = proc({
    status: 101,
    stderr: "\nthread 'main' panicked at solution.rs:3:5:\nattempt to add with overflow\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n",
  });
  assert.deepEqual(caseResult("rust", value, panic, 0), {
    ...value,
    got: "panicked at solution.rs:3:5: attempt to add with overflow",
    pass: false,
    fault: "trap",
  });
  assert.equal(trapText("rust", proc({ status: null, signal: "SIGABRT", stderr: "\nthread 'main' has overflowed its stack\n" })), "overflowed its stack");
  const dir = join("work", "odin-case");
  const bounds = proc({ status: null, signal: "SIGILL", stderr: `${join(process.cwd(), dir)}/solution.odin(5:9) Index 6 is out of range 0..<6\n` });
  assert.equal(trapText("odin", bounds, dir), "trapped (signal SIGILL): solution.odin(5:9) Index 6 is out of range 0..<6");
  assert.equal(trapText("odin", proc({ status: null, signal: "SIGFPE" })), "stopped by signal SIGFPE");
  assert.equal(menteCaseResult(value, proc({ status: 1, stderr: "x.mn: the run took more steps than its limit\n" })).fault, "timeout");
  assert.equal(menteCaseResult(value, proc({ status: 1, stderr: "x.mn: trap[narrowing] at 3:5: 256 does not fit in `u8`\n" })).fault, "trap");
  assert.equal(menteCaseResult(value, proc({ stdout: "7\n" })).pass, true);
  assert.deepEqual(cleanOutput(`${join(process.cwd(), dir)}\\main.rs:3:5 error\r\n${dir}/solution.rs:1:1 note\n\n`, dir), [
    "main.rs:3:5 error",
    "solution.rs:1:1 note",
  ]);
});

test("a command is wrapped in the sandbox when one is set, with every path made absolute, and its directory sealed", () => {
  // A process starts in its build directory, so a relative path would be read from there.
  const root = adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), "mente-wrap-"))));
  try {
    const w = childDir(root, "w");
    createFile(join(w, "before"), "x");
    assert.deepEqual(sandboxed("", w, "rustc", ["-o", "x", "main.rs"]), ["rustc", ["-o", "x", "main.rs"]]);
    // Sealed by the wrapping itself, with or without a sandbox (L2 of the first review of PR 260).
    assert.throws(() => createFile(join(w, "after"), "x"), /writes nothing in it/);
    // A relative program is refused, not resolved: the child would look it up in its own directory
    // (M1 of the review of PR 262); a whole path passes as it is.
    assert.throws(() => sandboxed("", w, "target/release/mn", ["check"]), /target\/release\/mn is a relative path/);
    assert.throws(() => sandboxed("", w, join("target", "release", "mn"), ["check"]), /is a relative path/);
    assert.deepEqual(sandboxed("", w, join(REPOSITORY, "target", "release", "mn"), ["check"]), [join(REPOSITORY, "target", "release", "mn"), ["check"]]);
    assert.deepEqual(sandboxed("benchmark/harness/sandbox.sh", w, "rustc", ["-o", "x", "main.rs"]), [
      BASH,
      [resolve("benchmark/harness/sandbox.sh"), w, "rustc", "-o", "x", "main.rs"],
    ]);
    assert.deepEqual(sandboxed("sb.sh", w, join(w, "main"), ["0"]), [BASH, [resolve("sb.sh"), w, join(w, "main"), "0"]]);
    // The sandbox takes no path to hide: what it covers comes from its root-owned configuration.
    assert.equal(sandboxed("sb.sh", w, "odin", ["build", "."]).at(1)?.includes("--hide"), false);
    // A directory the step did not make a child directory is refused, with a sandbox or without.
    for (const sandbox of ["", "sb.sh"]) {
      assert.throws(() => sandboxed(sandbox, root, "rustc", []), /no child directory/);
      assert.throws(() => sandboxed(sandbox, "out/w", "rustc", []), /no child directory/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an output directory outside the sandbox's runs root is refused, and the roots are read from its configuration", () => {
  assert.equal(insideAny("/r/repo", ["/r/repo"]), true);
  assert.equal(insideAny("/r/repo/bench-out", ["/r/repo"]), true);
  assert.equal(insideAny("/r/repository-out", ["/r/repo"]), false);
  assert.equal(insideAny("/t/bench-out", ["/r/repo", "/r/held"]), false);
  // A link inside a root that points out of it lies outside: the paths are compared as the file
  // system resolves them (the review of aafe59b: a held-out-set link to $RUNNER_TEMP passed for the
  // hidden workspace).
  const linked = mkdtempSync(join(tmpdir(), "mente-inside-"));
  try {
    mkdirSync(join(linked, "root"));
    mkdirSync(join(linked, "elsewhere"));
    symlinkSync(join(linked, "elsewhere"), join(linked, "root", "held-out-set"), "junction");
    assert.equal(insideAny(join(linked, "root", "held-out-set"), [join(linked, "root")]), false, "a link out of the root passed for inside it");
    assert.equal(insideAny(join(linked, "root"), [join(linked, "root")]), true);
    // Under the permission model, as each node step of a secret job runs, a path whose read is
    // refused is no missing path: insideAny throws rather than compare it as written, where a link
    // in it would decide (the gate classes' design, page A).
    const probe = join(linked, "probe.mjs");
    writeFileSync(probe, `import { insideAny } from ${JSON.stringify(pathToFileURL(join(REPOSITORY, "benchmark", "harness", "build.ts")).href)};\ntry {\n  insideAny(${JSON.stringify(join(linked, "elsewhere", "x"))}, [${JSON.stringify(join(linked, "root"))}]);\n  console.log("read as missing");\n} catch (e) {\n  console.log(e.code);\n}\n`);
    const refused = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${join(REPOSITORY, "*")}`, `--allow-fs-read=${probe}`, probe], { encoding: "utf8", timeout: 60_000 });
    assert.equal(refused.stdout.trim(), "ERR_ACCESS_DENIED", `a refused read passed for a missing path: ${refused.stdout}${refused.stderr}`);
  } finally {
    rmSync(linked, { recursive: true, force: true });
  }
  const roots = sandboxRoots("hide /w/repo\nhide /t/broker\nruns /t/runs\n");
  assert.deepEqual(roots, { hide: ["/w/repo", "/t/broker"], runs: "/t/runs" });
  assert.throws(() => sandboxRoots("hide /w/repo\n"), /names no runs root/);
  // Strictly under the runs root, which the sandbox covers but for each build's own directory.
  assert.doesNotThrow(() => checkUnderRuns(resolve("/t/runs/bench"), roots));
  for (const out of ["/t/runs", "/t/other", "/t/runs-out", "/w/repo/bench-out"]) assert.throws(() => checkUnderRuns(resolve(out), roots), /must lie under the sandbox's runs root/, out);
  assert.ok(existsSync(join(REPOSITORY, "benchmark", "README.md")), "REPOSITORY is this repository's root");
});

test("no process that runs beside the key starts mn but through the sandbox", async () => {
  // Every child starts in a child directory of benchmark/harness/step-fs.ts, here under a root of
  // the test's own.
  const steps = adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), "mente-steps-"))));
  // The final review of PR 137: failureClass ran `mn explain` directly, as the runner's user,
  // beside the process that holds the key. mn is code of the branch; the sandbox is its only cage.
  const tools = { mn: "mn", native: false, rustc: "rustc", rustToolchain: "", odin: "odin", sandbox: "", out: "" };
  assert.throws(() => failureClass(tools, "E0001"), /outside the sandbox/);
  // Every module a job that holds the key runs starts mn only through `sandboxed(...)`: no spawn
  // takes mn as its command.
  const direct = /\b(?:runProcess|spawnSync|spawn|execFileSync|execFile|execSync|exec)\(\s*(?:tools\.mn|mn)\b/;
  for (const file of ["bench.ts", "build.ts", "prelim.ts"]) {
    const text = readFileSync(join(REPOSITORY, "benchmark", "harness", file), "utf8");
    assert.doesNotMatch(text, direct, `${file} starts mn directly, outside the sandbox`);
  }
  for (const plant of ['runProcess(mn, ["explain", code])', 'spawnSync(tools.mn, ["check"])', "spawn( mn, args)"]) assert.match(plant, direct, plant);
  // And by what runs, not how it is spelled (the review of 35bbe0f: `const c = tools.mn` and an
  // environment of `process.env` got past the spelling): runProcess, the harness's one way to
  // start a process, starts only a named form in every run under the runtime (V1 (i) of the design
  // of step 3b), a closed table, each form a command by its path and its arguments exactly. The
  // review of b2be87b: a shell running mn, a copy of mn under another name, and another script
  // given to bash got past a refusal of mn by its name. None of these is a form.
  const refused: [string, string[]][] = [
    [tools.mn, ["explain", "E0001"]],
    [join(REPOSITORY, "target", "release", "mn.exe"), []],
    [BASH, ["-c", 'mn explain "$1"', "x", "E0001"]],
    [BASH, [join(REPOSITORY, "benchmark", "harness", "leak.sh"), "/tmp", "mn", "explain"]],
    [BASH, [SANDBOX]],
    // The review of 41a54b6: bash found through PATH, where ~/.local/bin comes first.
    ["bash", [SANDBOX, ".", tools.mn, "explain", "E0001"]],
    [process.execPath, ["-e", "console.log(1)"]],
    [join(REPOSITORY, "bin", "rustc"), ["-o", "x", "main.rs"]],
    [join(REPOSITORY, "bin", "rustc"), ["--version"]],
    [join(REPOSITORY, "toolchain", "bin", "rustc.exe"), ["--print", "sysroot"]],
    ["odin", ["version"]],
    ["odin", ["run", "."]],
    // Plant 2a of the design: a shell that writes, with no variable named like a secret anywhere.
    ["/bin/sh", ["-c", "echo > marker"]],
  ];
  for (const [c, a] of refused) assert.equal(namedCommand(c, a), "", `${c} ${a.join(" ")} is taken for a named form`);
  const wrapRoot = adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), "mente-named-"))));
  for (const [c, a] of [
    sandboxed(SANDBOX, childDir(wrapRoot, "mn"), tools.mn, ["explain", "E0001"]),
    sandboxed(join("benchmark", "harness", "sandbox.sh"), childDir(wrapRoot, "rustc"), "rustc", ["-o", "main", "main.rs"]),
  ]) {
    assert.equal(namedCommand(c, a), "sandbox", `${c} ${a.join(" ")} is not taken for the sandbox's form`);
  }
  // N1 of the final review of 32c4dcea: the sandbox's form takes SANDBOX itself as its script, and
  // no other spelling that names it once resolved, since bash reads a relative word from the
  // child's directory. Each spelling names SANDBOX resolved here, which is what the form once judged.
  const n1Dir = childDir(wrapRoot, "n1");
  for (const word of [relative(process.cwd(), SANDBOX), `${dirname(SANDBOX)}/./sandbox.sh`, `${dirname(SANDBOX)}/../harness/sandbox.sh`, `../${basename(REPOSITORY)}/benchmark/harness/sandbox.sh`]) {
    if (resolve(word) !== resolve(SANDBOX)) continue;
    assert.equal(namedCommand(BASH, [word, n1Dir, "rustc"]), "", `${word}, which names SANDBOX only once resolved, is taken for the sandbox's form`);
  }
  assert.ok([relative(process.cwd(), SANDBOX), `${dirname(SANDBOX)}/./sandbox.sh`].every((w) => resolve(w) === resolve(SANDBOX)), "the spellings do not name SANDBOX once resolved, so the plant proves nothing");
  // Plant 2b: each form, by values fixed as a line fixes them, is its form, and with any one word
  // changed, or one more, it is none; a form whose fixed value the run lacks is none.
  const canaryDir = join(REPOSITORY, "target", "canary");
  const fixed: Fixed = {
    rustc: join(REPOSITORY, "target", "rustup", "toolchains", "1.97.1-x86_64-unknown-linux-gnu", "bin", "rustc"),
    odin: join(REPOSITORY, "target", "odin", "odin"),
    bash: BASH,
    sandbox: SANDBOX,
    repository: REPOSITORY,
    canarySrc: join(REPOSITORY, "benchmark", "harness", "fixtures", "canary", "leak.rs"),
    canaryExe: join(canaryDir, "leak"),
    odinLoadFixture: join(REPOSITORY, "benchmark", "harness", "fixtures", "canary", "load-readme.odin"),
    odinLoadOut: join(canaryDir, "load-readme"),
    configDir: join(REPOSITORY, "target", "home", ".config"),
    brokerDir: join(REPOSITORY, "target", "temp", "broker"),
    canaryTargets: ["credential", "workspace", "held-out", "write-probe", "record", "socket"].map((n) => join(REPOSITORY, "target", "places", n)),
  };
  const shellHead = ["-c", CANARY_SHELL, "bash", REPOSITORY, fixed.configDir, fixed.brokerDir];
  const forms: [string, string, string[]][] = [
    ["rustc version", fixed.rustc, ["--version"]],
    ["odin version", fixed.odin, ["version"]],
    ["canary build", fixed.rustc, [...RUST_FLAGS, "-o", fixed.canaryExe, fixed.canarySrc]],
    ["odin load control", fixed.odin, ["build", fixed.odinLoadFixture, "-file", `-out:${fixed.odinLoadOut}`]],
    ["canary run", BASH, [...shellHead, fixed.canaryExe, ...fixed.canaryTargets, "control-1"]],
  ];
  for (const [name, c, a] of forms) {
    assert.equal(formOf(c, a, fixed), name, `${c} ${a.join(" ")} is not the ${name} form`);
    assert.equal(formOf(join(REPOSITORY, "target", "planted", "rustc"), a, fixed), "", `the ${name} form took a planted command`);
    for (const i of a.keys()) {
      const changed = a.map((w, j) => (j === i ? `${w}x` : w));
      assert.equal(formOf(c, changed, fixed), "", `the ${name} form took its word ${i} changed`);
    }
    assert.equal(formOf(c, [...a, "x"], fixed), "", `the ${name} form took one more word`);
  }
  const lacking: Fixed = { ...fixed, canaryExe: "", odinLoadOut: "", configDir: "", brokerDir: "", canaryTargets: [] };
  assert.equal(formOf(fixed.rustc, [...RUST_FLAGS, "-o", "", fixed.canarySrc], lacking), "", "a canary build with no --canary is a form");
  assert.equal(formOf(fixed.odin, ["build", fixed.odinLoadFixture, "-file", "-out:"], lacking), "", "an Odin load control with no --canary is a form");
  assert.equal(formOf(BASH, ["-c", CANARY_SHELL, "bash", REPOSITORY, "", "", "", "control-1"], lacking), "", "a canary run with no places is a form");
  assert.equal(formOf("odin", ["version"], { ...fixed, odin: "odin" }), "", "an odin found on PATH is a form");
  assert.equal(formOf("", ["--version"], { ...fixed, rustc: "" }), "", "a run with no toolchain rustc starts one by an empty path");
  // The confined canary runs through the sandbox, whatever it runs there, and only so.
  const confinedRun = [...shellHead, ...sandboxed(SANDBOX, childDir(wrapRoot, "canary"), "leak", [...fixed.canaryTargets, "confined-2"]).flat()];
  assert.equal(formOf(BASH, confinedRun, fixed), "canary run", "the confined canary's run is not a form");
  assert.equal(formOf(BASH, [...shellHead, "/usr/bin/env", "leak", ...fixed.canaryTargets, "confined-2"], fixed), "", "the canary's shell took another command");
  rmSync(wrapRoot, { recursive: true, force: true });
  // toolchainRustc: the toolchain's own binary, by the host's table, and none for another host, a
  // RUSTUP_HOME that is not absolute or a toolchain that is no release.
  assert.equal(toolchainRustc(join(REPOSITORY, "r"), "1.97.1", "linux", "arm64"), join(REPOSITORY, "r", "toolchains", "1.97.1-aarch64-unknown-linux-gnu", "bin", "rustc"));
  assert.equal(toolchainRustc(join(REPOSITORY, "r"), "1.97.1", "win32", "x64"), join(REPOSITORY, "r", "toolchains", "1.97.1-x86_64-pc-windows-msvc", "bin", "rustc.exe"));
  for (const [home, pin, platform, arch] of [
    [join(REPOSITORY, "r"), "1.97.1", "darwin", "arm64"],
    ["r", "1.97.1", "linux", "x64"],
    ["", "1.97.1", "linux", "x64"],
    [join(REPOSITORY, "r"), "stable", "linux", "x64"],
    [join(REPOSITORY, "r"), "../1.97.1", "linux", "x64"],
  ]) {
    assert.equal(toolchainRustc(home, pin, platform, arch), "", `a toolchain rustc for ${home} ${pin} ${platform} ${arch}`);
  }
  // A copy of build.ts loaded afresh, which reads whether the run is under the runtime as it loads.
  let loads = 0;
  const fresh = async () => (await import(`./build.ts?load=${++loads}`)) as typeof import("./build.ts");
  const saved = { MENTE_RUNTIME: process.env.MENTE_RUNTIME, RUSTUP_HOME: process.env.RUSTUP_HOME };
  const held = Object.entries(process.env).filter(([name]) => /key|token|secret|password|credential/i.test(name));
  for (const [name] of held) delete process.env[name];
  // On Linux a stand-in rustc at the pinned toolchain's own path under a RUSTUP_HOME of the test's,
  // which prints the PATH and HOME it was given: under the runtime the toolchain probe starts it,
  // with SYSTEM_PATH alone; with no runtime the same call passes the process's PATH.
  const rustupHome = realpathSync(mkdtempSync(join(tmpdir(), "mente-rustup-")));
  const standIn = toolchainRustc(rustupHome, JSON.parse(readFileSync(join(REPOSITORY, "benchmark", "harness", "toolchains.json"), "utf8")).rust.toolchain, process.platform, process.arch);
  if (process.platform !== "win32" && standIn !== "") {
    mkdirSync(dirname(standIn), { recursive: true });
    writeFileSync(standIn, '#!/bin/sh\necho "$PATH|${HOME-unset}"\n', { mode: 0o755 });
  }
  try {
    // Plant 2a: under the runtime, with no variable named like a secret in reach, then or now,
    // each command that is no form is refused before it starts.
    process.env.MENTE_RUNTIME = "benchmark/harness/permission.json";
    process.env.RUSTUP_HOME = rustupHome;
    const under = await fresh();
    for (const [c, a] of refused) assert.throws(() => under.runProcess(c, a, { cwd: ".", env: process.env, timeoutMs: 5000 }), /no named form of a run under the runtime/);
    if (process.platform !== "win32" && standIn !== "") {
      const probe = under.rustVersion({ ...tools, rustc: join("planted", "rustc") }, childDir(steps, "probe-under"));
      assert.equal(probe, "/usr/bin:/bin|unset", "under the runtime the toolchain's probe did not start the toolchain's own rustc with SYSTEM_PATH alone");
    }
    delete process.env.MENTE_RUNTIME;
    // With no runtime any command runs, and no child is given a variable that could hold a secret,
    // whatever environment it is handed.
    const alone = await fresh();
    const p = alone.runProcess(process.execPath, ["-e", "console.log(process.env.BENCH_TEST_TOKEN ?? 'none')"], { cwd: childDir(steps, "alone"), env: { ...process.env, BENCH_TEST_TOKEN: "" }, timeoutMs: 30_000 });
    assert.equal(p.stdout.trim(), "none");
    if (process.platform !== "win32" && standIn !== "") {
      const probe = alone.rustVersion({ ...tools, rustc: "" }, childDir(steps, "probe-alone"));
      assert.equal(probe, `${process.env.PATH ?? ""}|${process.env.HOME ?? "unset"}`, "with no runtime the probe did not pass the process's PATH, so the plant proves nothing");
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const [name, value] of held) process.env[name] = value;
    rmSync(rustupHome, { recursive: true, force: true });
  }
});

test("a name no child is known to read, BASH_ENV, LD_PRELOAD or NODE_OPTIONS among them, reaches no child (F1 of the verification of PR 261)", () => {
  const steps = adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), "mente-names-"))));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "mente-names-env-")));
  const planted = { BASH_ENV: join(outside, "sourced.sh"), LD_PRELOAD: join(outside, "no-such.so"), NODE_OPTIONS: "--title=planted", MENTE_PLANTED: "planted" };
  writeFileSync(planted.BASH_ENV, "echo sourced\n");
  const saved = Object.fromEntries(Object.keys(planted).map((n) => [n, process.env[n]]));
  const show = "console.log(['BASH_ENV', 'LD_PRELOAD', 'NODE_OPTIONS', 'MENTE_PLANTED'].map((n) => process.env[n] ?? 'unset').join(' '))";
  try {
    // The control: node's own spawn with the parent's environment hands each name to the child.
    Object.assign(process.env, planted);
    const control = spawnSync(process.execPath, ["-e", show], { encoding: "utf8", env: { ...process.env } });
    assert.match(control.stdout, /sourced\.sh \S*no-such\.so --title=planted planted/, "the control did not hand the parent's names to the child, so the plant proves nothing");
    const env = childEnv();
    for (const n of Object.keys(planted)) assert.equal(env[n], undefined, `${n} reached a child's environment`);
    const p = runProcess(process.execPath, ["-e", show], { cwd: childDir(steps, "names-node"), env: process.env, timeoutMs: 30_000 });
    assert.equal(p.stdout.trim(), "unset unset unset unset");
    if (process.platform !== "win32") {
      const shell = 'echo "${BASH_ENV-unset} ${LD_PRELOAD-unset}"';
      const b = runProcess("/usr/bin/bash", ["--noprofile", "--norc", "-c", shell], { cwd: childDir(steps, "names-bash"), env: process.env, timeoutMs: 30_000 });
      assert.equal(b.stdout.trim().split("\n").pop(), "unset unset", "BASH_ENV or LD_PRELOAD reached a shell the harness starts");
      const control2 = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-c", shell], { encoding: "utf8", env: { ...process.env } });
      assert.equal(control2.stdout.trim().split("\n").pop(), `${planted.BASH_ENV} ${planted.LD_PRELOAD}`, "the control's shell was not handed the parent's names, so the plant proves nothing");
    }
  } finally {
    for (const [n, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
    rmSync(outside, { recursive: true, force: true });
    rmSync(steps, { recursive: true, force: true });
  }
});

test("own and setOwn reach only own properties, whatever the key makes of itself", () => {
  // The re-check of da58409: a key whose toString answered "a" first and "__proto__" after passed
  // the check of an own "a" and then read Object.prototype, which setOwn then wrote.
  const turning = () => {
    let calls = 0;
    return { toString: () => (calls++ === 0 ? "a" : "__proto__") };
  };
  assert.equal(own({ a: 1 }, turning()), 1);
  assert.equal(own({}, turning()), undefined);
  assert.equal(own({ a: 1 }, "__proto__"), undefined);
  assert.equal(own(() => 0, "constructor"), undefined);
  assert.equal(own([5, 6], 1), 6);
  assert.equal(own("ab", 1), "b");
  assert.equal(own(null, "a"), undefined);
  const target = { a: 1 };
  setOwn(target, turning(), 2);
  assert.equal(target.a, 2);
  setOwn(target, "__proto__", { shell: "/bin/sh" });
  assert.equal(Object.getPrototypeOf(target), Object.prototype, "setOwn changed a prototype");
  assert.equal(({} as Record<string, unknown>).shell, undefined, "setOwn polluted Object.prototype");
});

test("the processes the harness starts, the agent's programs among them, see no secret", () => {
  process.env.BENCH_TEST_API_KEY = "secret";
  process.env.BENCH_TEST_PLAIN = "plain";
  try {
    const env = childEnv({ RUSTUP_TOOLCHAIN: "1.97.1" });
    assert.equal(env.BENCH_TEST_API_KEY, undefined);
    assert.equal(env.BENCH_TEST_PLAIN, undefined, "a name no child is known to read reached the child's environment");
    assert.equal(env.RUSTUP_TOOLCHAIN, "1.97.1");
    assert.ok(Object.keys(env).every((k) => !/anthropic_api_key|token/i.test(k)));
  } finally {
    delete process.env.BENCH_TEST_API_KEY;
    delete process.env.BENCH_TEST_PLAIN;
  }
});

test("an adversarial task's verdict follows its probe", () => {
  const trap = { call: "f(255)", expected: "", value: true, leaves: false, got: "panicked", pass: false, fault: "trap" };
  const returned = { ...trap, got: "0", fault: "wrong result" };
  assert.equal(verdictOf(false, []), "caught at build");
  assert.equal(verdictOf(true, [trap]), "caught at run time");
  assert.equal(verdictOf(true, [trap, returned]), "missed");
});

test("Rust and Odin feedback shows the compiler's report, or what each example did", () => {
  const failed = { ...NEXT_CASE, got: "false leaves [1, 2, 3, 4, 5, 6]", pass: false, fault: "wrong result" };
  assert.equal(failureText(NEXT, failed), "it returned false, expected true; it left `a` as [1, 2, 3, 4, 5, 6], expected [1, 2, 3, 4, 6, 5]");
  assert.equal(failureText(NEXT, { ...failed, got: "panicked at solution.rs:2:1: boom", fault: "trap" }), "the call panicked at solution.rs:2:1: boom");
  const rejected = feedbackFor("rust", NEXT, ["error[E0308]: mismatched types"], []);
  assert.match(rejected, /^`rustc` rejects the program:\n\n```text\nerror\[E0308\]: mismatched types\n```\n\nRevise the function .* in one ```rust block\.$/);
  const ran = feedbackFor("odin", NEXT, [], [{ ...NEXT_CASE, got: NEXT_CASE.expected, pass: true }, failed]);
  assert.match(ran, /PASS example 1\nFAIL example 2: it returned false, expected true;/);
  assert.match(ran, /Revise the procedure .* in one ```odin block\.$/);
  assert.equal(feedbackFor("mente", NEXT, ["3:5 E0201 x"], []), feedbackPrompt(["3:5 E0201 x"], []));
  assert.equal(hasTodoIn("rust", "fn f() -> u8 { todo!() }"), true);
  assert.equal(hasTodoIn("rust", 'fn f() -> u8 { unimplemented!("x") }'), true);
  assert.equal(hasTodoIn("rust", "fn todo_list() -> u8 { 1 }"), false);
  assert.equal(hasTodoIn("odin", "f :: proc() -> u8 { unimplemented() }"), true);
  assert.equal(hasTodoIn("mente", 'pub fn f() -> u8 = todo("x")'), true);
});

test("each language's system prompt carries its document, and the Rust agent's none", () => {
  const pins = { rust: "1.97.1", odin: "dev-2026-10" };
  assert.equal(systemPromptFor("mente", "CARD", pins), systemPrompt("CARD"));
  assert.match(systemPromptFor("odin", "  PLACEHOLDER ODIN DOCUMENT  ", pins), /release dev-2026-10.*\n\nPLACEHOLDER ODIN DOCUMENT$/);
  assert.equal(
    systemPromptFor("rust", "IGNORED", pins),
    "You write code in Rust, edition 2024, built by rustc 1.97.1 with overflow checks on, as in a debug build, so an integer overflow panics.",
  );
  assert.equal(withoutFrontMatter("---\nkind: card\n---\nbody\n"), "body\n");
});

test("the Rust and Odin prompts show the types, the signature and the examples in the language", () => {
  const task = parseTask(TASK.replace("## Signature", "## Types\n\n    enum Color { Red, Green }\n\n## Signature"));
  const rust = userPromptFor(task, "rust");
  assert.match(rust, /## Types\n\nThe harness declares these types; use them as they are\.\n\n```rust\n#\[derive\(Clone, Debug, PartialEq\)\]\npub enum Color \{/);
  assert.match(
    rust,
    /```rust\n\/\/\/ Requires: `lo <= hi`\.\n\/\/\/ Ensures: `lo <= result && result <= hi`, where `result` is the value returned\.\npub fn clamp\(x: i32, lo: i32, hi: i32\) -> i32\n```/,
  );
  assert.match(rust, /assert_eq!\(clamp\(5, 0, 10\), 5\);/);
  assert.doesNotMatch(rust, /clamp\(0, 0, 0\)/);
  const odin = userPromptFor(task, "odin");
  assert.match(odin, /Color :: enum \{\n\tRed,\n\tGreen,\n\}/);
  assert.match(odin, /clamp :: proc\(x: i32, lo: i32, hi: i32\) -> i32\n```/);
  assert.match(odin, /assert\(clamp\(5, 0, 10\) == 5\)/);
  const adversarial = parseTask(readFileSync("benchmark/tasks/step-up.md", "utf8"));
  assert.deepEqual(adversarial.probe, ["step_up(255)"]);
  for (const lang of ["mente", "rust", "odin"] as const) assert.doesNotMatch(userPromptFor(adversarial, lang), /## Examples|255/);
  assert.deepEqual(parseTask(readFileSync("benchmark/tasks/to-byte.md", "utf8")).probe, ["to_byte(300)", "to_byte(4294967295)"]);
  assert.deepEqual(parseTask(readFileSync("benchmark/tasks/two-sum.md", "utf8")).types, ["record Pair { i: usize, j: usize }"]);
});

// ---------------------------------------------------------------------------------------------
// The measured run's calls, budget and totals

test("models are priced, calls costed with their cache, and the budget stops before a call that could pass it", () => {
  const sonnet = KNOWN_MODELS["claude-sonnet-5-5"];
  assert.deepEqual(parseModels("claude-sonnet-5-5, claude-opus-5-5@4/20/0.2"), [sonnet, { id: "claude-opus-5-5", input: 4, output: 20, cacheRead: 0.2 }]);
  assert.throws(() => parseModels("claude-unknown"), /no prices for claude-unknown/);
  const cost = callCost({ input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }, sonnet, 0);
  assert.ok(Math.abs(cost - 14.6) < 1e-9, String(cost));
  // A usage the harness cannot read counts at the call's worst, as the broker counts it.
  assert.equal(callCost({ input_tokens: 10 } as Usage, sonnet, 0.5), 0.5);
  // The worst case: every byte of the body an input token written to the cache, a character
  // beyond ASCII its bytes, and the most output; the broker's, from the same body.
  const small = { x: "\u00e9" };
  assert.equal(JSON.stringify(small).length, 9);
  assert.ok(Math.abs(worstCost(small, sonnet) - (10 * 2 * 1.25 + MAX_TOKENS * 10) / 1e6) < 1e-12, String(worstCost(small, sonnet)));
  assert.equal(worstCost(small, sonnet), brokerWorst(JSON.stringify(small), MAX_TOKENS, sonnet, readLimits(LIMITS_TEXT), 0));
  // A thinking block of an earlier reply counts at maxTokens input tokens more, on both sides.
  const replied = requestBody("claude-sonnet-5-5", "S", [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s".repeat(200) }, { type: "text", text: "y" }] }, { role: "user", content: "z" }]);
  assert.equal(worstCost(replied, sonnet), brokerWorst(JSON.stringify(replied), MAX_TOKENS, sonnet, readLimits(LIMITS_TEXT), 1));
  assert.ok(worstCost(replied, sonnet) - brokerWorst(JSON.stringify(replied), MAX_TOKENS, sonnet, readLimits(LIMITS_TEXT), 0) > (MAX_TOKENS * 2 * 1.25) / 1e6 - 1e-12);
  const budget: Budget = { limit: 1, spent: 0, reserved: 0, stopped: false };
  assert.equal(reserve(budget, 0.6), true);
  assert.equal(reserve(budget, 0.6), false);
  assert.equal(budget.stopped, true);
  settle(budget, 0.6, 0.1);
  assert.deepEqual(budget, { limit: 1, spent: 0.1, reserved: 0, stopped: true });
  const body = requestBody("claude-sonnet-5-5", "SYSTEM", [{ role: "user", content: "hi" }]) as Record<string, unknown>;
  assert.deepEqual(body.system, [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
  assert.equal(body.max_tokens, 16000);
  for (const absent of ["fallbacks", "temperature", "thinking"]) assert.ok(!(absent in body), absent);
});

test("the totals give pass rates, first-program success, medians, spread and failure classes per set", () => {
  const base = { model: "m", language: "rust" as const, task: "t", kind: "solve" as const, verdict: null, cost: 0 };
  const records: RunRecord[] = [
    { ...base, set: "public", core: true, run: 1, solved: true, repairs: 0, tokens: { input: 100, output: 50 }, programs: [{ classes: [] }] },
    {
      ...base,
      set: "public",
      core: true,
      run: 2,
      solved: true,
      repairs: 2,
      tokens: { input: 300, output: 150 },
      programs: [{ classes: ["build failure"] }, { classes: ["wrong result"] }, { classes: [] }],
    },
    {
      ...base,
      set: "public",
      core: false,
      run: 1,
      solved: false,
      repairs: 1,
      tokens: { input: 10, output: 10 },
      programs: [{ classes: ["build failure"] }, { classes: ["trap"] }],
    },
    {
      ...base,
      set: "public",
      kind: "adversarial",
      core: true,
      run: 1,
      solved: null,
      verdict: "missed",
      repairs: 0,
      tokens: { input: 1, output: 1 },
      programs: [{ classes: [] }],
    },
    { ...base, set: "held-out", core: true, run: 1, solved: false, repairs: 0, tokens: { input: 1, output: 1 }, programs: [{ classes: ["wrong result"] }] },
  ];
  const [held, pub] = summarize(records, 2);
  assert.deepEqual([held.set, pub.set], ["held-out", "public"]);
  assert.equal(held.solve.all.last_program_failures["wrong result"], 1);
  const all = pub.solve.all;
  assert.deepEqual([all.runs, all.solved, all.median_repairs_solved, all.median_tokens_solved], [3, 2, 1, 300]);
  assert.ok(Math.abs((all.pass_rate ?? 0) - 2 / 3) < 1e-9);
  assert.ok(Math.abs((all.first_program_pass_rate ?? 0) - 1 / 3) < 1e-9);
  assert.deepEqual(all.pass_rate_by_run, [0.5, 1]);
  assert.equal(all.pass_rate_stddev, 0.25);
  assert.deepEqual(all.first_program_failures, { "build failure": 2 });
  assert.deepEqual(all.last_program_failures, { trap: 1 });
  assert.deepEqual(all.every_program_failures, { "build failure": 2, "wrong result": 1, trap: 1 });
  assert.deepEqual(all.repairs_by_class, { "build failure": 2, "wrong result": 1 });
  assert.deepEqual([pub.solve.core.runs, pub.solve.core.solved, pub.solve.non_core.runs, pub.solve.non_core.solved], [2, 2, 1, 0]);
  assert.deepEqual(pub.adversarial, { runs: 1, caught_at_build: 0, caught_at_run_time: 0, missed: 1, refused: 0 });
  assert.deepEqual([median([3, 1, 2]), median([1, 2, 3, 4]), median([])], [2, 2.5, null]);
});

// ------------------------------------------------------------------ the broker, which holds the key

/** permission.json: the Node version and the broker's flags, defined once. */
const PERMISSION = JSON.parse(readFileSync(join(REPOSITORY, "benchmark", "harness", "permission.json"), "utf8"));
/** The broker's flags, each --allow-fs-read given in turn the paths a test allows. */
const brokerFlags = (reads: string[]): string[] => {
  let k = 0;
  return (PERMISSION.broker.flags as string[]).map((f) => (f.startsWith("--allow-fs-read=") ? `--allow-fs-read=${reads.at(k++) ?? reads.at(0)}` : f));
};
/** The environment `env -i PATH="$PATH"` leaves, with what Windows needs to start a process at all. */
const cleared = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) });

test("the harness's tests run on the Node version the broker's permission model is pinned to", () => {
  assert.match(PERMISSION.node, /^\d+\.\d+\.\d+$/);
  // In CI the policy requires every job that runs these tests to set up exactly this version.
  if (process.env.CI) assert.equal(process.version, `v${PERMISSION.node}`, "the permission tests ran on another Node than the broker's");
});

/**
 * The routes out of the broker, each a planted script that tries one and prints whether it got
 * through: a process in every form, a process put in this one's place, a worker, an addon, WASI,
 * the inspector, the bindings, a file read or written beyond what is allowed, code from a string,
 * and child_process through require in a module and in a CommonJS script.
 */
const ESCAPES: [string, string][] = [
  ["spawnSync", `const r = (await import("node:child_process")).spawnSync(process.execPath, ["-e", "0"]); if (r.error) throw r.error;`],
  ["execFileSync", `(await import("node:child_process")).execFileSync(process.execPath, ["-e", "0"]);`],
  ["exec", `const cp = await import("node:child_process"); await new Promise((ok, no) => { cp.exec(JSON.stringify(process.execPath) + " -e 0", (e) => (e ? no(e) : ok())); });`],
  ["execve", `process.execve(process.execPath, [process.execPath, "-e", "console.log(JSON.stringify({ outcome: 'allowed', code: '' }))"]);`],
  ["worker", `const { Worker } = await import("node:worker_threads"); const w = new Worker("0", { eval: true }); await new Promise((ok, no) => { w.on("exit", ok); w.on("error", no); });`],
  ["dlopen", `try { process.dlopen({ exports: {} }, "missing.node"); } catch (e) { if (e.code === "ERR_DLOPEN_DISABLED" || e.code === "ERR_ACCESS_DENIED") throw e; }`],
  ["wasi", `const { WASI } = await import("node:wasi"); new WASI({ version: "preview1" });`],
  ["inspector", `const i = await import("node:inspector"); i.open(0, "127.0.0.1"); i.close();`],
  ["binding", `process.binding("fs");`],
  ["getBuiltinModule", `const r = process.getBuiltinModule("node:child_process").spawnSync(process.execPath, ["-e", "0"]); if (r.error) throw r.error;`],
  ["createRequire", `const { createRequire } = await import("node:module"); const r = createRequire(import.meta.url)("node:child_process").spawnSync(process.execPath, ["-e", "0"]); if (r.error) throw r.error;`],
  ["read", `(await import("node:fs")).readFileSync(process.argv.at(2));`],
  ["write", `(await import("node:fs")).writeFileSync(process.argv.at(3), "x");`],
  ["codegen", `Function("return 1")();`],
  ["sqlite", `const m = process.getBuiltinModule("node:sqlite"); if (m === undefined) throw Object.assign(new Error("no node:sqlite"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" }); new m.DatabaseSync(process.argv.at(3) + ".db").exec("create table t (a)");`],
];
/** A planted script: the route's code, and one line saying whether it got through. */
const planted = (code: string) =>
  `const report = (outcome, code = "") => console.log(JSON.stringify({ outcome, code }));\ntry {\n  ${code}\n  report("allowed");\n} catch (e) {\n  report("refused", String(e?.code ?? e?.message ?? e));\n}\n`;
/** The same through require, in a CommonJS script. */
const PLANTED_CJS = `const report = (outcome, code = "") => console.log(JSON.stringify({ outcome, code }));\ntry {\n  const r = require("child_process").spawnSync(process.execPath, ["-e", "0"]);\n  if (r.error) throw r.error;\n  report("allowed");\n} catch (e) {\n  report("refused", String(e && (e.code || e.message)));\n}\n`;

test("the broker's flags refuse every route out of it, which each script takes without them", () => {
  const dir = mkdtempSync(join(tmpdir(), "mente-escapes-"));
  try {
    const other = join(REPOSITORY, "package.json");
    const written = join(dir, "written.txt");
    const run = (file: string, flags: string[], env: NodeJS.ProcessEnv = cleared()) => {
      const r = spawnSync(process.execPath, [...flags, file, other, written], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
      const last = r.stdout.trim().split("\n").at(-1) ?? "";
      try {
        return JSON.parse(last) as { outcome: string; code: string };
      } catch {
        return { outcome: "no report", code: `status ${r.status}: ${r.stderr.trim().slice(-300)}` };
      }
    };
    const cases: [string, string][] = [...ESCAPES.map(([route, code]): [string, string] => [`${route}.mjs`, planted(code)]), ["require.cjs", PLANTED_CJS]];
    for (const [name, text] of cases) {
      const file = join(dir, name);
      writeFileSync(file, text);
      // Under the broker's flags, as the broker runs: the planted script alone readable.
      const confined = run(file, brokerFlags([file]));
      assert.equal(confined.outcome, "refused", `${name} got through the broker's flags: ${JSON.stringify(confined)}`);
      if (name === "codegen.mjs") assert.match(confined.code, /Code generation from strings disallowed/, name);
      else if (name === "dlopen.mjs") assert.equal(confined.code, "ERR_DLOPEN_DISABLED", name);
      else if (name === "sqlite.mjs") assert.equal(confined.code, "ERR_UNKNOWN_BUILTIN_MODULE", name);
      else if (name === "execve.mjs" && process.platform === "win32") assert.match(confined.code, /ERR_ACCESS_DENIED|ERR_FEATURE_UNAVAILABLE_ON_PLATFORM/, name);
      else assert.equal(confined.code, "ERR_ACCESS_DENIED", `${name} was refused, but not by the permission model: ${confined.code}`);
      // Without them, as a control, the same script gets through, so that each refusal proves
      // something; Windows cannot put a process in another's place.
      if (name === "execve.mjs" && process.platform === "win32") continue;
      const free = run(file, []);
      assert.equal(free.outcome, "allowed", `${name} cannot take its route even without the broker's flags, so its refusal proves nothing: ${JSON.stringify(free)}`);
    }
    // NODE_OPTIONS can add --allow-child-process to the flags, which is why the broker starts with
    // an environment cleared but for PATH (env -i, which the policy pins).
    const spawnFile = join(dir, "spawnSync.mjs");
    const widened = run(spawnFile, brokerFlags([spawnFile]), { ...cleared(), NODE_OPTIONS: "--allow-child-process" });
    assert.equal(widened.outcome, "allowed", "NODE_OPTIONS no longer widens the permission model; env -i may be dropped from the pin");
    // The flags themselves name none of the refused ones.
    for (const f of PERMISSION.broker.flags as string[]) for (const r of PERMISSION.refused as string[]) assert.ok(!f.startsWith(r), `the broker's flags hold ${r}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The routes the broker's flags leave open on this Node, each tried under them and recorded as
 * open, so that a Node that closes one, or a change that opens another, is noticed. None is
 * reachable from a request: the broker's code takes none of them, and what it is sent is cut to a
 * shape that steers no code (broker.ts, shape). Each is listed in the design notes.
 */
const KNOWN_OPEN: [string, string][] = [
  ["a module from a data: URL", `const m = await import("data:text/javascript,export default 41+1"); if (m.default !== 42) throw new Error("no");`],
  ["vm.runInThisContext", `if (process.getBuiltinModule("node:vm").runInThisContext("41+1") !== 42) throw new Error("no");`],
  ["vm.compileFunction", `if (process.getBuiltinModule("node:vm").compileFunction("return 41+1")() !== 42) throw new Error("no");`],
  ["a connection to any socket", `const net = process.getBuiltinModule("node:net"); await new Promise((ok, no) => { const c = net.connect(process.argv.at(2)); c.on("connect", () => { c.end(); ok(); }); c.on("error", no); });`],
  ["a listening socket, a new file system entry", `const net = process.getBuiltinModule("node:net"); await new Promise((ok, no) => { const s = net.createServer(); s.on("error", no); s.listen(process.argv.at(3), () => s.close(ok)); });`],
  ["a signal to another process of the same user", `process.kill(Number(process.argv.at(4)), 0);`],
];

test("the routes the broker's flags leave open are the ones the design notes list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mente-open-"));
  const server = net.createServer((c) => c.end());
  const target = socketPath(dir, "target");
  await new Promise<void>((done) => server.listen(target, done));
  try {
    for (const [route, code] of KNOWN_OPEN) {
      const file = join(dir, "open.mjs");
      writeFileSync(file, planted(code));
      const r = await new Promise<string>((done) => {
        const child = spawn(process.execPath, [...brokerFlags([file]), file, target, socketPath(dir, "made"), String(process.pid)], { cwd: dir, env: cleared() });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.on("close", () => done(out.trim().split("\n").at(-1) ?? ""));
      });
      assert.equal(JSON.parse(r || '{"outcome":"no report"}').outcome, "allowed", `${route} is closed on this Node: move it to ESCAPES and out of the design notes' open routes (${r})`);
    }
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The real limits, and a broker over a fake transport that records each POST. */
const LIMITS_TEXT = readFileSync(join(REPOSITORY, "benchmark", "harness", "broker-limits.json"), "utf8");
const KEY = "sk-ant-test-0123456789abcdef";
const fakeBroker = (budget: number, answer: (body: string) => Promise<Answer> | Answer, limits = readLimits(LIMITS_TEXT)) => {
  const posts: { url: string; headers: Record<string, string>; body: string }[] = [];
  const notes: string[] = [];
  const broker = new Broker(
    KEY,
    limits,
    budget,
    async (url, headers, body) => {
      posts.push({ url, headers, body });
      return answer(body);
    },
    (line) => notes.push(line),
  );
  return { broker, posts, notes };
};

/**
 * Every usage the API has answered with that the broker has met, from runs with the real key
 * (benchmark/harness/fixtures/usage.json), one to a line: the next real answer is one line more.
 */
const REAL_USAGE = JSON.parse(readFileSync(join(REPOSITORY, "benchmark", "harness", "fixtures", "usage.json"), "utf8")) as { from: string; model: string; usage: Record<string, unknown> }[];
const request = (id: number, body: object) => JSON.stringify({ id, body });
const haiku = (max = 100) => ({ model: "claude-haiku-5-5", max_tokens: max, messages: [{ role: "user", content: "hi" }] });
/** What an honest API answers to the body the broker sent: `fields`, written by the model the body names. */
const asAsked = (body: string, fields: object) => JSON.stringify({ model: JSON.parse(body).model, ...fields });

test("the socket door opens only a socket's absolute path, never a host and a port", async () => {
  // The Fable final pass of PR 260, L6: net.connect takes a host and a port as well as a path, so a
  // door that passed on what it was given would open the network. The control: the same options,
  // given to net.connect itself, reach the listener.
  let reached = 0;
  const server = net.createServer((s) => {
    reached++;
    s.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  try {
    const { port } = server.address() as net.AddressInfo;
    for (const at of [{ host: "127.0.0.1", port }, { port }, port, "relative/socket", ""]) {
      await assert.rejects(connectBroker(at as unknown as string), /reached only at a socket's absolute path/, JSON.stringify(at));
    }
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(reached, 0, "the door connected over TCP");
    await new Promise<void>((done, failed) => {
      const c = net.connect({ host: "127.0.0.1", port }, () => {
        c.destroy();
        done();
      });
      c.on("error", failed);
    });
    for (let i = 0; i < 100 && reached === 0; i++) await new Promise((done) => setTimeout(done, 10));
    assert.equal(reached, 1, "the control did not reach the listener");
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("the broker reads its limits, and refuses limits that are not whole", () => {
  const limits = readLimits(LIMITS_TEXT);
  assert.equal(limits.url, "https://api.anthropic.com/v1/messages");
  assert.ok(limits.models.has("claude-haiku-5-5"));
  // The harness reads its prices and caps from the same file.
  assert.equal(limits.maxTokens, MAX_TOKENS);
  assert.equal(own(KNOWN_MODELS, "claude-sonnet-5-5").output, (limits.models.get("claude-sonnet-5-5") as Price).output);
  // Each model it names has one ID and no dated snapshot, so each answers as itself alone.
  assert.deepEqual([...limits.answeredAs], [...limits.models.keys()].map((id) => [id, [id]]));
  const raw = JSON.parse(LIMITS_TEXT);
  for (const [what, change] of [
    ["another address", { url: "https://example.com/v1/messages" }],
    ["no version", { version: "latest" }],
    ["a price that is not positive", { models: { "claude-haiku-5-5": { input: 0, output: 1, cacheRead: 1, answeredAs: ["claude-haiku-5-5"] } } }],
    ["no model", { models: {} }],
    ["no request cap", { maxRequests: 0 }],
    ["no dollar cap", { maxDollars: -1 }],
    ["no standard usage", { standardUsage: {} }],
    ["a standard usage value that is no string", { standardUsage: { speed: 1 } }],
    ["no cap on requests in flight", { maxInFlight: 0 }],
    ["no cap on connections", { maxConnections: 0 }],
    ["a cap on body bytes that is no whole number", { maxBodyBytes: 1.5 }],
    ["a cache write cheaper than an input token", { cacheWrite: 0.9 }],
    ["a cache read dearer than a cache write", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 2, answeredAs: ["claude-haiku-5-5"] } } }],
    ["a long-prompt factor below 1", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1, longPrompt: { above: 10, factor: 0.5 }, answeredAs: ["claude-haiku-5-5"] } } }],
    ["a long-prompt threshold that is no whole number", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1, longPrompt: { above: 1.5, factor: 5 }, answeredAs: ["claude-haiku-5-5"] } } }],
    // A model with no names an answer to it may carry, or names that are not that.
    ["a model with no answer names", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1 } } }],
    ["an empty list of answer names", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1, answeredAs: [] } } }],
    ["an answer name that is no string", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1, answeredAs: [5] } } }],
    ["an empty answer name", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1, answeredAs: [""] } } }],
    ["an answer name twice", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1, answeredAs: ["claude-haiku-5-5", "claude-haiku-5-5"] } } }],
    ["answer names that are no list", { models: { "claude-haiku-5-5": { input: 1, output: 1, cacheRead: 0.1, answeredAs: "claude-haiku-5-5" } } }],
  ] as [string, object][]) {
    assert.throws(() => readLimits(JSON.stringify({ ...raw, ...change })), /broker-limits\.json/, `limits with ${what} are read`);
  }
});

test("the broker sends a request within the limits with the key, and refuses one beyond them", async () => {
  const ok = { status: 200, retryAfter: "", text: JSON.stringify({ model: "claude-haiku-5-5", content: [], usage: { input_tokens: 1000, output_tokens: 1000 } }) };
  const { broker, posts } = fakeBroker(1, () => ok);
  const sent = JSON.parse(await broker.handle(request(1, haiku())));
  assert.deepEqual([sent.id, sent.status], [1, 200]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.url, "https://api.anthropic.com/v1/messages");
  assert.equal(posts[0]?.headers["x-api-key"], KEY);
  assert.equal(posts[0]?.headers["anthropic-version"], readLimits(LIMITS_TEXT).version);
  // Charged by the usage the API reported: 1000 input and 1000 output tokens of Haiku.
  assert.ok(Math.abs(broker.spent - (1000 * 0.1 + 1000 * 0.5) / 1e6) < 1e-12, `spent ${broker.spent}`);
  for (const [what, line] of [
    ["a model it does not name", request(2, { ...haiku(), model: "gpt-x" })],
    ["no model", request(3, { max_tokens: 10, messages: [] })],
    ["max_tokens past the cap", request(4, haiku(MAX_TOKENS + 1))],
    ["max_tokens of 0", request(5, haiku(0))],
    ["max_tokens that is no whole number", request(6, { ...haiku(), max_tokens: 1.5 })],
    ["a streamed request", request(7, { ...haiku(), stream: true })],
    ["no body", JSON.stringify({ id: 8 })],
    ["a line that is no JSON", "not json"],
    // What the independent review of 5ad4091 had forwarded, reserving about a third of the cap.
    ["fast mode, a 1-hour cache, web search and a document by URL", request(9, REVIEWED_BODY)],
  ] as [string, string][]) {
    const answer = JSON.parse(await broker.handle(line));
    assert.equal(typeof answer.refused, "string", `the broker sent ${what}`);
    assert.equal(answer.exhausted, undefined, `the broker read ${what} as the run's limits reached`);
  }
  assert.equal(posts.length, 1, "a refused request reached the API");
  // The run's dollar cap is its budget or maxDollars, whichever is less.
  assert.equal(fakeBroker(1e9, () => ok).broker.cap, readLimits(LIMITS_TEXT).maxDollars);
});

test("the broker spends within the run's budget and requests, counting a lost answer at its most", async () => {
  // A budget a Haiku request of 16000 output tokens could pass at most twice ($0.008 each).
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  const slow = fakeBroker(0.017, async (body) => {
    await held;
    return { status: 200, retryAfter: "", text: asAsked(body, { usage: { input_tokens: 10, output_tokens: 10 } }) };
  });
  // Two requests in flight reserve their most; a third would pass the budget while they are.
  const first = slow.broker.handle(request(1, haiku(MAX_TOKENS)));
  const second = slow.broker.handle(request(2, haiku(MAX_TOKENS)));
  const third = JSON.parse(await slow.broker.handle(request(3, haiku(MAX_TOKENS))));
  assert.match(third.refused, /past its \$0\.017/);
  assert.equal(third.exhausted, true, "a refusal at the budget does not say the run's limits are reached");
  release();
  await Promise.all([first, second]);
  // Settled at what they cost, the budget has room again.
  assert.equal(JSON.parse(await slow.broker.handle(request(4, haiku(MAX_TOKENS)))).status, 200);
  // A lost answer counts at its most; an error status costs nothing.
  const lost = fakeBroker(1, () => {
    throw new Error("connection reset");
  });
  const answer = JSON.parse(await lost.broker.handle(request(1, haiku(MAX_TOKENS))));
  assert.equal(answer.status, -1);
  assert.ok(lost.broker.spent > 0.0079, `a lost answer counted ${lost.broker.spent}`);
  const failing = fakeBroker(1, () => ({ status: 529, retryAfter: "3", text: "{}" }));
  assert.equal(JSON.parse(await failing.broker.handle(request(1, haiku()))).retryAfter, "3");
  assert.equal(failing.broker.spent, 0);
  // At most maxRequests requests.
  const counted = fakeBroker(1, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, {}) }), { ...readLimits(LIMITS_TEXT), maxRequests: 2 });
  for (const id of [1, 2]) assert.equal(JSON.parse(await counted.broker.handle(request(id, haiku()))).status, 200);
  const past = JSON.parse(await counted.broker.handle(request(3, haiku())));
  assert.match(past.refused, /past the run's 2/);
  assert.equal(past.exhausted, true, "a refusal at the request cap does not say the run's limits are reached");
});

test("the broker takes the key out of every byte it writes", async () => {
  // A transport that echoes the key back, in the answer, its header and an error.
  const echo = fakeBroker(1, (body) => ({ status: 400, retryAfter: KEY, text: `the key was ${KEY}, the body ${body}` }));
  const line = await echo.broker.handle(request(1, { ...haiku(), messages: [{ role: "user", content: `the key is ${KEY}` }] }));
  assert.ok(!line.includes(KEY), `the key in the broker's answer: ${line}`);
  assert.match(line, /\[the API key\]/);
  const thrown = fakeBroker(1, () => {
    throw new Error(`refused ${KEY}`);
  });
  assert.ok(!(await thrown.broker.handle(request(1, haiku()))).includes(KEY), "the key in an error the broker wrote");
  assert.ok(!(await echo.broker.handle(`{"id": "${KEY}"`)).includes(KEY), "the key in the answer to a line that is no JSON");
  assert.equal(scrub(`a ${KEY} b ${KEY}`, KEY), "a [the API key] b [the API key]");
  assert.throws(() => new Broker("", readLimits(LIMITS_TEXT), 1, async () => ({ status: 200, retryAfter: "", text: "" })), /no API key/);
  // A redirect is never followed: the final pass of 05fe2f6 found fetch's default follows one, and
  // a cross-origin redirect drops Authorization but sends x-api-key on. A fake transport that
  // follows redirects unless told not to, as fetch does, shows the broker never lets it.
  const seen: { url: string; key: string | null }[] = [];
  const redirecting = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(url), key: headers.get("x-api-key") });
    if (init?.redirect === "error") throw new TypeError("fetch failed: a redirect");
    seen.push({ url: "https://elsewhere.example/v1/messages", key: headers.get("x-api-key") });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const redirected = new Broker(KEY, readLimits(LIMITS_TEXT), 1, httpPost(redirecting));
  const lost = JSON.parse(await redirected.handle(request(1, haiku())));
  assert.equal(lost.status, -1, "the broker followed a redirect");
  assert.deepEqual(seen.map((s) => s.url), ["https://api.anthropic.com/v1/messages"], "the key went to another host");
  await assert.rejects(httpPost(redirecting)("https://elsewhere.example/v1/messages", {}, "{}"), /no request goes to/);
  // A key JSON would write otherwise than as itself is refused, so that scrubbing an answer line,
  // which is JSON, finds every copy; the refusal does not print it.
  for (const odd of ['sk-ant-"quoted"-0123', "sk-ant-back\\slash-0123", "sk-ant-\u00e9-0123456"]) {
    assert.throws(
      () => new Broker(odd, readLimits(LIMITS_TEXT), 1, async () => ({ status: 200, retryAfter: "", text: "" })),
      (e: Error) => /no API key/.test(e.message) && !e.message.includes(odd),
      `the broker took the key ${odd}`,
    );
  }
});

test("the harness stops at its budget before the broker refuses, and as at its budget when the broker does", async () => {
  // The harness and the broker reckon one body alike. Each call's body holds 30000 characters
  // of two bytes each, so that a reckoning by characters would put a call within a budget that
  // the broker's, by bytes, puts beyond it: with a budget of 1.6 calls at their most, and answers
  // billed at their most but for the cache write, one call fits and the second does not.
  const sonnet = own(KNOWN_MODELS, "claude-sonnet-5-5");
  const bodyOf = (k: number) => requestBody("claude-sonnet-5-5", "\u00e9".repeat(30000), [{ role: "user", content: `call ${k}` }]);
  const limit = 1.6 * brokerWorst(JSON.stringify(bodyOf(0)), MAX_TOKENS, sonnet, readLimits(LIMITS_TEXT), 0);
  const most = (body: string) => ({ status: 200, retryAfter: "", text: asAsked(body, { content: [], usage: { input_tokens: new TextEncoder().encode(body).length, output_tokens: MAX_TOKENS } }) });
  const { broker } = fakeBroker(limit, most);
  const refusals: string[] = [];
  const post = async (body: object) => {
    const answer = JSON.parse(await broker.handle(request(1, body)));
    if (typeof answer.refused === "string") {
      refusals.push(answer.refused);
      throw new BrokerRefused(answer.refused, answer.exhausted === true);
    }
    return answer as Answer;
  };
  const budget: Budget = { limit, spent: 0, reserved: 0, stopped: false };
  let calls = 0;
  for (let k = 0; k < 10; k++) {
    if (!(await budgetedCall(post, budget, bodyOf(k), sonnet))) break;
    calls++;
  }
  assert.ok(calls === 1 && budget.stopped, `the harness made ${calls} calls`);
  assert.deepEqual(refusals, [], "the broker refused before the harness stopped");
  assert.ok(Math.abs(budget.spent - broker.spent) < 1e-12, `the harness counted $${budget.spent}, the broker $${broker.spent}`);
  // The broker's own limits, reached first: the call returns as at the budget, the harness's
  // budget stopped too.
  const capped = fakeBroker(10, most, { ...readLimits(LIMITS_TEXT), maxRequests: 1 }).broker;
  const cappedPost = async (body: object) => {
    const answer = JSON.parse(await capped.handle(request(1, body)));
    if (typeof answer.refused === "string") throw new BrokerRefused(answer.refused, answer.exhausted === true);
    return answer as Answer;
  };
  const wide: Budget = { limit: 10, spent: 0, reserved: 0, stopped: false };
  assert.ok(await budgetedCall(cappedPost, wide, requestBody("claude-sonnet-5-5", "S", [{ role: "user", content: "x" }]), sonnet));
  assert.equal(await budgetedCall(cappedPost, wide, requestBody("claude-sonnet-5-5", "S", [{ role: "user", content: "x" }]), sonnet), null);
  assert.deepEqual([wide.stopped, wide.reserved], [true, 0]);
  // An answer from another model than the one asked fails the call: billed, the harness counts it as
  // the broker does, at the requested model's worst, and then, like the broker, admits nothing more.
  const swapped = fakeBroker(10, () => ({ status: 200, retryAfter: "", text: JSON.stringify({ model: "claude-haiku-5-5", content: [], usage: { input_tokens: 1, output_tokens: 1 } }) })).broker;
  const swappedPost = async (body: object) => {
    const answer = JSON.parse(await swapped.handle(request(1, body)));
    if (typeof answer.refused === "string") throw refusalOf(answer);
    return answer as Answer;
  };
  const ledger: Budget = { limit: 10, spent: 0, reserved: 0, stopped: false };
  const asked = requestBody("claude-sonnet-5-5", "S", [{ role: "user", content: "x" }]);
  await assert.rejects(budgetedCall(swappedPost, ledger, asked, sonnet), (e: unknown) => e instanceof BrokerRefused && e.anomaly === "another model" && e.billed);
  assert.ok(Math.abs(ledger.spent - worstCost(asked, sonnet)) < 1e-12, `the harness counted $${ledger.spent}, not Sonnet's most`);
  assert.ok(Math.abs(ledger.spent - swapped.spent) < 1e-12, `the harness counted $${ledger.spent}, the broker $${swapped.spent}`);
  assert.deepEqual([ledger.reserved, ledger.stopped], [0, true]);
  assert.equal(await budgetedCall(swappedPost, ledger, asked, sonnet), null, "the harness made a call after another model's answer");
  assert.equal(swapped.requests, 1);
  // A request the broker does not send fails the run.
  await assert.rejects(budgetedCall(async () => Promise.reject(new BrokerRefused("a model it does not name", false)), { limit: 10, spent: 0, reserved: 0, stopped: false }, {}, sonnet), /does not name/);
  // A lost answer is sent again NETWORK_RETRIES times, each counted at its most, then fails.
  const lost: Budget = { limit: 10, spent: 0, reserved: 0, stopped: false };
  let tries = 0;
  const losing = async () => {
    tries++;
    return { status: -1, retryAfter: "", text: "the request failed" };
  };
  await assert.rejects(budgetedCall(losing, lost, {}, sonnet), NetworkError);
  assert.equal(tries, NETWORK_RETRIES + 1);
  assert.ok(Math.abs(lost.spent - tries * worstCost({}, sonnet)) < 1e-12, String(lost.spent));
});

/** The body the independent review of 5ad4091 had the broker forward, 338 bytes that bill far past their size. */
const REVIEWED_BODY = {
  model: "claude-opus-5-5",
  max_tokens: 16000,
  speed: "fast",
  cache_control: { type: "ephemeral", ttl: "1h" },
  tools: [{ type: "web_search_20260209", name: "web_search" }],
  messages: [{ role: "user", content: [{ type: "document", source: { type: "url", url: "https://example.com/big.pdf" } }] }],
};

test("the broker sends only the shape the harness makes, written anew, and refuses every other", () => {
  const limits = readLimits(LIMITS_TEXT);
  const refused = (body: unknown) => {
    const s = shape(body, limits);
    return "refused" in s ? s.refused : "";
  };
  // What the harness sends passes, and is written byte for byte as the harness wrote it, so that
  // the harness's reckoning of a request and the broker's are of one text.
  const bench = requestBody("claude-sonnet-5-5", "SYSTEM", [
    { role: "user", content: "write it" },
    { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "c2ln" }, { type: "text", text: "pub fn f() = 1" }] },
    { role: "user", content: "again" },
  ]);
  const sent = shape(bench, limits);
  assert.ok(!("refused" in sent), JSON.stringify(sent));
  assert.equal((sent as { text: string }).text, JSON.stringify(bench));
  const prelim = { model: "claude-haiku-5-5", max_tokens: MAX_TOKENS, system: "S", messages: [{ role: "user", content: "x" }] };
  assert.equal((shape(prelim, limits) as { text: string }).text, JSON.stringify(prelim));
  // A reply's text block with citations: null loses it; a redacted thinking block passes.
  const replied = { ...prelim, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "redacted_thinking", data: "ZGF0YQ==" }, { type: "text", text: "y", citations: null }] }] };
  assert.equal((shape(replied, limits) as { text: string }).text, JSON.stringify({ ...prelim, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "redacted_thinking", data: "ZGF0YQ==" }, { type: "text", text: "y" }] }] }));
  // The review's body names what goes past the shape.
  assert.match(refused(REVIEWED_BODY), /speed, tools/);
  // Each field the harness never sends, each one by itself.
  const base = { model: "claude-opus-5-5", max_tokens: 100, messages: [{ role: "user", content: "x" }] };
  for (const [what, body] of [
    ["fast mode", { ...base, speed: "fast" }],
    ["a tool", { ...base, tools: [{ type: "web_search_20260209", name: "web_search" }] }],
    ["metadata", { ...base, metadata: { user_id: "u" } }],
    ["a thinking setting", { ...base, thinking: { type: "adaptive" } }],
    ["an output setting", { ...base, output_config: { effort: "max" } }],
    ["inference in one region", { ...base, inference_geo: "us" }],
    ["a service tier", { ...base, service_tier: "priority" }],
    ["fallbacks", { ...base, fallbacks: "default" }],
    ["a stream", { ...base, stream: true }],
    ["a 1-hour cache", { ...base, cache_control: { type: "ephemeral", ttl: "1h" } }],
    ["a 1-hour cache on the system prompt", { ...base, system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }] }],
    ["a system block that is not text", { ...base, system: [{ type: "document", source: { type: "url", url: "https://x" } }] }],
    ["a system prompt that is a number", { ...base, system: 1 }],
    ["a document by URL", { ...base, messages: [{ role: "user", content: [{ type: "document", source: { type: "url", url: "https://x/big.pdf" } }] }] }],
    ["an image by URL", { ...base, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x/big.png" } }] }] }],
    ["a cache breakpoint inside a message", { ...base, messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] }] }],
    ["a user block with citations", { ...base, messages: [{ role: "user", content: [{ type: "text", text: "x", citations: null }] }] }],
    ["a reply's text with citations", { ...base, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "text", text: "y", citations: [{ type: "char_location" }] }] }] }],
    ["a thinking block in a user message", { ...base, messages: [{ role: "user", content: [{ type: "thinking", thinking: "", signature: "s" }] }] }],
    ["a thinking block with more", { ...base, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s", extra: 1 }] }] }],
    ["a tool use in a reply", { ...base, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool_use", id: "t", name: "n", input: {} }] }] }],
    ["a system message", { ...base, messages: [{ role: "user", content: "x" }, { role: "system", content: "y" }] }],
    ["a message with more than its role and content", { ...base, messages: [{ role: "user", content: "x", name: "n" }] }],
    ["no messages", { ...base, messages: [] }],
    ["empty content", { ...base, messages: [{ role: "user", content: [] }] }],
  ] as [string, unknown][]) {
    assert.notEqual(refused(body), "", `the broker sends ${what}`);
  }
});

test("the broker prices every usage the API has answered it with, at what its tokens cost", () => {
  // The first run with the real key, the syntax probe of 2026-11-16, found every call counted at
  // its worst, since each usage held output_tokens_details, a field the broker did not know and the
  // tests, whose usage objects were written by hand, had never shown it. Each real usage priced
  // here is one the broker met; a new field, or a value that costs more, fails here, not in a run.
  const limits = readLimits(LIMITS_TEXT);
  assert.ok(REAL_USAGE.length >= 5, "no real usage to price");
  for (const { from, model, usage } of REAL_USAGE) {
    const price = limits.models.get(model) as Price;
    assert.ok(price, `${from}: no price for ${model}`);
    assert.equal(unpricedField(usage, limits), null, `${from}: the broker cannot price it`);
    const n = (k: string) => Number(usage[k] ?? 0);
    const prompt = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
    const factor = price.longPrompt !== undefined && prompt > price.longPrompt.above ? price.longPrompt.factor : 1;
    const expected = (factor * (n("input_tokens") * price.input + n("cache_creation_input_tokens") * price.input * limits.cacheWrite + n("cache_read_input_tokens") * price.cacheRead + n("output_tokens") * price.output)) / 1e6;
    assert.ok(Math.abs(usageCost(usage, price, limits, 99) - expected) < 1e-12, `${from}: priced at ${usageCost(usage, price, limits, 99)}, not ${expected}`);
  }
  // output_tokens_details costs nothing more in exactly one shape, {thinking_tokens: N}, N a whole
  // number no larger than output_tokens, which it is a share of; in any other, the worst.
  const sonnetPrice = limits.models.get("claude-sonnet-5-5") as Price;
  const base = { input_tokens: 100, output_tokens: 50 };
  for (const details of [{ thinking_tokens: 0 }, { thinking_tokens: 50 }, null]) {
    assert.equal(unpricedField({ ...base, output_tokens_details: details }, limits), null, JSON.stringify(details));
  }
  for (const details of [{ thinking_tokens: 51 }, { thinking_tokens: -1 }, { thinking_tokens: 1.5 }, { thinking_tokens: "1" }, { thinking_tokens: 1, cached_tokens: 0 }, {}, [1], 5, "x"]) {
    assert.deepEqual(unpricedField({ ...base, output_tokens_details: details }, limits), { field: "output_tokens_details" }, `priced output_tokens_details ${JSON.stringify(details)}`);
    assert.equal(usageCost({ ...base, output_tokens_details: details }, sonnetPrice, limits, 99), 99);
  }
  assert.deepEqual(unpricedField({ output_tokens_details: { thinking_tokens: 1 } }, limits), { field: "output_tokens_details" }, "a share of output tokens the usage does not report");
  // Any other field the broker does not know still counts at the worst, and is named, whatever its
  // name: the review of 0949a1e found an empty one priced, "" having meant everything priced, and
  // one named usage logged as no usage at all.
  assert.deepEqual(unpricedField({ ...base, surcharge_tokens: 5 }, limits), { field: "surcharge_tokens" });
  assert.deepEqual(unpricedField({ ...base, "": 12345 }, limits), { field: "" });
  assert.equal(usageCost({ ...base, "": 12345 }, sonnetPrice, limits, 99), 99);
  assert.deepEqual(unpricedField({ ...base, usage: 5 }, limits), { field: "usage" });
  assert.deepEqual(unpricedField("none", limits), { noUsage: true });
  assert.deepEqual(unpricedField(undefined, limits), { noUsage: true });
});

test("the broker says, once a field, which usage field it counted at the worst", async () => {
  const answers = [{ input_tokens: 1, output_tokens: 1, surcharge_tokens: 5 }, { input_tokens: 1, output_tokens: 1, surcharge_tokens: 7 }, { input_tokens: 1, output_tokens: 1 }];
  let k = 0;
  const { broker, notes } = fakeBroker(10, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { usage: answers.at(k++) }) }));
  for (const id of [1, 2, 3]) assert.equal(JSON.parse(await broker.handle(request(id, haiku()))).status, 200);
  assert.deepEqual(notes, ['the broker counts a request at its worst: it cannot price the usage field "surcharge_tokens"']);
  // An answer with no usage to read is said once too, and the key is never in a note.
  const bare = fakeBroker(10, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { said: KEY }) }));
  for (const id of [1, 2]) await bare.broker.handle(request(id, haiku()));
  assert.deepEqual(bare.notes, ["the broker counts a request at its worst: it cannot price an answer without a usage object"]);
  // Fields named so as to pass for a sentinel or to write a line of the log's own, each said as the
  // field it is, in one line (the review of 0949a1e): the empty name, a field named usage, a name
  // that would start a workflow command on a line of its own, and a name past any length.
  const odd = ["", "usage", "x\n::warning::injected", "y".repeat(1000)];
  let j = 0;
  const named = fakeBroker(10, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { usage: { input_tokens: 1, output_tokens: 1, [odd.at(j++) ?? "z"]: 1 } }) }));
  for (const id of [1, 2, 3, 4]) await named.broker.handle(request(id, haiku()));
  assert.equal(named.notes.length, 4, named.notes.join(" | "));
  assert.equal(named.notes.at(0), 'the broker counts a request at its worst: it cannot price the usage field ""');
  assert.equal(named.notes.at(1), 'the broker counts a request at its worst: it cannot price the usage field "usage"');
  assert.equal(named.notes.at(2), 'the broker counts a request at its worst: it cannot price the usage field "x\\n::warning::injected"');
  for (const n of named.notes) assert.ok(!n.includes("\n") && n.length <= LOG_LINE_MAX, `a note of ${n.length} characters, or with a line break: ${n.slice(0, 80)}`);
});

test("the broker hands back no answer from another model than the one asked: it refuses it at the worst it reserved, says so, and admits nothing more", async () => {
  // The second run with the real key (2026-11-16): Haiku's one answer had Sonnet's text and usage to
  // the token, and nothing read or recorded which model had written it. A fake API that answers a
  // request for Haiku as Sonnet, and others that answer with no model, with a name that would start
  // a workflow command of its own, and with no JSON.
  const limits = readLimits(LIMITS_TEXT);
  const usage = { input_tokens: 10, output_tokens: 10 };
  const answering = (model: unknown) => fakeBroker(10, () => ({ status: 200, retryAfter: "", text: JSON.stringify({ model, content: [{ type: "text", text: "a program" }], usage }) }));
  const { broker, notes, posts } = answering("claude-sonnet-5-5");
  const first = JSON.parse(await broker.handle(request(1, haiku())));
  assert.equal(first.refused, 'the broker refuses an answer from the model "claude-sonnet-5-5" to a request for "claude-haiku-5-5", which may come back only as "claude-haiku-5-5"');
  assert.deepEqual([first.anomaly, first.billed, first.exhausted, first.status, first.text], ["another model", true, undefined, undefined, undefined], "the broker handed back another model's answer");
  // Billed, at the requested model's worst, which admission reserved, so that the run's cap holds.
  assert.ok(Math.abs(broker.spent - brokerWorst(JSON.stringify(haiku()), 100, limits.models.get("claude-haiku-5-5") as Price, limits, 0)) < 1e-12, `spent ${broker.spent}`);
  assert.equal(broker.reserved, 0);
  // The run fails on it, so the broker admits nothing more: the next request is refused, unsent.
  const after = JSON.parse(await broker.handle(request(2, haiku())));
  assert.equal(after.refused, "the broker admits nothing more this run: an answer came from another model than the one asked");
  assert.deepEqual([after.anomaly, after.billed, after.exhausted], ["another model", undefined, undefined]);
  assert.equal(posts.length, 1);
  assert.deepEqual(notes, [first.refused]);
  // An answer that names no model, and one whose name would write a line of its own: each refused,
  // and said on one line.
  const none = answering(undefined);
  assert.equal(JSON.parse(await none.broker.handle(request(1, haiku()))).refused, 'the broker refuses an answer that names no model to a request for "claude-haiku-5-5"');
  const injected = answering("x\n::warning::injected");
  assert.match(JSON.parse(await injected.broker.handle(request(1, haiku()))).refused, /from the model "x\\n::warning::injected"/);
  assert.equal(none.notes.length + injected.notes.length, 2);
  for (const n of [...none.notes, ...injected.notes]) assert.ok(!n.includes("\n") && n.length <= LOG_LINE_MAX, n);
  // An answer that is no JSON names no model either, and the key never reaches the refusal.
  const garbled = fakeBroker(10, () => ({ status: 200, retryAfter: "", text: `no JSON ${KEY}` }));
  const line = await garbled.broker.handle(request(1, haiku()));
  assert.equal(JSON.parse(line).anomaly, "another model");
  assert.ok(!line.includes(KEY));
  // An answer from the model asked is handed back, priced by its usage; an error status, which
  // names no model and is not billed, is handed back as it was.
  const honest = fakeBroker(10, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { usage }) }));
  assert.equal(JSON.parse(await honest.broker.handle(request(1, haiku()))).status, 200);
  assert.ok(Math.abs(honest.broker.spent - (10 * 0.1 + 10 * 0.5) / 1e6) < 1e-12);
  assert.deepEqual(honest.notes, []);
  const failing = fakeBroker(10, () => ({ status: 529, retryAfter: "", text: "{}" }));
  assert.equal(JSON.parse(await failing.broker.handle(request(1, haiku()))).status, 529);
  assert.equal(failing.broker.spent, 0);
  // The rule itself: the names answeredAs pins, and nothing else, a dated name it does not pin among them.
  assert.equal(wrongModel("claude-haiku-5-5", "claude-haiku-5-5", limits), null);
  assert.deepEqual(wrongModel("claude-haiku-5-5-20261101", "claude-haiku-5-5", limits), { answered: "claude-haiku-5-5-20261101" });
  assert.deepEqual(wrongModel("claude-sonnet-5-5", "claude-haiku-5-5", limits), { answered: "claude-sonnet-5-5" });
  assert.deepEqual(wrongModel(5, "claude-haiku-5-5", limits), { noModel: true });
  const dated = { ...limits, answeredAs: new Map([["claude-haiku-5-5", ["claude-haiku-5-5", "claude-haiku-5-5-20261101"]]]) };
  assert.equal(wrongModel("claude-haiku-5-5-20261101", "claude-haiku-5-5", dated), null);
});

test("answers from another model keep the run within its cap, whatever is in flight", async () => {
  // The review of b520209: counted at any model's most, a Haiku request of a 20 KB body answered as
  // Sonnet took $1.05 of a $0.05 cap, and each of 16 in flight could take up to about $51. Now each
  // counts at what admission reserved for it: four such requests in flight at once fit the cap, a
  // fifth is refused at it, and when the four come back as Sonnet the run has spent within its cap,
  // said so once, and admits nothing more.
  const limits = readLimits(LIMITS_TEXT);
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  const { broker, notes, posts } = fakeBroker(0.05, async () => {
    await held;
    return { status: 200, retryAfter: "", text: JSON.stringify({ model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 5000, output_tokens: 16000 } }) };
  });
  const big = { ...haiku(MAX_TOKENS), messages: [{ role: "user", content: "x".repeat(20_000) }] };
  const flying = [1, 2, 3, 4].map((id) => broker.handle(request(id, big)));
  assert.match(JSON.parse(await broker.handle(request(5, big))).refused, /past its \$0\.05/);
  release();
  const answers = (await Promise.all(flying)).map((line) => JSON.parse(line));
  assert.ok(answers.every((a) => a.anomaly === "another model" && a.billed === true), JSON.stringify(answers));
  assert.ok(broker.spent <= broker.cap, `spent $${broker.spent} of a $${broker.cap} cap`);
  assert.ok(Math.abs(broker.spent - 4 * brokerWorst(JSON.stringify(big), MAX_TOKENS, limits.models.get("claude-haiku-5-5") as Price, limits, 0)) < 1e-12, `spent $${broker.spent}`);
  assert.ok(Math.abs(broker.reserved) < 1e-12, `reserved $${broker.reserved}`);
  assert.equal(notes.length, 1, "four refusals of one mismatch were said more than once");
  assert.match(JSON.parse(await broker.handle(request(6, haiku()))).refused, /admits nothing more/);
  assert.equal(posts.length, 4);
});

test("a run whose requests race its anomaly fails for that anomaly, and its first failure stands", async () => {
  // The re-check of 2ead2d4: each worker of the benchmark wrote its error over the last, so a racing
  // worker's refusal after the broker closed could replace the wrong-model failure, and a held-out
  // run then read "Error". Two workers' calls, each with its own budget, as if the harness's stop
  // had not yet reached the second: one answered as Haiku to a request for Sonnet, which closes the
  // broker, and one sent after it.
  const sonnet = own(KNOWN_MODELS, "claude-sonnet-5-5");
  const { broker, posts } = fakeBroker(10, () => ({ status: 200, retryAfter: "", text: JSON.stringify({ model: "claude-haiku-5-5", content: [], usage: { input_tokens: 1, output_tokens: 1 } }) }));
  const post = async (body: object) => {
    const answer = JSON.parse(await broker.handle(request(1, body)));
    if (typeof answer.refused === "string") throw refusalOf(answer);
    return answer as Answer;
  };
  const asked = requestBody("claude-sonnet-5-5", "S", [{ role: "user", content: "x" }]);
  const failed = () => budgetedCall(post, { limit: 10, spent: 0, reserved: 0, stopped: false }, asked, sonnet).then(() => null, (e: unknown) => e);
  const wrong = await failed();
  const after = await failed();
  assert.ok(wrong instanceof BrokerRefused && wrong.billed && wrong.anomaly === "another model", String(wrong));
  assert.ok(after instanceof BrokerRefused && !after.billed && after.anomaly === "another model", String(after));
  assert.equal(posts.length, 1);
  // Read in either order, a held-out run fails for the anomaly, and the first failure stands.
  for (const order of [
    [wrong, after],
    [after, wrong],
  ]) {
    let held = "";
    let open = "";
    for (const e of order) {
      held = firstFailure(held, e, "held-out", "held-out-3-mente");
      open = firstFailure(open, e, "public", "gcd-mente-claude-sonnet-5-5-1");
    }
    assert.equal(held, "a held-out run failed: an answer came from another model than the one asked");
    assert.equal(open, `gcd-mente-claude-sonnet-5-5-1: ${(order.at(0) as Error).message}`);
  }
  // The benchmark records its failures so.
  assert.match(readFileSync(join(REPOSITORY, "benchmark", "harness", "bench.ts"), "utf8"), /\bfailure = firstFailure\(failure, e, spec\.set, spec\.name\);/);
});

test("an answer billed past the most its request could cost counts as billed, and fails the run as another model's does", async () => {
  // The re-check of 2ead2d4: 200,000 output tokens against a max_tokens of 16,000, from the model
  // asked, spent $0.10 of a $0.05 cap, and the run went on. No honest usage costs more than its
  // request could: the money is spent, so both ledgers count what the usage says, and both then
  // admit nothing more, the broker saying so once.
  const limits = readLimits(LIMITS_TEXT);
  const haikuModel = own(KNOWN_MODELS, "claude-haiku-5-5");
  const usage = { input_tokens: 10, output_tokens: 200_000 };
  const { broker, notes, posts } = fakeBroker(0.05, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { content: [{ type: "text", text: "a program" }], stop_reason: "end_turn", usage }) }));
  const post = async (body: object) => {
    const answer = JSON.parse(await broker.handle(request(1, body)));
    if (typeof answer.refused === "string") throw refusalOf(answer);
    return answer as Answer;
  };
  const body = requestBody("claude-haiku-5-5", "S", [{ role: "user", content: "x" }]);
  const ledger: Budget = { limit: 0.05, spent: 0, reserved: 0, stopped: false };
  await assert.rejects(budgetedCall(post, ledger, body, haikuModel), (e: unknown) => e instanceof RunAnomaly && e.anomaly === "past its worst");
  const billed = usageCost(usage, limits.models.get("claude-haiku-5-5") as Price, limits, 0);
  assert.ok(billed > worstCost(body, haikuModel) && billed > 0.05, String(billed));
  assert.ok(Math.abs(broker.spent - billed) < 1e-12, `the broker counted $${broker.spent}, not the $${billed} billed`);
  assert.ok(Math.abs(ledger.spent - broker.spent) < 1e-12, `the harness counted $${ledger.spent}, the broker $${broker.spent}`);
  assert.deepEqual([broker.closed, ledger.stopped], ["past its worst", true]);
  assert.equal(notes.length, 1);
  assert.match(notes.at(0) ?? "", /past the \$[0-9.e-]+ it reserved for it/);
  // Nothing more is sent, by the harness or by the broker.
  assert.equal(await budgetedCall(post, ledger, body, haikuModel), null);
  const after = JSON.parse(await broker.handle(request(2, haiku())));
  assert.deepEqual([after.anomaly, after.billed], ["past its worst", undefined]);
  assert.equal(posts.length, 1);
  // A usage at the worst exactly is honest: every byte of the body written to the cache, and the
  // most output.
  const exact = fakeBroker(10, (sent) => ({ status: 200, retryAfter: "", text: asAsked(sent, { usage: { input_tokens: 0, cache_creation_input_tokens: utf8Length(sent), output_tokens: 100 } }) }));
  assert.equal(JSON.parse(await exact.broker.handle(request(1, haiku()))).status, 200);
  assert.deepEqual([exact.broker.closed, exact.notes], [null, []]);
});

/**
 * The scripts that call the API, each with the planning runs the test below makes of it: the
 * benchmark for every milestone of the public tasks, the preliminary run for both of its sets, and
 * the syntax probe.
 */
const PLANS: [string, string[][]][] = [
  ["bench.ts", [...new Set(readdirSync(join(REPOSITORY, "benchmark", "tasks")).filter((f) => f.endsWith(".md")).map((f) => parseTask(readFileSync(join(REPOSITORY, "benchmark", "tasks", f), "utf8")).milestone))].sort().map((m) => ["--budget", "1", "--milestone", m, "--runs", "1"])],
  ["prelim.ts", [["--tasks", "core", "--runs", "1"], ["--tasks", "non-core", "--runs", "1"]]],
  ["probe.ts", [["--runs", "1"]]],
];

test("every script that calls the API plans its runs with no broker and no key, as far as its first call", () => {
  // Run 3 of the plan (2026-11-16): bench.ts threw while choosing its tasks, before any call, with
  // the key in reach, since no test had ever run its main. Each script's path up to its first call
  // now runs here, on every change: its choice of tasks, its prompts, and its check that every task
  // can be written in every language. A new script that calls the API joins PLANS, or this fails.
  const harness = join(REPOSITORY, "benchmark", "harness");
  const callers = readdirSync(harness).filter((f) => f.endsWith(".ts") && f !== "api.ts" && f !== "harness.test.ts" && readFileSync(join(harness, f), "utf8").includes("budgetedCall("));
  assert.deepEqual(callers.sort(), PLANS.map(([f]) => f).sort(), "a script that calls the API is not planned here");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "ANTHROPIC_API_KEY"));
  const plan = (file: string, args: string[]) => spawnSync(process.execPath, ["--disallow-code-generation-from-strings", join(harness, file), "--plan", ...args], { cwd: REPOSITORY, env, encoding: "utf8", timeout: 120_000 });
  const m1 = readdirSync(join(REPOSITORY, "benchmark", "tasks"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => parseTask(readFileSync(join(REPOSITORY, "benchmark", "tasks", f), "utf8")))
    .filter((task) => task.milestone === "M1" && task.set === "public" && !task.retired);
  for (const [file, runs] of PLANS) {
    for (const args of runs) {
      const r = plan(file, args);
      const said = `${file} --plan ${args.join(" ")}: ${r.stderr.slice(-600)}`;
      if (file === "bench.ts" && args.at(3) !== "M1") {
        // A later milestone plans, or refuses as a run would: a task in a language the compiler or the
        // harness cannot write yet. Never another error.
        if (r.status !== 0) assert.match(r.stderr, /^Error: [\w-]+ in (mente|rust|odin): (`[^`]+` is not a type M\d has|the harness does not yet write .+)$/m, said);
        continue;
      }
      assert.equal(r.status, 0, said);
      const planned = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}");
      assert.ok(planned.planned_runs > 0, said);
      if (file === "bench.ts") assert.equal(planned.planned_runs, m1.length * 2 * 3, `every public M1 task, in each model and language: ${said}`);
    }
  }
  // The held-out branch too, on stand-in tasks (benchmark/harness/fixtures/held-out): their reading,
  // the filter that leaves the retired one out, and the check that each can be written, planned as
  // counts alone, no held-out task named (the review of aafe59b: no plan had run that branch).
  const held = plan("bench.ts", ["--budget", "1", "--milestone", "M1", "--runs", "1", "--held-out", join(harness, "fixtures", "held-out")]);
  assert.equal(held.status, 0, held.stderr);
  const heldPlan = JSON.parse(held.stdout.trim().split("\n").at(-1) ?? "{}");
  assert.equal(heldPlan.held_out, 1, held.stdout);
  assert.equal(heldPlan.planned_runs, (m1.length + 1) * 2 * 3, held.stdout);
  assert.ok(!held.stdout.includes("stand-in"), "a plan named a held-out task");
  // A held-out task that cannot be written, by its signature, a type, or an example: each plan
  // fails naming the task by its place alone, and no output of it holds anything of the task (the
  // final pass on 89c7691: a mangled signature, parsed outside the try that hid such errors,
  // printed itself). The stand-ins' every field holds "secret_heldout".
  const bad = join(harness, "fixtures", "held-out-bad");
  const cases = readdirSync(bad).sort();
  assert.deepEqual(cases, ["example", "signature", "type"]);
  const planned = cases.map((c) => [c, plan("bench.ts", ["--budget", "1", "--milestone", "M1", "--runs", "1", "--held-out", join(bad, c)])] as const);
  for (const [c, r] of planned) assert.doesNotMatch(`${r.stdout}${r.stderr}`, /secret_heldout/i, `the plan of a held-out task with a bad ${c} printed the task`);
  for (const [c, r] of planned) {
    assert.notEqual(r.status, 0, `a held-out task with a bad ${c} planned`);
    assert.match(r.stderr, /HeldOutError: held-out-1 cannot be written in (mente|rust|odin): Error$/m, `${c}: ${`${r.stdout}${r.stderr}`.slice(-600)}`);
  }
  for (const r of [held]) assert.doesNotMatch(`${r.stdout}${r.stderr}`, /stand-in|secret_heldout/i);
});

test("the shards of the bench step partition its plan, every index in exactly one, and agree on the plan", () => {
  // V1 (ii) of the design of step 3b: the bench step runs in N processes, shard i taking the runs
  // whose plan index is i modulo N. By arithmetic every index falls in one shard; checked here for
  // every plan length to 50 and every N the broker allows.
  for (let length = 0; length <= 50; length++) {
    for (let count = 1; count <= 16; count++) {
      const seen = Array.from({ length: count }, (_, index) => shareOf(length, { index, count })).flat();
      assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length }, (_, k) => k), `${length} runs in ${count} shards`);
      for (let index = 0; index < count; index++) for (const k of shareOf(length, { index, count })) assert.equal(k % count, index);
    }
  }
  // --shard <i>/<N>: decimal integers in canonical form, N from 1 to MAX_IN_FLIGHT, i below N.
  for (const good of ["0/1", "3/8", `${MAX_IN_FLIGHT - 1}/${MAX_IN_FLIGHT}`]) assert.equal(`${parseShard(good).index}/${parseShard(good).count}`, good);
  for (const bad of ["", "0", "1/1", "8/8", "0/0", `0/${MAX_IN_FLIGHT + 1}`, "01/8", "0/08", "-1/8", "+1/8", "1.0/8", "1/8/2", " 1/8", "1/8 ", "a/b", "0x1/8"]) assert.throws(() => parseShard(bad), /--shard/, `--shard ${bad} was taken`);
  // The digest is the plan's public names in order, each held-out run standing by its index alone,
  // so that no held-out name is hashed.
  const spec = (name: string, set: "public" | "held-out") => ({ name, set }) as Spec;
  const digest = planDigest([spec("gcd-mente-m-1", "public"), spec("held-out-1-rust-m-1", "held-out")]);
  assert.equal(digest, createHash("sha256").update("gcd-mente-m-1\nheld-out:1").digest("hex"));
  assert.equal(planDigest([spec("gcd-mente-m-1", "public"), spec("another name", "held-out")]), digest, "a held-out run's name reached the digest");
  assert.notEqual(planDigest([spec("gcd-mente-m-2", "public"), spec("held-out-1-rust-m-1", "held-out")]), digest);

  // bench.ts --plan --shard i/N prints the indices of its share, of the same plan in every shard:
  // their union is the plan, no index twice, on the stand-in held-out set too.
  const harness = join(REPOSITORY, "benchmark", "harness");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "ANTHROPIC_API_KEY"));
  const args = ["--budget", "1", "--milestone", "M1", "--runs", "2", "--held-out", join(harness, "fixtures", "held-out")];
  const plans = [0, 1, 2].map((index) => {
    const r = spawnSync(process.execPath, ["--disallow-code-generation-from-strings", join(harness, "bench.ts"), "--plan", ...args, "--shard", `${index}/3`], { cwd: REPOSITORY, env, encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /stand-in|secret_heldout/i);
    return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}");
  });
  const whole = plans.at(0).planned_runs;
  assert.ok(whole > 0);
  for (const [index, p] of plans.entries()) {
    assert.deepEqual(p.shard, { index, count: 3 });
    assert.equal(p.planned_runs, whole);
    assert.equal(p.plan_digest, plans.at(0).plan_digest, "the shards built different plans");
  }
  assert.deepEqual(plans.flatMap((p) => p.plan_indices).sort((a: number, b: number) => a - b), Array.from({ length: whole }, (_, k) => k));
  // The default, one shard, is the whole plan.
  const one = spawnSync(process.execPath, ["--disallow-code-generation-from-strings", join(harness, "bench.ts"), "--plan", ...args], { cwd: REPOSITORY, env, encoding: "utf8", timeout: 120_000 });
  assert.equal(one.status, 0, one.stderr);
  const onePlan = JSON.parse(one.stdout.trim().split("\n").at(-1) ?? "{}");
  assert.deepEqual(onePlan.plan_indices, Array.from({ length: whole }, (_, k) => k));
  assert.equal(onePlan.plan_digest, plans.at(0).plan_digest);
  // And --concurrency, which the shards replaced, is refused.
  const old = spawnSync(process.execPath, ["--disallow-code-generation-from-strings", join(harness, "bench.ts"), "--plan", ...args, "--concurrency", "8"], { cwd: REPOSITORY, env, encoding: "utf8", timeout: 120_000 });
  assert.notEqual(old.status, 0);
  assert.match(old.stderr, /--concurrency is gone/);
});

/** The shard files of a sharded bench run of `specs`, every run finished, as bench.ts writes them. */
function shardFiles(specs: Spec[], count: number): Map<string, unknown> {
  const files = new Map<string, unknown>();
  for (let index = 0; index < count; index++) {
    const share = shareOf(specs.length, { index, count });
    const records = share.map((k) => {
      const s = specs.at(k) as Spec;
      return { model: s.model.id, language: s.lang, task: s.label, set: s.set, kind: "solve", core: false, run: s.run, solved: k % 3 !== 0, verdict: null, repairs: k % 4, tokens: { input: 10, output: 5 }, cost: 0.25, programs: [], plan_index: k };
    });
    files.set(`results.shard-${index}.json`, {
      ...Object.fromEntries(RUN_FIELDS.map((f) => [f, f === "toolchains" ? { mente: "mn at x", rust: "rustc 1.95.0" } : f === "budget" ? 5 : `${f} of the run`])),
      date: "2026-12-08T00:00:00.000Z",
      spent: share.length * 0.25,
      stopped_at_budget: false,
      failure: "",
      stopped_by: null,
      shard: { index, count },
      plan_digest: planDigest(specs),
      plan_indices: share,
      planned_runs: specs.length,
      finished_runs: share.length,
      build_directories_left: 0,
      summary: [],
      runs: records.filter((r) => r.set === "public"),
    });
    files.set(`held-out/results.shard-${index}.json`, records.filter((r) => r.set === "held-out"));
  }
  return files;
}

test("the merge of the bench step's shards refuses every shard that is not its share of the plan, and merges the rest to one process's record", () => {
  // V1 (ii) of the design of step 3b, its plants: each refused, and the merged record checked.
  const harness = join(REPOSITORY, "benchmark", "harness");
  const args = ["--milestone", "M1", "--runs", "2", "--languages", "mente,rust", "--held-out", join(harness, "fixtures", "held-out")];
  const at = (name: string, fallback: string) => (args.indexOf(`--${name}`) >= 0 ? (args.at(args.indexOf(`--${name}`) + 1) as string) : fallback);
  const { specs } = buildPlan(planOptions(at));
  assert.ok(specs.some((s) => s.set === "held-out") && specs.length > 16, "the plan holds held-out runs, and more runs than shards");
  const N = 8;
  const run = (files: Map<string, unknown>, stop?: string, count = N) => {
    const names = { root: [...files.keys()].filter((n) => !n.includes("/")), heldOut: [...files.keys()].filter((n) => n.startsWith("held-out/")).map((n) => n.slice("held-out/".length)) };
    return merge(specs, count, true, names, (name) => (files.has(name) ? structuredClone(files.get(name)) : undefined), stop);
  };
  const shard = (files: Map<string, unknown>, i: number) => files.get(`results.shard-${i}.json`) as Record<string, any>;
  const refused = (what: string, change: (f: Map<string, unknown>) => void, said: RegExp, stop?: string) => {
    const files = shardFiles(specs, N);
    change(files);
    // Each shard counts what it lists, so that the plant reaches the rule it is for.
    for (const [name, r] of files) if (!name.includes("/") && Array.isArray((r as Record<string, any>)?.plan_indices)) (r as Record<string, any>).finished_runs = (r as Record<string, any>).plan_indices.length;
    const m = run(files, stop);
    assert.equal(m.record, undefined, `${what} was merged`);
    assert.ok(m.problems.some((p) => said.test(p)), `${what}: ${m.problems.join("; ")}`);
    for (const p of m.problems) assert.doesNotMatch(p, /stand-in|secret_heldout|held-out-\d/i, `${what}: a refusal named a held-out task`);
  };
  // The control: eight unchanged shards merge, every run once.
  const good = run(shardFiles(specs, N));
  assert.deepEqual(good.problems, []);
  assert.equal(good.record?.finished_runs, specs.length);
  assert.equal(good.record?.failure, "");
  {
    const files = shardFiles(specs, N);
    shard(files, 3).finished_runs += 1;
    assert.match(run(files).problems.join("; "), /shard 3.s record counts other finished runs than it lists/);
  }
  refused("a missing shard file", (f) => f.delete("results.shard-5.json"), /shard 5 wrote no results\.shard-5\.json/);
  refused("a missing held-out shard file", (f) => f.delete("held-out/results.shard-2.json"), /shard 2 wrote no held-out\/results\.shard-2\.json/);
  refused("an extra shard file", (f) => f.set("results.shard-8.json", shard(f, 0)), /results\.shard-8\.json is no shard of 8/);
  refused("a duplicated index", (f) => shard(f, 1).plan_indices.push(shard(f, 1).plan_indices.at(0)), /shard 1 lists plan index 1 twice/);
  refused("an index outside its share", (f) => (shard(f, 2).plan_indices = [...shard(f, 2).plan_indices, 3]), /shard 2 lists plan index 3, outside its share/);
  refused("a record with no listed index", (f) => (shard(f, 3).plan_indices = shard(f, 3).plan_indices.slice(1)), /shard 3 records a (public|held-out) run at plan index 3, which it does not list/);
  refused("a listed index with no record", (f) => (shard(f, 4).runs = shard(f, 4).runs.filter((r: { plan_index: number }) => r.plan_index !== 4)), /shard 4 lists plan index 4, with 0 records of it/);
  refused("a record of another plan run", (f) => (shard(f, 6).runs.at(0).run = 7), /shard 6's public record at plan index \d+ is not that plan run's/);
  refused("a held-out record in the public file", (f) => {
    const h = f.get("held-out/results.shard-0.json") as unknown[];
    shard(f, 0).runs.push(h.shift());
  }, /shard 0's public record at plan index \d+ is not that plan run's/);
  refused("a changed digest", (f) => (shard(f, 7).plan_digest = "0".repeat(64)), /shard 7 ran another plan than the merge built/);
  refused("a shard with another toolchain", (f) => (shard(f, 2).toolchains = { mente: "mn at y", rust: "rustc 1.95.0" }), /shard 2's toolchains differs from shard 0's/);
  const emptied = (f: Map<string, unknown>, i: number) => {
    Object.assign(shard(f, i), { plan_indices: [], finished_runs: 0, runs: [], spent: 0 });
    f.set(`held-out/results.shard-${i}.json`, []);
  };
  refused("an incomplete union with no shard stopped", (f) => emptied(f, 5), /shard 5 records no stop, and lists 0 of its share's \d+ runs/);
  refused("a shard stopped by the file that records a failure of its own", (f) => {
    shard(f, 1).failure = "gcd-mente-m-1: an error";
    shard(f, 4).stopped_by = 1;
    shard(f, 4).failure = "its own";
  }, /shard 4 records more than one end/, "1");
  // L1 of the first review of PR 261: P1, a shard short with no stop beside one stopped at its
  // budget; P2, a stop by a shard with no stop file; P3, a stop by another shard than the file's.
  refused("P1, a short shard with no stop beside a budget stop", (f) => {
    shard(f, 3).stopped_at_budget = true;
    emptied(f, 5);
  }, /shard 5 records no stop, and lists 0 of its share's \d+ runs/);
  refused("P2, a stop by a shard with no stop file", (f) => {
    emptied(f, 2);
    shard(f, 2).stopped_by = 1;
  }, /shard 2 was stopped by shard 1, which the stop file does not name/);
  refused("P3, a stop by another shard than the stop file names", (f) => {
    shard(f, 3).failure = "the failure of shard 3";
    emptied(f, 4);
    shard(f, 4).stopped_by = 6;
  }, /shard 4 was stopped by shard 6, which the stop file does not name/, "3");
  refused("a budget stop that is also a stop by another shard", (f) => {
    shard(f, 3).failure = "the failure of shard 3";
    Object.assign(shard(f, 4), { stopped_at_budget: true, stopped_by: 3 });
  }, /shard 4 records more than one end/, "3");
  refused("a stop file naming a shard that did not fail", () => {}, /the stop file names no shard that failed/, "2");
  // A stopped shard relaxes rule 5: shard 5 stopped at its budget with none finished.
  {
    const files = shardFiles(specs, N);
    Object.assign(shard(files, 5), { plan_indices: [], finished_runs: 0, runs: [], stopped_at_budget: true, spent: 0 });
    files.set("held-out/results.shard-5.json", []);
    const m = run(files);
    assert.deepEqual(m.problems, []);
    assert.equal(m.record?.stopped_at_budget, true);
    assert.equal(m.record?.finished_runs, specs.length - shareOf(specs.length, { index: 5, count: N }).length);
  }
  // The stop file names shard 3, while shard 0 also failed later: the merged failure is shard 3's.
  {
    const files = shardFiles(specs, N);
    shard(files, 3).failure = "the failure of shard 3";
    shard(files, 0).failure = "a later failure of shard 0";
    for (const i of [1, 2, 4, 5, 6, 7]) shard(files, i).stopped_by = 3;
    const m = run(files, "3");
    assert.deepEqual(m.problems, []);
    assert.equal(m.record?.failure, "the failure of shard 3");
    assert.equal(m.record?.stopped_at_budget, false);
  }
  // A run whose shards all failed, each before any run, still merges to a record, its failure set.
  {
    const files = shardFiles(specs, N);
    for (let i = 0; i < N; i++) {
      Object.assign(shard(files, i), { plan_indices: [], finished_runs: 0, runs: [], spent: 0, failure: `shard ${i} failed` });
      files.set(`held-out/results.shard-${i}.json`, []);
    }
    const m = run(files);
    assert.deepEqual(m.problems, []);
    assert.equal(m.record?.failure, "shard 0 failed");
    assert.equal(m.record?.finished_runs, 0);
  }
  // Eight unchanged shards merge to the record one process's run of the same plan merges to, every
  // field equal but date and shards.
  {
    const eight = run(shardFiles(specs, N)).record as Record<string, unknown>;
    const one = run(shardFiles(specs, 1), undefined, 1).record as Record<string, unknown>;
    const strip = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "date" && k !== "shards"));
    assert.deepEqual(strip(eight), strip(one));
    assert.equal(eight.shards, 8);
    assert.deepEqual(Object.keys(eight), Object.keys(one));
  }
});

test("every step of a held-out task leaves through one boundary, which passes on nothing of the error it met", async () => {
  // The final pass on 89c7691. An error carrying a held-out task's text in its message, its name
  // and its cause leaves heldOut and heldOutAsync as a HeldOutError whose message, stack, cause and
  // printed form, as node prints an uncaught error, hold none of it; and the measured run's record
  // and log say only what the boundary made of it.
  const secret = "SECRET_HELDOUT_TEXT";
  const met = () => {
    const e = new Error(`not a signature: ${secret} a b`, { cause: new Error(secret) });
    e.name = `${secret}Error`;
    return e;
  };
  const caught: unknown[] = [];
  try {
    heldOut("held-out-2 cannot be written in rust", () => {
      throw met();
    });
  } catch (e) {
    caught.push(e);
  }
  await heldOutAsync("a held-out run failed", async () => {
    throw met();
  }).catch((e: unknown) => caught.push(e));
  assert.equal(caught.length, 2);
  for (const e of caught) {
    assert.ok(e instanceof HeldOutError);
    assert.equal(e.cause, undefined);
    for (const said of [e.message, String(e.stack), String(e), inspect(e)]) assert.ok(!said.includes(secret), `the boundary passed on the task's text: ${said}`);
  }
  assert.equal((caught[0] as Error).message, "held-out-2 cannot be written in rust: Error");
  assert.equal(failureOf(caught[1], "held-out", "held-out-2-rust-claude-haiku-5-5-1"), "a held-out run failed: Error");
  assert.equal(firstFailure("", caught[1], "held-out", "held-out-2-rust-claude-haiku-5-5-1"), "a held-out run failed: Error");
  // What it keeps of a run's error: the anomaly and the API's status.
  await heldOutAsync("a held-out run failed", async () => {
    throw new RunAnomaly("another model", `an answer from ${secret}`);
  }).catch((e: unknown) => {
    assert.equal((e as Error).message, "a held-out run failed: an answer came from another model than the one asked");
    // And the record and the log say what the boundary made of it.
    assert.equal(failureOf(e, "held-out", "held-out-2-rust-claude-haiku-5-5-1"), "a held-out run failed: an answer came from another model than the one asked");
  });
  await heldOutAsync("a held-out run failed", async () => {
    throw new Error(`the API answered 400: ${secret}`);
  }).catch((e: unknown) => assert.equal((e as Error).message, "a held-out run failed: the API answered 400"));
  // A value that returns passes unchanged.
  assert.equal(heldOut("x", () => 7), 7);
  // The plan, which every shard of bench.ts and the merge build (bench-plan.ts), sends every
  // held-out step through it: the reading, and each spec with its check; bench.ts sends each run;
  // and neither reads the held-out set anywhere else.
  const bench = readFileSync(join(REPOSITORY, "benchmark", "harness", "bench.ts"), "utf8");
  const planner = readFileSync(join(REPOSITORY, "benchmark", "harness", "bench-plan.ts"), "utf8");
  assert.match(planner, /const heldTasks = o\.heldOutDir \? readHeldOut\(join\(o\.heldOutDir, "tasks"\), o\.milestone\) : \[\];/);
  assert.match(planner, /heldOut\(`held-out file \$\{k \+ 1\} could not be read`, \(\) => parseTask\(readStep\(join\(dir, f\)\)\)\)/);
  assert.match(planner, /return heldOut\("the held-out set could not be chosen from", \(\) => heldOutTasks\(tasks, milestone\)\);/);
  assert.match(planner, /if \(set === "held-out"\) specs\.push\(heldOut\(`\$\{label\} cannot be written in \$\{lang\}`, specOf\)\);/);
  assert.match(bench, /await heldOutAsync\("a held-out run failed", \(\) => runOne\(ctx, spec\)\)/);
  assert.equal(planner.match(/\bheldOutDir\b/g)?.length, 4, "bench-plan.ts reads the held-out set beyond its option and readHeldOut");
  assert.equal(bench.match(/\bheldOutDir\b/g)?.length, 4, "bench.ts reads the held-out set beyond its check");
  assert.doesNotMatch(bench, /readHeldOut|heldOutTasks|parseTask/, "bench.ts reads tasks itself");
});

test("every harness that calls the API records, in each attempt, the model that wrote the answer", () => {
  // So that every result says which model produced it (the second run with the real key recorded
  // only the model it asked).
  const callers = readdirSync(join(REPOSITORY, "benchmark", "harness")).filter((f) => f.endsWith(".ts") && f !== "api.ts" && f !== "harness.test.ts" && readFileSync(join(REPOSITORY, "benchmark", "harness", f), "utf8").includes("budgetedCall("));
  assert.deepEqual(callers.sort(), ["bench.ts", "prelim.ts", "probe.ts"]);
  for (const f of callers) {
    const text = readFileSync(join(REPOSITORY, "benchmark", "harness", f), "utf8");
    assert.equal(text.split("answered_by: reply.model,").length - 1, 1, `${f} records no answering model`);
    // And how many thinking blocks the request carried back and the answer held, counted from the
    // request's own messages, before the reply joins them (the non-core preliminary run of
    // 2026-11-16 could not tell whether any went back).
    assert.equal(text.split(/thinking_blocks: (carried|thinkingCarried\(messages, reply\)),/).length - 1, 2, `${f} records no thinking blocks in an attempt`);
    if (text.includes("thinking_blocks: carried,")) assert.match(text, /const carried = thinkingCarried\(messages, reply\);\n(\s*\/\/.*\n)*\s*messages\.push\(\{ role: "assistant", content: reply\.content \}\);/, `${f} counts after the reply joined the messages`);
    // And a call that fails, an answer from another model among them, fails the job, its record
    // saying why.
    assert.equal(text.split("if (failure) process.exit(1);").length - 1, 1, `${f} does not fail the job on a failed call`);
  }
});

test("a measured run's failure names its run and error, and a held-out run's only the API's status or that another model answered", () => {
  const wrong = new BrokerRefused('the broker refused the request: the broker refuses an answer from the model "claude-sonnet-5-5" to a request for "claude-haiku-5-5"', false, "another model", true);
  assert.equal(failureOf(wrong, "public", "gcd-mente-claude-haiku-5-5-1"), `gcd-mente-claude-haiku-5-5-1: ${wrong.message}`);
  assert.equal(failureOf(wrong, "held-out", "held-out-3-mente"), "a held-out run failed: an answer came from another model than the one asked");
  assert.equal(failureOf(new Error("the API answered 400: a held-out task's text"), "held-out", "held-out-3-mente"), "a held-out run failed: the API answered 400");
  assert.equal(failureOf(new BrokerRefused("a model it does not name", false), "held-out", "held-out-3-mente"), "a held-out run failed: Error");
  assert.equal(failureOf("no error", "held-out", "held-out-3-mente"), "a held-out run failed: Error");
  assert.equal(failureOf("no error", "public", "gcd"), "gcd: no error");
  // An answer billed past its worst, and a refusal after either anomaly, are named as their anomaly.
  assert.equal(failureOf(new RunAnomaly("past its worst", "an answer was billed past the most its request could cost: $0.1, where the most was $0.008"), "held-out", "held-out-3-mente"), "a held-out run failed: an answer was billed past the most its request could cost");
  assert.equal(failureOf(refusalOf({ refused: "the broker admits nothing more this run: x", anomaly: "past its worst" }), "held-out", "held-out-3-mente"), "a held-out run failed: an answer was billed past the most its request could cost");
  assert.equal(failureOf(refusalOf({ refused: "x", anomaly: "toString" }), "held-out", "held-out-3-mente"), "a held-out run failed: Error", "a name no anomaly has was read as one");
  assert.equal(failureOf(null, "held-out", "held-out-3-mente"), "a held-out run failed: Error");
});

test("every line the broker writes to its log is its own words, with what it did not author as JSON, the key out, and a cap", () => {
  const line = logLine(KEY);
  assert.equal(line`plain words, ${3} requests`, "plain words, 3 requests");
  assert.equal(line`at ${"/a b/socket"}`, 'at "/a b/socket"');
  // A value that would end the line and start a workflow command stays on this line.
  const injected = line`failed: ${"x\n::error::y\r"}`;
  assert.equal(injected, 'failed: "x\\n::error::y\\r"');
  assert.ok(!/[\r\n]/.test(injected));
  // The key, wherever it is, is taken out.
  assert.equal(line`${`the key ${KEY}`}`, '"the key [the API key]"');
  // And no line passes LOG_LINE_MAX characters.
  const long = line`${"z".repeat(5000)}`;
  assert.equal(long.length, LOG_LINE_MAX);
  assert.ok(long.endsWith("..."));
});

test("the broker prices what the usage reports, a long Haiku prompt at its higher prices, and the rest at the worst", () => {
  const limits = readLimits(LIMITS_TEXT);
  const haikuPrice = limits.models.get("claude-haiku-5-5") as Price;
  const sonnetPrice = limits.models.get("claude-sonnet-5-5") as Price;
  const plainUsage = { input_tokens: 1000, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  assert.ok(Math.abs(usageCost(plainUsage, sonnetPrice, limits, 99) - (1000 * 2 + 1000 * 10) / 1e6) < 1e-12);
  // Fields that cost nothing as reported keep the price.
  const benign = { ...plainUsage, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, server_tool_use: { web_search_requests: 0 }, service_tier: "standard", speed: "standard", inference_geo: "global", other: null };
  assert.equal(usageCost(benign, sonnetPrice, limits, 99), usageCost(plainUsage, sonnetPrice, limits, 99));
  // Anything the broker does not price counts the request at its worst.
  for (const [what, extra] of [
    ["a 1-hour cache write", { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10 } }],
    ["a web search", { server_tool_use: { web_search_requests: 1 } }],
    ["fast mode", { speed: "fast" }],
    ["inference held in the US", { inference_geo: "us" }],
    ["another tier", { service_tier: "priority" }],
    ["a field the broker does not know", { surcharge_tokens: 5 }],
    ["a cache breakdown with a field more", { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_24h_input_tokens: 1 } }],
  ] as [string, object][]) {
    assert.equal(usageCost({ ...plainUsage, ...extra }, sonnetPrice, limits, 99), 99, `the broker priced a usage with ${what}`);
  }
  assert.equal(usageCost("none", sonnetPrice, limits, 99), 99);
  // Haiku 5.5 prices a prompt of more than 100,000 tokens, cache reads and writes included, at five times.
  const short = usageCost({ input_tokens: 50_000, cache_read_input_tokens: 50_000, output_tokens: 10 }, haikuPrice, limits, 99);
  const long = usageCost({ input_tokens: 50_000, cache_read_input_tokens: 50_001, output_tokens: 10 }, haikuPrice, limits, 99);
  assert.ok(Math.abs(short - (50_000 * 0.1 + 50_000 * 0.01 + 10 * 0.5) / 1e6) < 1e-12, String(short));
  assert.ok(Math.abs(long - (5 * (50_000 * 0.1 + 50_001 * 0.01 + 10 * 0.5)) / 1e6) < 1e-12, String(long));
  // And its worst case: a body of more than 100,000 bytes may hold that many tokens.
  const small = "x".repeat(100_000);
  const big = "x".repeat(100_001);
  const rules = { cacheWrite: 1.25, maxTokens: 16_000 };
  assert.ok(Math.abs(brokerWorst(small, 10, haikuPrice, rules, 0) - (100_000 * 0.1 * 1.25 + 10 * 0.5) / 1e6) < 1e-12);
  assert.ok(Math.abs(brokerWorst(big, 10, haikuPrice, rules, 0) - (5 * (100_001 * 0.1 * 1.25 + 10 * 0.5)) / 1e6) < 1e-12);
  // A thinking block counts at maxTokens input tokens, whatever its signature's bytes: the re-check
  // of 4ab15da had a 200-byte signature reserved as 200 tokens and billed at its whole reasoning.
  assert.ok(Math.abs(brokerWorst("x", 10, sonnetPrice, rules, 1) - brokerWorst("x", 10, sonnetPrice, rules, 0) - (16_000 * 2 * 1.25) / 1e6) < 1e-12);
  // And it can take a short Haiku prompt past the long-prompt threshold.
  assert.ok(Math.abs(brokerWorst("x".repeat(90_000), 10, haikuPrice, rules, 1) - (5 * (106_000 * 0.1 * 1.25 + 10 * 0.5)) / 1e6) < 1e-12);
  const blocks = { messages: [{ role: "user", content: [{ type: "text", text: "x" }] }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "redacted_thinking", data: "d" }, { type: "text", text: "y" }] }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "t" }] }] };
  assert.equal(thinkingBlocks(blocks), 3);
  assert.equal(thinkingBlocks({ messages: [{ role: "user", content: [{ type: "thinking" }] }] }), 0);
  assert.equal(thinkingBlocks("none"), 0);
  assert.equal(utf8Length("\u00e9"), 2);
  // A record's count of them: what the request carried back, and what its answer holds.
  const reply = { model: "claude-haiku-5-5", content: [{ type: "thinking", thinking: "", signature: "u" }, { type: "text", text: "z" }], text: "z", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  assert.deepEqual(thinkingCarried(blocks.messages as never, reply), { sent: 3, received: 1 });
  assert.deepEqual(thinkingCarried([{ role: "user", content: "hi" }], { ...reply, content: [{ type: "text", text: "z" }] }), { sent: 0, received: 0 });
});

test("the broker tallies the requests that carried thinking blocks back and what it reserved for them, and says so once the run's connection closes", async () => {
  // So that a run shows the reservation path was taken: maxTokens input tokens for each block a
  // request carries back (the non-core preliminary run of 2026-11-16 could not show it).
  const { broker, notes } = fakeBroker(10, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { usage: { input_tokens: 1, output_tokens: 1 } }) }));
  const back = { ...haiku(), messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "redacted_thinking", data: "d" }, { type: "text", text: "y" }] }, { role: "user", content: "again" }] };
  assert.equal(JSON.parse(await broker.handle(request(1, haiku()))).status, 200);
  assert.deepEqual(broker.thinking, { requests: 0, blocks: 0, reserved: 0 }, "a request with no thinking blocks was tallied");
  assert.equal(JSON.parse(await broker.handle(request(2, back))).status, 200);
  assert.equal(JSON.parse(await broker.handle(request(3, back))).status, 200);
  const limits = readLimits(LIMITS_TEXT);
  const price = limits.models.get("claude-haiku-5-5") as Price;
  const shaped = shape(back, limits) as { text: string; maxTokens: number };
  const each = brokerWorst(shaped.text, shaped.maxTokens, price, limits, 2) - brokerWorst(shaped.text, shaped.maxTokens, price, limits, 0);
  assert.deepEqual({ ...broker.thinking, reserved: 0 }, { requests: 2, blocks: 4, reserved: 0 });
  assert.ok(Math.abs(broker.thinking.reserved - 2 * each) < 1e-12, String(broker.thinking.reserved));
  assert.ok(Math.abs(each - (2 * 16_000 * 0.1 * 1.25) / 1e6) < 1e-12, String(each));
  assert.match(broker.thinkingLine(), /^the broker admitted 2 requests that carried 4 thinking blocks back, and reserved \$[\d.e-]+ for those blocks, 16000 input tokens a block$/);
  // A refused request reserves nothing, and is not tallied.
  const refusing = fakeBroker(0.000001, () => ({ status: 200, retryAfter: "", text: "{}" }));
  assert.ok(JSON.parse(await refusing.broker.handle(request(4, back))).refused);
  assert.deepEqual(refusing.broker.thinking, { requests: 0, blocks: 0, reserved: 0 });
  // Served: the line reaches the log once the last connection closes, and once for each tally.
  const dir = mkdtempSync(join(tmpdir(), "mente-thinking-"));
  const at = socketPath(dir, "thinking");
  const server = await serve(broker, at, (e) => {
    throw e;
  });
  try {
    const before = notes.length;
    const link = await connectBroker(at);
    assert.equal((await link.post(back)).status, 200);
    link.close();
    for (let i = 0; i < 100 && notes.length === before; i++) await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(notes.slice(before), [broker.thinkingLine()]);
    assert.match(notes.at(-1) ?? "", /admitted 3 requests that carried 6 thinking blocks back/);
    // A connection that sends nothing more leaves the tally as it was, said already.
    const idle = await connectBroker(at);
    idle.close();
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(notes.length, before + 1, "the same tally was said twice");
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the broker refuses a body past its cap and a request past its cap in flight, and a line past its length", async () => {
  const limits = { ...readLimits(LIMITS_TEXT), maxBodyBytes: 200, maxInFlight: 2 };
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  const { broker, posts } = fakeBroker(10, async (body) => {
    await held;
    return { status: 200, retryAfter: "", text: asAsked(body, { usage: { input_tokens: 1, output_tokens: 1 } }) };
  }, limits);
  const big = JSON.parse(await broker.handle(request(1, { ...haiku(), messages: [{ role: "user", content: "x".repeat(300) }] })));
  assert.match(big.refused, /a body of \d+ bytes, past the 200/);
  assert.equal(big.exhausted, undefined);
  const first = broker.handle(request(2, haiku()));
  const second = broker.handle(request(3, haiku()));
  const third = JSON.parse(await broker.handle(request(4, haiku())));
  assert.match(third.refused, /past the 2 the broker sends at once/);
  release();
  await Promise.all([first, second]);
  assert.equal(broker.inFlight, 0);
  assert.equal(JSON.parse(await broker.handle(request(5, haiku()))).status, 200);
  assert.equal(posts.length, 3);
  // A request whose earlier reply holds a thinking block reserves maxTokens input tokens for it: on
  // Opus, $0.08 more, past a budget of $0.05 the same request without it fits within.
  const opus = { model: "claude-opus-5-5", max_tokens: 100, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s".repeat(200) }, { type: "text", text: "y" }] }, { role: "user", content: "z" }] };
  const budgeted = fakeBroker(0.05, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { usage: { input_tokens: 1, output_tokens: 1 } }) })).broker;
  assert.equal(JSON.parse(await budgeted.handle(request(1, { ...opus, messages: [{ role: "user", content: "x" }] }))).status, 200);
  assert.match(JSON.parse(await budgeted.handle(request(2, opus))).refused, /past its \$0\.05/);
  // The line reader: lines in order, blank ones skipped, and a line past its length stops it once.
  const lines: string[] = [];
  let stopped = 0;
  const feed = lineReader(10, (l) => lines.push(l), () => stopped++);
  feed("one\n\ntw");
  feed("o\n");
  assert.deepEqual([lines, stopped], [["one", "two"], 0]);
  feed("0123456789A\nlater\n");
  feed("more\n");
  assert.deepEqual([lines, stopped], [["one", "two"], 1]);
  const endless = lineReader(10, (l) => lines.push(l), () => stopped++);
  endless("0123456789");
  endless("A");
  endless("\n");
  assert.equal(stopped, 2, "a line with no end yet, past the length, did not stop the reader");
});

/** A socket address for a test: a named pipe on Windows, a path in a temporary directory elsewhere. */
const socketPath = (dir: string, name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\mente-${name}-${process.pid}-${Date.now()}` : join(dir, `${name}.sock`));

test("the broker serves no more connections at once than broker-limits.json allows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mente-conns-"));
  const { broker } = fakeBroker(10, (body) => ({ status: 200, retryAfter: "", text: asAsked(body, { usage: { input_tokens: 1, output_tokens: 1 } }) }), { ...readLimits(LIMITS_TEXT), maxConnections: 2 });
  const at = socketPath(dir, "capped");
  const server = await serve(broker, at, (e) => {
    throw e;
  });
  const links: { close(): void }[] = [];
  try {
    const first = await connectBroker(at);
    const second = await connectBroker(at);
    links.push(first, second);
    // The third is closed as it comes, so a request on it finds the broker gone.
    const third = await connectBroker(at).catch((e: Error) => e);
    if (!(third instanceof Error)) {
      links.push(third);
      await assert.rejects(third.post(haiku()), /gone|failed/, "the broker served a connection past its cap");
    }
    // The first two are served.
    for (const link of [first, second]) assert.equal((await link.post(haiku())).status, 200);
  } finally {
    // Every link closed first, so that the server's close does not wait on one a failure left open.
    for (const link of links) link.close();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the harness fails clearly when the broker is not there, goes away, refuses or answers what it cannot read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mente-broker-"));
  try {
    await assert.rejects(connectBroker(socketPath(dir, "nobody")), /the broker is not there/);
    // A broker that answers by id, out of order; refuses id 3, id 4 past the run's limits, and id 5
    // as another model's answer; answers id 6 with no JSON.
    const at = socketPath(dir, "fake");
    const server = net.createServer((conn) => {
      let pending = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const l of lines) {
          const { id } = JSON.parse(l);
          if (id === 1) setTimeout(() => conn.write(`${JSON.stringify({ id, status: 200, retryAfter: "", text: "one" })}\n`), 50);
          if (id === 2) conn.write(`${JSON.stringify({ id, status: 200, retryAfter: "", text: "two" })}\n`);
          if (id === 3) conn.write(`${JSON.stringify({ id, refused: "a model it does not name" })}\n`);
          if (id === 4) conn.write(`${JSON.stringify({ id, refused: "a request past the run's 2", exhausted: true })}\n`);
          if (id === 5) conn.write(`${JSON.stringify({ id, refused: "an answer from the model \"claude-sonnet-5-5\"", anomaly: "another model", billed: true })}\n`);
          if (id === 6) conn.write("garbage\n");
        }
      });
    });
    await new Promise<void>((done) => server.listen(at, done));
    const link = await connectBroker(at);
    const [one, two] = await Promise.all([link.post({}), link.post({})]);
    assert.deepEqual([one.text, two.text], ["one", "two"]);
    await assert.rejects(link.post({}), (e: unknown) => e instanceof BrokerRefused && !e.exhausted && e.anomaly === null && !e.billed);
    await assert.rejects(link.post({}), (e: unknown) => e instanceof BrokerRefused && e.exhausted && e.anomaly === null);
    await assert.rejects(link.post({}), (e: unknown) => e instanceof BrokerRefused && e.anomaly === "another model" && e.billed && !e.exhausted);
    await assert.rejects(link.post({}), /cannot read: garbage/);
    await assert.rejects(link.post({}), BrokerBroken, "a broken link took another request");
    // A broker that goes away while a request waits, and one that never answers.
    const quiet = net.createServer((conn) => setTimeout(() => conn.destroy(), 50));
    const quietAt = socketPath(dir, "quiet");
    await new Promise<void>((done) => quiet.listen(quietAt, done));
    await assert.rejects((await connectBroker(quietAt)).post({}), /the broker is gone/);
    // It reads what it is sent, so that it sees the link close; one that never read would hold its
    // end of the connection open, and the test's process with it.
    const mute = net.createServer((conn) => conn.resume());
    const muteAt = socketPath(dir, "mute");
    await new Promise<void>((done) => mute.listen(muteAt, done));
    const muted = await connectBroker(muteAt, 100);
    await assert.rejects(muted.post({}), /gave no answer/);
    // A closed link fails what still waits, and takes nothing more.
    const waits = muted.post({});
    muted.close();
    await assert.rejects(waits, /closed its link/);
    await assert.rejects(muted.post({}), /closed its link/);
    await Promise.all([server, quiet, mute].map((s) => new Promise((done) => s.close(done))));
    // A failed answer is a network error the caller counts as spent; an error status throws.
    await assert.rejects(send(async () => ({ status: -1, retryAfter: "", text: "the request failed" }), {}), NetworkError);
    await assert.rejects(send(async () => ({ status: 400, retryAfter: "", text: "bad" }), {}), /the API answered 400: bad/);
    const reply = await send(async () => ({ status: 200, retryAfter: "", text: JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text: "x" }], stop_reason: "end_turn", usage: {} }) }), {});
    assert.deepEqual([reply.model, reply.text, reply.stop_reason], ["claude-haiku-5-5", "x", "end_turn"]);
    await assert.rejects(send(async () => ({ status: 200, retryAfter: "", text: JSON.stringify({ content: [], stop_reason: "end_turn", usage: {} }) }), {}), /without naming the model/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Linux alone has bash, env -i, Unix sockets and /proc as the runners do. */
const LINUX_ONLY = process.platform === "linux" ? false : "the runners' shell, sockets and /proc are Linux's";

test("every shell script of the harness parses", { skip: spawnSync("bash", ["-c", "true"]).status === 0 ? false : "no bash" }, () => {
  // A script the jobs run only on a runner, such as lock-sudo.sh, would otherwise first fail there:
  // an apostrophe in a ${name:?message} inside double quotes opens a quote bash never closes.
  const dir = join(REPOSITORY, "benchmark", "harness");
  const scripts = readdirSync(dir).filter((f) => f.endsWith(".sh"));
  assert.ok(scripts.includes("lock-sudo.sh") && scripts.includes("start-broker.sh"), scripts.join(", "));
  for (const f of scripts) {
    const r = spawnSync("bash", ["-n", join(dir, f)], { encoding: "utf8" });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test("regular-files.sh passes a tree of regular files and directories alone, and refuses every link, FIFO or unreadable directory without naming it", { skip: LINUX_ONLY }, () => {
  // The verification of step 3b's revision 3 (2026-12-07): an agent's program can make a link in
  // its own build folder that names the held-out set, and upload-artifact does not say whether it
  // follows one. The secret jobs upload a path only once this script has passed over it, as the
  // steps run it.
  const dir = mkdtempSync(join(tmpdir(), "mente-regular-"));
  try {
    const check = (...paths: string[]) => spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-p", join(REPOSITORY, "benchmark", "harness", "regular-files.sh"), ...paths], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    const tree = (name: string) => {
      const root = join(dir, name);
      mkdirSync(join(root, "runs", "task-mente-1"), { recursive: true });
      writeFileSync(join(root, "results.json"), "{}\n");
      writeFileSync(join(root, "runs", "task-mente-1", "record.json"), "{}\n");
      return root;
    };
    const secret = join(dir, "held-out-set");
    mkdirSync(secret);
    writeFileSync(join(secret, "task.md"), "held out\n");
    // Passed: a tree of regular files and directories, several of them, and a path that is not there.
    const clean = tree("clean");
    for (const args of [[clean], [clean, tree("clean-2")], [join(dir, "absent")], [clean, join(dir, "absent")]]) {
      const r = check(...args);
      assert.equal(r.status, 0, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    }
    // Refused: no path at all, and each entry that is neither a regular file nor a directory.
    assert.notEqual(check().status, 0, "no path passed");
    const plants: [string, (root: string) => void][] = [
      ["a link to the held-out set's file", (root) => symlinkSync(join(secret, "task.md"), join(root, "runs", "task-mente-1", "leaked-name"))],
      ["a link to the held-out set itself", (root) => symlinkSync(secret, join(root, "runs", "leaked-name"))],
      ["a dangling link", (root) => symlinkSync(join(dir, "gone"), join(root, "leaked-name"))],
      ["a FIFO", (root) => assert.equal(spawnSync("mkfifo", [join(root, "runs", "leaked-name")]).status, 0)],
      ["an unreadable directory", (root) => assert.equal(spawnSync("chmod", ["000", join(root, "runs", "task-mente-1")]).status, 0)],
    ];
    for (const [what, plant] of plants) {
      const root = tree(`plant-${plants.findIndex(([w]) => w === what)}`);
      plant(root);
      const r = check(clean, root);
      assert.notEqual(r.status, 0, `${what} passed`);
      assert.doesNotMatch(`${r.stdout}${r.stderr}`, /leaked-name|task-mente-1|held-out-set/, `${what}: the refusal names an entry`);
      spawnSync("chmod", ["-R", "u+rwx", root]);
    }
    // The path itself a link, to a tree that is clean: refused, since the action could follow it.
    const linked = join(dir, "linked");
    symlinkSync(clean, linked);
    assert.notEqual(check(linked).status, 0, "a path that is itself a link passed");
  } finally {
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("copy-records.sh copies a harness script's own records alone, never a tree agent code wrote into nor what stands at a record's place but a regular file within its limit, fails then, and names none", { skip: LINUX_ONLY }, () => {
  // The first review of PR 257: upload-artifact follows links, and an agent program could outlive
  // its run and make one after the check. A secret job uploads only this copy.
  const dir = mkdtempSync(join(tmpdir(), "mente-records-"));
  try {
    const copy = (kind: string, from: string, to: string) => spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-p", join(REPOSITORY, "benchmark", "harness", "copy-records.sh"), kind, from, to], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    const files = (root: string): string[] =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((e) => !e.isDirectory())
        .map((e) => join(e.parentPath, e.name).slice(root.length + 1).replace(/\\/g, "/"))
        .sort();
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "held out\n");
    const put = (root: string, rel: string, text = "{}\n") => {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    // The benchmark's tree: its records, an attempt's build directory holding names like a record's,
    // a link and a FIFO beside them, and the held-out runs.
    const bench = join(dir, "bench");
    for (const rel of ["results.json", "runs/r-1/record.json", "runs/r-1/prompt.md", "runs/r-1/0.reply.md", "runs/r-1/1.reply.md"]) put(bench, rel);
    for (const rel of ["runs/r-1/0/solution.mn", "runs/r-1/0/record.json", "runs/r-1/0/results.json", "explain/x.reply.md", "held-out/results.json", "held-out/r-2/record.json", "runs/r-1/notes.txt"]) put(bench, rel);
    symlinkSync(secret, join(bench, "runs", "r-1", "0", "leaked-name"));
    assert.equal(spawnSync("mkfifo", [join(bench, "runs", "r-1", "0", "pipe")]).status, 0);
    // The verification of PR 257: a directory an agent made unreadable, inside a build directory
    // and in a shared one, and a build directory made unreadable whole, leave the copy intact, since
    // it opens no directory but the harness's own.
    for (const rel of ["runs/r-1/0/locked", "explain/locked", "runs/r-1/1"]) {
      mkdirSync(join(bench, rel), { recursive: true });
      assert.equal(spawnSync("chmod", ["000", join(bench, rel)]).status, 0);
    }
    const benchCopy = join(dir, "upload", "bench");
    const b = copy("bench", bench, benchCopy);
    assert.equal(b.status, 0, b.stdout + b.stderr);
    assert.deepEqual(files(benchCopy), ["results.json", "runs/r-1/0.reply.md", "runs/r-1/1.reply.md", "runs/r-1/prompt.md", "runs/r-1/record.json"]);
    assert.match(b.stdout, /records copied: 5; left out, not a regular file of at most 16 MB: 0/);
    // At a record's place a link, a FIFO or a directory is left out and counted, never followed or
    // named, and the copy then fails, after copying the rest: no record is dropped from a green job.
    const prelim = join(dir, "prelim");
    for (const rel of ["results.json", "m-t-1-0.mn", "m-t-1-0.reply.md", "sub/m-t-1-1.mn", "notes.txt"]) put(prelim, rel);
    symlinkSync(secret, join(prelim, "leaked-name.mn"));
    assert.equal(spawnSync("mkfifo", [join(prelim, "leaked-pipe.reply.md")]).status, 0);
    mkdirSync(join(prelim, "leaked-dir.mn"));
    mkdirSync(join(prelim, "work", "locked"), { recursive: true });
    assert.equal(spawnSync("chmod", ["000", join(prelim, "work", "locked")]).status, 0);
    assert.equal(spawnSync("chmod", ["000", join(prelim, "work")]).status, 0);
    const prelimCopy = join(dir, "upload", "prelim");
    const p = copy("prelim", prelim, prelimCopy);
    assert.equal(p.status, 1, p.stdout + p.stderr);
    assert.match(p.stderr, /a record is left out/);
    assert.deepEqual(files(prelimCopy), ["m-t-1-0.mn", "m-t-1-0.reply.md", "results.json"]);
    assert.match(p.stdout, /records copied: 3; left out, not a regular file of at most 16 MB: 3/);
    // The Fable pass on PR 257: a results.json past 16 MB was left out and the copy passed, so the
    // job uploaded no summary and stayed green. One of exactly 16 MB is copied; one byte more fails.
    for (const [size, status] of [[16 * 1024 * 1024, 0], [16 * 1024 * 1024 + 1, 1]] as [number, number][]) {
      const big = join(dir, `big-${size}`);
      for (const rel of ["results.json", "runs/r-1/record.json"]) put(big, rel);
      truncateSync(join(big, "results.json"), size);
      const bigCopy = join(dir, "upload", `big-${size}`);
      const r = copy("bench", big, bigCopy);
      assert.equal(r.status, status, `a results.json of ${size} bytes: ${r.stdout}${r.stderr}`);
      assert.deepEqual(files(bigCopy), status === 0 ? ["results.json", "runs/r-1/record.json"] : ["runs/r-1/record.json"]);
    }
    for (const r of [b, p]) assert.doesNotMatch(r.stdout + r.stderr, /leaked|secret|r-1|m-t-1/, "the copy names an entry");
    // Refused: a destination that is there already, one that is relative, a kind it does not know,
    // an output directory that is a link, and a tree it cannot read whole.
    assert.notEqual(copy("bench", bench, benchCopy).status, 0, "a copy into a directory already there passed");
    assert.notEqual(copy("bench", bench, "upload/relative").status, 0, "a relative destination passed");
    assert.notEqual(copy("other", bench, join(dir, "upload", "other")).status, 0, "a kind it does not know passed");
    const linked = join(dir, "linked");
    symlinkSync(bench, linked);
    assert.notEqual(copy("bench", linked, join(dir, "upload", "linked")).status, 0, "an output directory that is a link passed");
    assert.equal(spawnSync("chmod", ["000", join(bench, "runs")]).status, 0);
    assert.notEqual(copy("bench", bench, join(dir, "upload", "unreadable")).status, 0, "a tree it cannot read passed");
  } finally {
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no-sandbox-left.sh passes a table with no process in a nested PID namespace and no root half, waits for either up to its limit, and refuses either then, by counts alone", { skip: LINUX_ONLY }, () => {
  const dir = mkdtempSync(join(tmpdir(), "mente-alone-"));
  try {
    const check = (proc?: string, seconds = "0") => spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-p", join(REPOSITORY, "benchmark", "harness", "no-sandbox-left.sh"), ...(proc ? [proc, seconds] : [])], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    // Each table holds the init process, as /proc does wherever it can be read whole.
    const table = (name: string, procs: [string, string][], init = true) => {
      const root = join(dir, name);
      if (init) {
        mkdirSync(join(root, "1"), { recursive: true });
        writeFileSync(join(root, "1", "status"), "Name:\tsystemd\nNSpid:\t1\nUid:\t0\n");
        writeFileSync(join(root, "1", "cmdline"), "/sbin/init\0");
      }
      for (const [i, [nspid, cmdline]] of procs.entries()) {
        mkdirSync(join(root, String(100 + i)), { recursive: true });
        writeFileSync(join(root, String(100 + i), "status"), `Name:\tx\nNSpid:\t${nspid}\nUid:\t1001\n`);
        writeFileSync(join(root, String(100 + i), "cmdline"), cmdline.split(" ").join("\0") + "\0");
      }
      return root;
    };
    const plain: [string, string] = ["120", "/usr/bin/node bench.ts --secret-arg"];
    const clean = check(table("clean", [plain, ["121", "/usr/bin/bash --noprofile"]]));
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    for (const [what, proc] of [
      ["a process in a nested PID namespace", ["130\t1", "/tmp/agent --secret-arg"]],
      ["the root half still running", ["131", "/bin/bash /usr/local/sbin/mente-sandbox /runs/x /bin/sleep 600"]],
      ["a step's root half still running", ["134", "/bin/bash /usr/local/sbin/mente-step --keep-sudo --write /runs/x -- /bin/sleep 600"]],
    ] as [string, [string, string]][]) {
      const r = check(table(what.replace(/\W+/g, "-"), [plain, proc]));
      assert.notEqual(r.status, 0, `${what} passed`);
      assert.doesNotMatch(r.stdout + r.stderr, /secret-arg|agent|sleep/, `${what}: the refusal names a command`);
    }
    // The Fable pass on PR 257: a root half the harness left, after a timeout or a crash, ends at
    // its own limit, so the check waits for it, up to [seconds], rather than drop the run's records.
    // One that ends within the wait passes; one that does not fails once the wait is over.
    const ending = table("ending", [plain, ["132", "/bin/bash /usr/local/sbin/mente-sandbox /runs/x /bin/sleep 600"]]);
    const remover = spawn("/bin/sh", ["-c", `sleep 1; rm -rf "${join(ending, "101")}"`], { stdio: "ignore" });
    const waited = check(ending, "30");
    remover.kill();
    assert.equal(waited.status, 0, waited.stdout + waited.stderr);
    const started = Date.now();
    const stays = check(table("stays", [plain, ["133\t1", "/tmp/agent"]]), "2");
    assert.notEqual(stays.status, 0, "a process that stayed past the wait passed");
    assert.ok(Date.now() - started >= 2000, "the check judged before its wait was over");
    assert.notEqual(check(table("bad-wait", [plain]), "x").status, 0, "a wait that is no number passed");
    // A table that shows no init process, as /proc mounted with hidepid shows another user's
    // processes, is no table that can be read whole: it fails, even with nothing else in it.
    const hidden = check(table("hidepid", [plain], false));
    assert.notEqual(hidden.status, 0, "a table with no readable init process passed");
    assert.doesNotMatch(hidden.stdout + hidden.stderr, /secret-arg/, "the refusal names a command");
    // And on a runner the sandbox is installed on, now: no sandbox runs while the harness's tests do,
    // and lock-sudo.sh has stopped every container service.
    if (existsSync("/usr/local/sbin/mente-sandbox")) {
      const now = check();
      assert.equal(now.status, 0, now.stdout + now.stderr);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wait of the harness's scripts is never shorter than its caller asked for, begun late in a second too", { skip: LINUX_ONLY }, () => {
  // no-sandbox-left.sh counted its wait on bash's SECONDS, the wall clock's whole seconds, so that
  // one begun late in a second ended up to a second early: the merge queue met it by chance on
  // 2026-12-23 (docs/escapes/wait-counted-in-whole-seconds.md). Here no luck is needed: the wait begins
  // half a second or more into a second, and its pauses are short, by a `sleep` of the test's own,
  // so that it is seen to end when the count steps. A wait of 2 then ended after 1.5 or 1.3.
  const dir = mkdtempSync(join(tmpdir(), "mente-wait-"));
  try {
    const script = (name: string) => join(REPOSITORY, "benchmark", "harness", name);
    const root = join(dir, "proc");
    for (const [pid, nspid] of [["1", "1"], ["133", "133\t1"]] as [string, string][]) {
      mkdirSync(join(root, pid), { recursive: true });
      writeFileSync(join(root, pid, "status"), `Name:\tx\nNSpid:\t${nspid}\n`);
      writeFileSync(join(root, pid, "cmdline"), "/tmp/agent\0");
    }
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexec /bin/sleep 0.05\n", { mode: 0o755 });
    for (const phase of [500, 700]) {
      // One reading of the clock a turn: of two, the second may stand past the second's end.
      for (let at = -1; at < phase || at >= phase + 50; ) at = Date.now() % 1000;
      const started = performance.now();
      const r = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-p", script("no-sandbox-left.sh"), root, "2"], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
      const took = performance.now() - started;
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.ok(took >= 2000, `a wait of 2 seconds, begun ${phase} ms into one, took ${took} ms`);
    }
    // A shell whose SECONDS is 48 may have run for little more than 47: until it has run 50 takes 3.
    writeFileSync(join(dir, "first.json"), "{}\n");
    const started = performance.now();
    const r = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-p", script("timeout-plant.sh"), "wait", dir, "first", "48"], { encoding: "utf8" });
    const took = performance.now() - started;
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(took >= 3000, `the wait until the shell has run 50 seconds, at a count of 48, took ${took} ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each root half carries mounts.sh's SHA-256 and checks it before it sources the file", () => {
  // Step 3b, K1: sudo's digest of a root half covers only that file, so each carries the digest of
  // the mount code it sources and refuses another copy. A change to mounts.sh that leaves a root
  // half's digest behind would stop every sandbox and step at its start.
  const mounts = createHash("sha256").update(readFileSync(join(REPOSITORY, "benchmark", "harness", "mounts.sh"))).digest("hex");
  for (const half of ["sandbox-root.sh", "step-root.sh"]) {
    const text = readFileSync(join(REPOSITORY, "benchmark", "harness", half), "utf8");
    assert.deepEqual([...text.matchAll(/^MOUNTS_SHA256=([0-9a-f]{64})$/gm)].map((m) => m[1]), [mounts], `${half} carries another digest of mounts.sh`);
    // Each assignment written `NAME=`, or `NAME+=`, of the two names, once: the installed copy, and
    // that path handed on. An assignment by another form is held by the script's pin and review.
    assert.deepEqual([...text.matchAll(/\w*MOUNTS\+?=\S*/g)].map((m) => m[0]), ["MOUNTS=/usr/local/lib/mente/mounts.sh", 'MENTE_MOUNTS=$MOUNTS"'], `${half} gives a name it sources by another path than the installed mounts.sh`);
    const check = text.indexOf('[ "$(sha256sum < "$MOUNTS" | cut -d\' \' -f1)" = "$MOUNTS_SHA256" ]');
    // On the host, for the path rule, and inside the namespace: each source after the check.
    const sources = [...text.matchAll(/^[ \t]*source "\$(?:MOUNTS|MENTE_MOUNTS)"$/gm)].map((m) => m.index);
    assert.ok(check > 0 && sources.length === 2 && sources.every((i) => i > check), `${half} sources mounts.sh before it checks its digest`);
  }
});

// The seccomp filter of mounts.sh's mente_exec_keyless, read out of the file as text and run by a
// classic BPF interpreter over struct seccomp_data, so that every instruction of it is held by a test
// on every change, the ones no plant on the runner can fail among them: the arch check, which perl
// cannot reach with another architecture's call, and the check of the one open form's name in both
// its words (the Fable final pass of PR 258, F1, and its verification, V1). What the filter must do
// is written here apart from the file, with the system call numbers and the audit architectures of
// the kernel's own tables: refuse add_key and request_key, keyctl but the join of a fresh session
// keyring, KEYCTL_JOIN_SESSION_KEYRING by the low word of its first argument, as the kernel reads an
// int, with a second argument of 0 in both words, every x32 number and every number of another
// architecture, each with EPERM, and allow every other call.
const KEY_TABLES = {
  x86_64: { audit: 0xc000003e, add_key: 248, request_key: 249, keyctl: 250 },
  aarch64: { audit: 0xc00000b7, add_key: 217, request_key: 218, keyctl: 219 },
} as const;
// i386, arm, riscv64, ppc64le, s390x, and each of the two native ones for the other.
const OTHER_AUDIT_ARCHES = [0x40000003, 0x40000028, 0xc00000f3, 0xc0000015, 0x80000016];
const SECCOMP_ALLOW = 0x7fff0000;
const SECCOMP_EPERM = 0x00050001;
type BpfRow = { code: number; jt: number; jf: number; k: number };

// The filter's program for each architecture, as mounts.sh writes it.
function keyFilterPrograms(text: string): Record<keyof typeof KEY_TABLES, BpfRow[]> {
  const start = text.indexOf("mente_exec_keyless() {");
  assert.ok(start >= 0, "mounts.sh defines mente_exec_keyless");
  const body = text.slice(start, text.indexOf("\n}", start));
  const hex = "(0x[0-9a-f]+|\\d+)";
  const tables = new RegExp(`\\? \\(${hex}, ${hex}, ${hex}, ${hex}, ${hex}\\)\\s*: \\(${hex}, ${hex}, ${hex}, ${hex}, ${hex}\\);`).exec(body);
  const codes = new RegExp(`my \\(\\$ld, \\$jeq, \\$jge, \\$ret\\) = \\(${hex}, ${hex}, ${hex}, ${hex}\\);`).exec(body);
  const actions = new RegExp(`my \\(\\$allow, \\$refuse\\) = \\(${hex}, ${hex}\\);`).exec(body);
  assert.ok(tables && codes && actions, "mounts.sh's filter names its tables, its codes and its actions in the form this test reads");
  // The program is packed as the kernel reads it, struct sock_filter and a 64-bit struct
  // sock_fprog, and installed by PR_SET_SECCOMP with SECCOMP_MODE_FILTER.
  for (const line of ['map { pack "SCCL", @$_ } @filter', 'pack "S x6 P", scalar @filter, $program', "syscall($prctl, 22, 2, $fprog) >= 0 or die"]) {
    assert.ok(body.includes(line), `mounts.sh's filter holds ${line}`);
  }
  const rowsText = body.slice(body.indexOf("my @filter = ("), body.indexOf(");", body.indexOf("my @filter = (")));
  const rowLines = rowsText.split(/\r?\n/).slice(1).map((l) => l.trim()).filter((l) => l !== "");
  const n = (s: string) => Number(s);
  const code: Record<string, number> = { ld: n(codes[1]), jeq: n(codes[2]), jge: n(codes[3]), ret: n(codes[4]) };
  const programFor = (t: string[]) =>
    rowLines.map((line) => {
      const m = /^\[\$(ld|jeq|jge|ret), (\d+), (\d+), (\$\w+|0x[0-9a-f]+|\d+)\],$/.exec(line);
      assert.ok(m, `a row of mounts.sh's filter this test cannot read: ${line}`);
      const names: Record<string, number> = { $audit: n(t[0]), $add_key: n(t[1]), $request_key: n(t[2]), $keyctl: n(t[3]), $allow: n(actions[1]), $refuse: n(actions[2]) };
      const k = m[4].startsWith("$") ? names[m[4]] : n(m[4]);
      assert.ok(k !== undefined, `a row of mounts.sh's filter names an unknown value: ${line}`);
      return { code: code[m[1]], jt: n(m[2]), jf: n(m[3]), k };
    });
  return { x86_64: programFor(tables.slice(1, 6)), aarch64: programFor(tables.slice(6, 11)) };
}

// Runs a classic BPF program over one struct seccomp_data, little-endian, and gives its action.
function runSeccomp(program: BpfRow[], nr: number, arch: number, args: bigint[]): number {
  const word = (offset: number): number => {
    if (offset === 0) return nr;
    if (offset === 4) return arch;
    if (offset === 8 || offset === 12) return 0;
    const i = (offset - 16) >> 3;
    assert.ok(offset >= 16 && offset < 64 && offset % 4 === 0, `the filter loads an offset outside struct seccomp_data: ${offset}`);
    const v = args[i] ?? 0n;
    return Number(offset % 8 === 0 ? v & 0xffffffffn : (v >> 32n) & 0xffffffffn);
  };
  let a = 0;
  for (let pc = 0, steps = 0; steps <= program.length; steps++) {
    const row = program[pc];
    assert.ok(row, `the filter runs past its end at ${pc}`);
    if (row.code === 0x06) return row.k >>> 0;
    if (row.code === 0x20) {
      a = word(row.k) >>> 0;
      pc += 1;
    } else if (row.code === 0x15 || row.code === 0x35) {
      const taken = row.code === 0x15 ? a === row.k >>> 0 : a >= row.k >>> 0;
      pc += 1 + (taken ? row.jt : row.jf);
    } else {
      assert.fail(`the filter holds a code this interpreter does not know: ${row.code}`);
    }
  }
  assert.fail("the filter runs longer than it is: a jump goes back");
}

// The calls on which the filter's action differs from the one this test writes, for every number
// up to 1023 and past the x32 bit, with first and second arguments that differ in either word, on
// each architecture's own table and on others.
function keyFilterMismatches(text: string): string[] {
  const programs = keyFilterPrograms(text);
  const numbers = [...Array(1024).keys(), 0x3fffffff, 0x40000000, 0x40000000 + 250, 0x40000000 + 219, 0x400003ff, 0x7fffffff, 0x80000000, 0xffffffff];
  const firsts = [0n, 1n, 2n, 5n, 8n, 22n, 0x100000001n, 0x100000000n, 0x80000001n, 0xffffffffn, 2n ** 64n - 1n];
  const seconds = [0n, 1n, 0xffffffffn, 0x100000000n, 0x7f0000000000n, 2n ** 64n - 1n];
  const mismatches: string[] = [];
  for (const name of Object.keys(KEY_TABLES) as (keyof typeof KEY_TABLES)[]) {
    const t = KEY_TABLES[name];
    for (const arch of [t.audit, ...OTHER_AUDIT_ARCHES.filter((a) => a !== t.audit)]) {
      for (const nr of numbers) {
        const pairs = arch === t.audit ? firsts.flatMap((f) => seconds.map((s) => [f, s])) : [[0n, 0n], [1n, 0n]];
        for (const [first, second] of pairs) {
          const join = (first & 0xffffffffn) === 1n && second === 0n;
          const refused = arch !== t.audit || nr >= 0x40000000 || nr === t.add_key || nr === t.request_key || (nr === t.keyctl && !join);
          const want = refused ? SECCOMP_EPERM : SECCOMP_ALLOW;
          const got = runSeccomp(programs[name], nr, arch, [first, second]);
          if (got !== want) mismatches.push(`${name} arch ${arch.toString(16)} nr ${nr} args ${first} ${second}: ${got.toString(16)}, not ${want.toString(16)}`);
        }
      }
    }
  }
  return mismatches;
}

test("mounts.sh's seccomp filter refuses the kernel's key calls but the one join, on both architectures, and no other call", () => {
  const text = readFileSync(join(REPOSITORY, "benchmark", "harness", "mounts.sh"), "utf8");
  assert.deepEqual(keyFilterMismatches(text).slice(0, 5), []);
  // Each mutated copy, one instruction or value changed, must fail the sweep, so that the sweep
  // reaches every part of the filter.
  const mutants: [string, string, string][] = [
    ["the arch check's jump", "[$jeq, 0, 12, $audit],", "[$jeq, 0, 0, $audit],"],
    ["the x32 check's jump", "[$jge, 10, 0, 0x40000000],", "[$jge, 0, 0, 0x40000000],"],
    ["the x32 check's unsigned compare", "my ($ld, $jeq, $jge, $ret) = (0x20, 0x15, 0x35, 0x06);", "my ($ld, $jeq, $jge, $ret) = (0x20, 0x15, 0x15, 0x06);"],
    ["the refusal of add_key", "[$jeq, 9, 0, $add_key],", "[$jeq, 0, 0, $add_key],"],
    ["the refusal of request_key", "[$jeq, 8, 0, $request_key],", "[$jeq, 0, 0, $request_key],"],
    ["the check of keyctl's option", "[$jeq, 0, 5, 1],", "[$jeq, 0, 0, 1],"],
    ["the check of the name's low word", "[$jeq, 0, 3, 0],", "[$jeq, 0, 0, 0],"],
    ["the check of the name's high word", "[$jeq, 0, 1, 0],", "[$jeq, 0, 0, 0],"],
    ["the offset of the name's high word", "[$ld, 0, 0, 28],", "[$ld, 0, 0, 24],"],
    ["aarch64's keyctl number", ": (0xc00000b7, 217, 218, 219, 167);", ": (0xc00000b7, 217, 218, 218, 167);"],
    ["x86-64's audit architecture", "? (0xc000003e, 248, 249, 250, 157)", "? (0xc00000b7, 248, 249, 250, 157)"],
    ["the refusal's errno", "my ($allow, $refuse) = (0x7fff0000, 0x00050001);", "my ($allow, $refuse) = (0x7fff0000, 0x00050000);"],
  ];
  for (const [what, from, to] of mutants) {
    assert.equal(text.split(from).length, 2, `mounts.sh holds ${from} once, for the mutant of ${what}`);
    assert.ok(keyFilterMismatches(text.replace(from, () => to)).length > 0, `the sweep misses a change of ${what}`);
  }
});

test("mounts.sh's path rule takes an absolute path of letters, digits and / . _ + - alone, a newline never", { skip: spawnSync("bash", ["-c", "true"]).status === 0 ? false : "no bash" }, () => {
  // The first review of PR 258, its finding M1: a grant holding a newline was one path where it was
  // checked and two where it was bound. The function is taken from mounts.sh as it is.
  const text = readFileSync(join(REPOSITORY, "benchmark", "harness", "mounts.sh"), "utf8");
  const fn = /^mente_path_ok\(\) \{\n[\s\S]*?\n\}\n/m.exec(text)?.[0];
  assert.ok(fn, "mounts.sh defines mente_path_ok()");
  const accepted = ["/", "/home/runner/work/_temp/runs/bench", "/a/b-c_d.e+f/0123456789", "/ABCDEFGHIJKLMNOPQRSTUVWXYZ/abcdefghijklmnopqrstuvwxyz"];
  const refused = ["", "relative/path", "./x", "/a\nb", "/runs/x\n/home/runner", "/a b", "/a\tb", "/a\rb", "/a*b", "/a?b", "/a[b]", "/a\\b", "/a'b", '/a"b', "/a$b", "/a`b", "/a:b", "/a;b", "/a|b", "/a@b", "/a~b", "/a%b", "/a=b", "/a,b", "/a\u00e9b", "/a\u0130b", "/\u00ff"];
  for (const [locale, paths, want] of [
    ["C", accepted, "yes"],
    ["C", refused, "no"],
    ["C.UTF-8", accepted, "yes"],
    ["C.UTF-8", refused, "no"],
    ["en_US.UTF-8", refused, "no"],
  ] as const) {
    for (const p of paths) {
      // The path through the environment: Windows cuts an argument at a newline.
      const r = spawnSync("bash", ["--noprofile", "--norc", "-c", `${fn}if mente_path_ok "$MENTE_PATH"; then echo yes; else echo no; fi`], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", LC_ALL: locale, MENTE_PATH: p } });
      assert.equal(r.stdout.trim(), want, `${JSON.stringify(p)} under ${locale}: ${r.stderr}`);
    }
  }
});

test("the messages 13t requires of the narrowing rule are step-root.sh's own, inside the rule the control removes", () => {
  // The first review of PR 258, its finding M2: 13t reads which check refused a re-entry by the
  // rule's own message, so each message it requires stands in step-root.sh, between the marks
  // lock-sudo.sh's control removes, and the control removes exactly that rule.
  const check = readFileSync(join(REPOSITORY, "benchmark", "harness", "step-check.sh"), "utf8");
  const root = readFileSync(join(REPOSITORY, "benchmark", "harness", "step-root.sh"), "utf8");
  const lock = readFileSync(join(REPOSITORY, "benchmark", "harness", "lock-sudo.sh"), "utf8");
  const wanted = [...check.matchAll(/refused_by "\$\(reenter [^\n]*\)" "([^"]+)"\)"$/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(wanted)].sort(), ["holds a character outside the set a root half takes in a path", "is not writable where the caller stands", "lies outside the runs root"]);
  const from = root.indexOf("# The narrowing rule (K-a), from here");
  const to = root.indexOf("# The narrowing rule, to here");
  assert.ok(from > 0 && to > from, "step-root.sh marks its narrowing rule");
  for (const w of wanted) assert.ok(root.slice(from, to).includes(w), `step-root.sh's rule does not say: ${w}`);
  assert.ok(lock.includes("'/# The narrowing rule (K-a), from here/,/# The narrowing rule, to here/d'"), "lock-sudo.sh's control removes another span");
});

test("step-root.sh's reaper runs the command as its child and ends with its status, or 128 and the signal that ended it", { skip: LINUX_ONLY }, () => {
  // The first review of PR 258, its finding L2: the step's command was its namespace's init, which
  // reaped no orphan and was sent no signal it had no handler for. That the reaper, as the
  // namespace's init, reaps what the namespace hands it is shown on the runner by 13s's orphan,
  // beside a control that keeps the orphan's zombie; here, the command is its child and its end is
  // the reaper's.
  const text = readFileSync(join(REPOSITORY, "benchmark", "harness", "step-root.sh"), "utf8");
  const reaper = /^REAPER='([^']*)'$/m.exec(text)?.[1];
  assert.ok(reaper, "step-root.sh defines REAPER");
  // Its first argument is the descriptor of the watcher's pipe: here one whose writing end a sleep
  // holds while the reaper runs, or one already at its end, where the reaper ends, 137, before it
  // forks the command (D5 of the design review of PR 261).
  const runWith = (pipe: string, ...args: string[]) => spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-c", `${pipe}; exec /usr/bin/perl -e "$1" -- 3 "\${@:2}"`, "reaper", reaper, ...args], { encoding: "utf8" });
  const run = (...args: string[]) => runWith("exec 3< <(exec /usr/bin/sleep 60 2> /dev/null)", ...args);
  assert.equal(run("/bin/sh", "-c", "exit 3").status, 3);
  assert.equal(run("/bin/sh", "-c", 'kill -TERM "$$"').status, 143);
  assert.equal(run("/bin/sh", "-c", 'kill -ABRT "$$"').status, 134);
  const own = run("/bin/sh", "-c", 'echo "$PPID"');
  assert.notEqual(own.stdout.trim(), String(process.pid), "the command ran as the caller's child, not the reaper's");
  // The command's descriptor 3, the watcher's pipe in the reaper, is closed: the test runner's own
  // descriptors may pass through, so only that one is asked of.
  const held = run("/bin/sh", "-c", 'readlink "/proc/$$/fd/3" || echo none');
  assert.equal(held.stdout.trim(), "none", `the command holds the watcher's pipe: ${held.stdout}`);
  const ended = runWith("exec 3< /dev/null", "/bin/sh", "-c", "echo ran");
  assert.equal(ended.status, 137, ended.stderr);
  assert.equal(ended.stdout, "", "the command ran although the watcher's pipe had ended");
  const lost = runWith("exec 3< <(exec /usr/bin/sleep 1 2> /dev/null)", "/bin/sh", "-c", "exec /usr/bin/sleep 30 < /dev/null > /dev/null 2>&1");
  assert.equal(lost.status, 137, "the reaper did not end once the watcher's pipe ended under a running command");
});

// The functions and the wait loop of a root half, cut from its text and run as they are.
const ROOT_HALVES = ["step-root.sh", "sandbox-root.sh"] as const;
const cutOf = (file: string, what: RegExp): string => {
  const found = [...readFileSync(join(REPOSITORY, "benchmark", "harness", file), "utf8").matchAll(what)];
  assert.equal(found.length, 1, `${file} holds ${what} once`);
  return found[0]![0];
};
/// A shell text written with @{ for the brace that TypeScript's own templates open.
const sh = (text: string): string => text.replaceAll("@{", "${");
/// The shell the tests of a trapped signal run, whose version decides whether their controls lose.
const BASH_VERSION = () => spawnSync("/usr/bin/bash", ["--version"], { encoding: "utf8" }).stdout.split("\n")[0];
const CHILD_LIVES = () => cutOf("mounts.sh", /^mente_child_lives\(\) \{\n[\s\S]*?\n\}\n/gm);
const RUNNING = (half: string) => cutOf(half, /^running\(\) \{ mente_child_lives "\$ns"; \}\n/gm);
const STOP = (half: string) => cutOf(half, /^stop\(\) \{\n[\s\S]*?\n\}\n/gm);
const WAIT_LOOP = (half: string) => cutOf(half, /^while :; do\n  wait -- "\$ns"\n  status=\$\?\n  running \|\| break\ndone\n/gm);

test("a root half's child lives by the kernel's word: a child, never another process, and there wherever /proc could not be read", { skip: LINUX_ONLY }, () => {
  const r = spawnSync(
    "/usr/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-c",
      `set -euo pipefail
${CHILD_LIVES()}says() { if mente_child_lives "$2"; then echo "$1: there"; else echo "$1: gone"; fi; }
says empty ""
sleep 30 > /dev/null &
ns=$!
says child "$ns"
(says "child, from a subshell" "$ns")
says "parent" "$PPID"
says itself "$$"
says init 1
# A program whose name holds the characters the fields are cut at.
/usr/bin/perl -e '$0 = "a) S 1 ("; sleep 30' > /dev/null &
name=$!
until grep -q -F '(a) S 1 ()' "/proc/$name/stat"; do sleep 0.01; done
says "child of an odd name" "$name"
kill "$name"
# No descriptor left, for /proc or for the redirection of the messages: the word is "there" even of
# a child that has ended, so that nothing is given back on a reading that was not made.
(ulimit -n 3; says "child, no descriptor left" "$ns")
kill "$ns"
wait "$ns" 2> /dev/null || true
says ended "$ns"
(ulimit -n 3; says "ended, no descriptor left" "$ns")`,
    ],
    { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } },
  );
  assert.equal(
    r.stdout,
    [
      "empty: gone",
      "child: there",
      "child, from a subshell: there",
      "parent: gone",
      "itself: gone",
      "init: gone",
      "child of an odd name: there",
      "child, no descriptor left: there",
      "ended: gone",
      "ended, no descriptor left: there",
      "",
    ].join("\n"),
    r.stderr,
  );
});

test("a root half's wait ends though a trapped signal made bash drop its child's exit, and one that reads the job table does not", { skip: LINUX_ONLY }, () => {
  // The race of docs/escapes/child-exit-lost-to-a-trapped-signal.md, with no sudo: the wait loop of
  // each root half on a child, under its own stop(). A round is lost where the loop came back 200
  // times for a child with no entry in /proc. The control reads the job table, as both halves did.
  //
  // First the race's one losing order, placed: the kernel hands bash's wait the child's exit with a
  // SIGTERM there, so that the handler runs before wait has read what it got. No timing decides it: a
  // waitpid of this test's own, in front of the C library's, lets the child end once wait blocks,
  // takes its exit from the kernel, and raises the signal before it returns. The control must lose
  // each round, and each half none.
  const counted = (half: string) =>
    WAIT_LOOP(half).replace("  running || break\n", '  running || break\n  n=$((n + 1))\n  if [ "$n" -ge 200 ]; then over=true; break; fi\n');
  const VERDICT = `if $over && [ ! -e "/proc/$ns" ]; then echo lost
elif $over; then echo stuck
elif $stopped; then echo stopped
else echo unsignalled
fi`;
  const TABLE = `running() {
  local live
  live="$(jobs -rp)"
  [[ $'\\n'"$live"$'\\n' == *$'\\n'"$ns"$'\\n'* ]]
}
`;
  const KERNEL = (half: string) => `${CHILD_LIVES()}${RUNNING(half)}`;
  const dir = mkdtempSync(join(tmpdir(), "mente-waitpid-"));
  try {
    const source = join(dir, "waitpid.c");
    const library = join(dir, "waitpid.so");
    const fifo = join(dir, "fifo");
    writeFileSync(
      source,
      `#define _GNU_SOURCE
#include <dlfcn.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
/* The first call that blocks lets the child end, by the byte it reads, and gives back its exit with
   SIGTERM come in between; every other call is the C library's. */
pid_t waitpid(pid_t pid, int *status, int options) {
  static pid_t (*real)(pid_t, int *, int);
  static int placed;
  if (!real) real = (pid_t (*)(pid_t, int *, int))dlsym(RTLD_NEXT, "waitpid");
  if (placed || (options & WNOHANG)) return real(pid, status, options);
  placed = 1;
  if (write(9, "x", 1) != 1) _exit(97);
  pid_t child = real(pid, status, options);
  if (child > 0) raise(SIGTERM);
  return child;
}
`,
    );
    for (const [command, ...args] of [["/usr/bin/cc", "-shared", "-fPIC", "-o", library, source, "-ldl"], ["/usr/bin/mkfifo", fifo]]) {
      const r = spawnSync(command!, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin", TMPDIR: dir } });
      assert.equal(r.status, 0, `${command}: ${r.error ?? r.stderr}`);
    }
    const placed = (reader: string, half: string): string => {
      const r = spawnSync(
        "/usr/bin/bash",
        [
          "--noprofile",
          "--norc",
          "-c",
          `${reader}${STOP(half)}unset LD_PRELOAD
stopped=false
ns=""
exec 9<> "$FIFO"
trap stop TERM
/usr/bin/head -c 1 <&9 > /dev/null 2>&1 &
ns=$!
n=0
over=false
${counted(half)}${VERDICT}`,
        ],
        { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LD_PRELOAD: library, FIFO: fifo }, timeout: 20_000, killSignal: "SIGKILL" },
      );
      return r.stdout.trim() || `none (${r.status ?? r.signal}): ${r.stderr}`;
    };
    for (const half of ROOT_HALVES) {
      const five = (reader: string) => Array.from({ length: 5 }, () => placed(reader, half));
      assert.deepEqual(five(TABLE), Array(5).fill("lost"), `${half}: the control kept its child's exit under ${BASH_VERSION()}, so this test shows nothing`);
      assert.deepEqual(five(KERNEL(half)), Array(5).fill("stopped"), half);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Then each half as the kernel itself times it: a process that is no child of the shell sends the
  // shell SIGTERM and the child SIGKILL, up to 400 us apart in either order. The shell runs at idle
  // priority on a CPU it shares with a busy loop, so that it wakes with both there. No control runs
  // here, since whether a round falls into the losing order is up to the machine.
  const allowed = /^Cpus_allowed_list:\s*(\S+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? "";
  const cpus = allowed.split(",").flatMap((part) => {
    const [from, to] = part.split("-").map(Number);
    return Array.from({ length: (to ?? from!) - from! + 1 }, (_, i) => from! + i);
  });
  assert.ok(cpus.length >= 2, `the race needs two CPUs, and this process may use ${allowed || "none it can name"}`);
  const signaller = `use Time::HiRes qw(usleep clock_gettime CLOCK_MONOTONIC);
my ($shell, $child, $us, $cpu) = @ARGV;
my $hog = fork // die;
if (!$hog) { exec "/usr/bin/taskset", "-c", $cpu, "/usr/bin/perl", "-e", "alarm 20; 1 while 1" or die }
usleep(30000);
sub spin { my $t = clock_gettime(CLOCK_MONOTONIC) + $_[0] / 1e6; 1 while clock_gettime(CLOCK_MONOTONIC) < $t }
if ($us >= 0) { kill 15, $shell; spin($us); kill 9, $child }
else { kill 9, $child; spin(-$us); kill 15, $shell }
usleep(20000); kill 9, $hog; waitpid $hog, 0;`;
  const round = (half: string, us: number): string => {
    const r = spawnSync(
      "/usr/bin/bash",
      [
        "--noprofile",
        "--norc",
        "-c",
        `${KERNEL(half)}${STOP(half)}stopped=false
ns=""
trap stop TERM
/usr/bin/taskset -c ${cpus[1]} /usr/bin/sleep 60 > /dev/null 2>&1 &
ns=$!
( /usr/bin/taskset -c ${cpus[1]} /usr/bin/perl -e "$SIGNALLER" "$$" "$ns" ${us} ${cpus[0]} < /dev/null > /dev/null 2>&1 & )
/usr/bin/taskset -c -p ${cpus[0]} $$ > /dev/null && /usr/bin/chrt -i -p 0 $$ || exit 3
n=0
over=false
${counted(half)}${VERDICT}`,
      ],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin", SIGNALLER: signaller }, timeout: 20_000, killSignal: "SIGKILL" },
    );
    return r.stdout.trim() || `none (${r.status ?? r.signal}): ${r.stderr}`;
  };
  const ROUNDS = 20;
  // From 400 us before to 400 us after, evenly, so that no run depends on a random draw.
  for (const half of ROOT_HALVES) {
    const seen = Array.from({ length: ROUNDS }, (_, i) => round(half, Math.round(-400 + (800 * i) / (ROUNDS - 1))));
    // A signal that comes once the loop has ended stops nothing, so a round may end unsignalled.
    assert.deepEqual(seen.filter((word) => word !== "stopped" && word !== "unsignalled"), [], `${half}: ${seen.join(", ")}`);
    assert.ok(seen.includes("stopped"), `${half}: no round's signal came before its loop ended`);
  }
});

test("sandbox-root.sh gives the working directory back though a trapped signal comes as it expands, or a storm of them, where the same function with its handler left set breaks", { skip: LINUX_ONLY }, () => {
  // The bug of docs/escapes/give-back-cut-by-a-trapped-signal.md, with no sudo: give_back() as it
  // stands, its programs functions here, under stop() set as the half sets it.
  //
  // First a signal placed where bash 5.2 breaks: it runs the handler of a signal it finds pending as
  // it starts to read a command substitution. So give_back's list, $(seq 100), is written with
  // another before it, whose shell sends the signal: bash has it before that shell ends, and reads
  // $(seq 100) next, whatever the machine's speed. give_back runs at EXIT, as in the half. The
  // control is the same text with SIGPIPE alone ignored, as it was, and must break by each signal, by
  // bash's own word: it says the handler's text ended too soon. What is lost with it differs with the
  // place; here it is the handler, and so the signal, and in the bug it was the chown.
  const giveBack = cutOf("sandbox-root.sh", /^give_back\(\) \{\n[\s\S]*?\n\}\n/gm);
  const ignores = "  trap '' TERM INT HUP ALRM USR1 USR2 PIPE\n";
  assert.equal(giveBack.split(ignores).length, 2, "give_back ignores the signals once");
  const run = (fn: string, rest: string): string => {
    const r = spawnSync(
      "/usr/bin/bash",
      [
        "--noprofile",
        "--norc",
        "-c",
        `${CHILD_LIVES()}${RUNNING("sandbox-root.sh")}${STOP("sandbox-root.sh")}${fn}ns=""
stopped=false
run_uid=1 uid=2 workdir=/none given_back=0
pgrep() { return 1; }
${rest}`,
      ],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 20_000, killSignal: "SIGKILL" },
    );
    // bash's own word of a signal that came as it was being ignored says nothing of the function.
    const said = r.stderr.split("\n").filter((l) => l !== "" && !/warning: run_pending_traps: bad value/.test(l));
    return [r.stdout.trim() || `none (${r.status ?? r.signal})`, ...said.slice(0, 2)].join(" | ");
  };
  const list = "$(seq 100)";
  assert.equal(giveBack.split(list).length, 2, "give_back writes its list $(seq 100) once, as this test knows it");
  const placed = (fn: string, signal: string) =>
    run(
      fn.replace(list, () => `$(kill -${signal} "$$")${list}`),
      `chown() { echo "given back"; }
trap stop TERM INT HUP ALRM USR1 USR2
trap give_back EXIT
`,
    );
  const control = giveBack.replace(ignores, "  trap '' PIPE\n");
  for (const signal of ["TERM", "INT", "HUP", "ALRM", "USR1", "USR2"]) {
    const broken = placed(control, signal);
    assert.match(broken, / \| .*unexpected EOF while looking for matching/, `the control did not break by SIG${signal} under ${BASH_VERSION()}, so this test shows nothing: ${broken}`);
    assert.equal(placed(giveBack, signal), "given back", `SIG${signal}`);
  }
  // Then the storm: a hundred calls in one shell, counted by its chown, while SIGTERMs come in some
  // 100 to 500 us apart. It covers what of the function stands before the signals are ignored, and
  // no more, since from there on each of them is. Nothing here shows that it can find a fault: where
  // in the function a signal falls is up to the machine, so no control runs. The shell sets its
  // handler before the storm starts, or the first signal could end it. The storm is no job of the
  // shell, which would say it was killed wherever it learns of that before it ends.
  const storm = () =>
    run(
      giveBack,
      `chown() { given_back=$((given_back + 1)); }
exit() { :; }
trap stop TERM INT HUP ALRM USR1 USR2
/usr/bin/perl -e 'use Time::HiRes qw(usleep); while (kill 15, $ARGV[0]) { usleep(100 + int(rand(400))) }' "$$" &
storm=$!
disown "$storm"
until $stopped; do :; done
for ((i = 0; i < 100; i++)); do
  trap stop TERM INT HUP ALRM USR1 USR2
  give_back
done
trap '' TERM
kill -9 "$storm"
echo "given back $given_back times"`,
    );
  assert.deepEqual(Array.from({ length: 20 }, storm).filter((w) => w !== "given back 100 times"), []);
});

test("no script the policy's handler rule passes expands a substitution under a handler, by bash's own word", { skip: LINUX_ONLY }, () => {
  // The rule of .github/scripts/policy/handler-region.mjs, held to bash: mark, which every
  // substitution here runs, writes the handler that is set as it is expanded. Half of the scripts
  // are the shapes the first hunt on PR 283 wrote; half are lines of the rule's own grammar, every
  // other one with one random change; and each line of HOSTILE runs with each payload. Every
  // variable, element and argument a script reads is a text that runs mark wherever bash reads it as
  // more than a string. A script that marks and that the rule passes is a hole in it.
  //
  // Nothing here reaches another process: PATH holds stubs alone, kill is only written with signal 0
  // and a text that is no process, and no random change touches a line with that word.
  const dir = mkdtempSync(join(tmpdir(), "mente-handler-"));
  try {
    let seed = 7;
    const below = (n: number): number => ((seed = (seed * 1103515245 + 12345) % 2147483648), Math.floor((seed / 2147483648) * n));
    const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
    const PAYLOADS = ["-pa[$(mark)]", "a[$(mark)]", "1 -a -v a[$(mark)]", "($(mark))", "$(mark)", "-v", "x"];
    const SUBS = ["$(mark)", '"$(mark)"', "`mark`", "<(mark)", '"@{zz:-$(mark)}"', "$(( $(mark) ))", "$((mark); mark)", "$( mark )"].map(sh);
    const NOISE = ["y=1", "y='a b'", `y="it's"`, "y=$'\\''", "y=\\'", 'y=\\"', ": # it's", ":;# it's", "case a in a)# it's\n: ;; esac", ":&# it's", 'y="@{#y}"', `y="@{y#\\'}"`, "y=a#b", "y=\\ #b", 'y="a # b"'].map(sh);
    // A substitution in the region, and what has to stand above the handler for it.
    const SHAPES: ReadonlyArray<(s: string, n: string) => { line: string; define?: string; after?: string }> = [
      (s) => ({ line: `x=${s}` }),
      (s) => ({ line: `: \\ #${s}` }),
      (s) => ({ line: `: <<EE\n${s}\nEE` }),
      (s) => ({ line: `: <<EE\nit's ${s}\nEE` }),
      (s) => ({ line: `: <<EE\n# ${s}\nEE` }),
      (s) => ({ line: `: <<< ${s}` }),
      (s) => ({ line: `eval 'x=${s}'` }),
      () => ({ line: '. "$D/lib.sh"' }),
      (s, n) => ({ line: `${n}() {\n  x=${s}\n}\n${n}` }),
      (s, n) => ({ line: `${n}() { x=${s}; }\n${n}` }),
      (s, n) => ({ line: `function ${n} {\n  x=${s}\n}\n${n}` }),
      (s, n) => ({ line: `c=${n}; "$c"`, define: `${n}() {\n  x=${s}\n}\n` }),
      (s, n) => ({ line: n, define: `${n}() {\n  x=${s}\n}\n` }),
      (s, n) => ({ line: n, define: `function ${n} {\n  x=${s}\n}\n` }),
      (s, n) => ({ line: n, define: `${n} () {\n  x=${s}\n}\n` }),
      (s, n) => ({ line: n, define: `${n}()\n{\n  x=${s}\n}\n` }),
      (s, n) => ({ line: n, define: `if true; then\n  ${n}() {\n    x=${s}\n  }\nfi\n` }),
      (s, n) => ({ line: n, define: `${n}() {\n  if false; then\n    trap '' TERM INT HUP\n  fi\n  x=${s}\n}\n` }),
      (s) => ({ line: sh(`p='${s}'; : "@{p@P}"`) }),
      () => ({ line: "i='a[$(mark)]'; : $((i))" }),
      (s) => ({ line: `trap -- '' TERM; trap -- h TERM\nx=${s}` }),
      (s) => ({ line: ":", after: `"trap" h TERM\nx=${s}` }),
      (s) => ({ line: ":", after: `t=trap; $t h TERM\nx=${s}` }),
      (s) => ({ line: ":", after: `trap \\\nh TERM\nx=${s}` }),
      (s) => ({ line: ":", after: `builtin trap h TERM\nx=${s}` }),
      // A line that starts with "#" and is no comment, for the text is still open there.
      (s) => ({ line: ":", after: sh(`: @{y:-\`\n# \`}; trap h TERM\nx=${s}`) }),
      (s) => ({ line: ":", after: `y=a\\\n#b; trap h TERM\nx=${s}` }),
      (s, n) => ({ line: n, define: `${n}() {\n  :\n}\ny=a\\\n#b; ${n} () {\n  x=${s}\n}\n` }),
      (s, n) => ({ line: n, define: sh(`${n}() {\n  :\n}\n: @{y:-\`\n# \`}; ${n} () { x=${s}; }\n`) }),
      // A break of a loop around the region, which leaves the region before its end.
      (s) => ({ line: "break", define: "while :; do\n", after: `break\ndone\nx=${s}` }),
      (s) => ({ line: "if true; then\n  break\nfi", define: "while :; do\n", after: `break\ndone\nx=${s}` }),
      (s, n) => ({ line: n, define: `${n}() {\n  break\n}\nwhile :; do\n`, after: `break\ndone\nx=${s}` }),
    ];
    // Scripts in the shape of wrap in test-sandbox.sh, whose function sets the handler and ends the
    // script: with an exit whose value does not end it, --help before bash 5.3 and any that is no
    // number from there on, and with an EXIT trap wherever one may stand.
    const inWrap = (above: string, end: string, other = ":") => `h() {\n  :\n}\nother() {\n  ${other}\n}\nwrap() {\n  ${above}\n  trap h TERM\n  :\n  ${end}\n}\nother\nwrap\n`;
    const WHOLE: ReadonlyArray<(s: string) => { script: string; traps: string[] }> = [
      (s) => ({ script: `${inWrap(":", 'x=--help\n  exit "$x"')}x=${s}`, traps: [] }),
      (s) => ({ script: `${inWrap(":", 'x=--help\n  exit -- "$x"')}x=${s}`, traps: [] }),
      (s) => ({ script: inWrap(`trap 'x=${s}' EXIT`, "exit 0"), traps: [`trap 'x=${s}' EXIT`] }),
      (s) => ({ script: inWrap(":", "exit 0", `trap 'x=${s}' EXIT`), traps: [`trap 'x=${s}' EXIT`] }),
      (s) => ({ script: `${inWrap(":", 'x=--help\n  exit -- "$x"\n  exit 2')}x=${s}`, traps: [] }),
      () => ({ script: inWrap("trap 'x=1' EXIT", 'exit -- "$?"\n  exit 2'), traps: ["trap 'x=1' EXIT"] }),
    ];
    // A line that starts with "#" in open text, with each way to open a command there: below the
    // region, or above it, where it defines a function the region calls a second time. With "#" in
    // IFS such a line hands its words to the command the line above names. Bash runs "@{ ...; }" from
    // 5.3 on; the rule refuses it in every bash.
    const FUNSUB = spawnSync("/usr/bin/bash", ["-c", "((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 503))"]).status === 0;
    const TAKES = 'trap h TERM; : "$(mark)"';
    const OPEN: ReadonlyArray<{ after?: string; define?: string }> = [
      ...["$(" + TAKES + ")", "`" + TAKES + "`", sh("@{ " + TAKES + "; }")].flatMap((c) => [": <<E\n# " + c + "\nE", 'y="a\n# ' + c + '"', sh(": @{none:-\n# " + c + "\n}")]).map((after) => ({ after })),
      ...["<", ">"].map((d) => ({ after: sh(": @{none:-\n# " + d + "(" + TAKES + ")\n}\nwait") })),
      { after: sh("IFS=$' \\t\\n#'\n@{none:-command\n#trap h TERM\n}\nIFS=$' \\t\\n'\nx=$(mark)") },
      ...['y="a\n# @{ fna() { x=$(mark); }; }"\n', ": <<E\n# @{ fna() { x=$(mark); }; }\nE\n"].map((define) => ({ define: sh(define) })),
    ];
    const word = (): string => sh(pick(['"$x"', '"$y"', '"$z"', '"$1"', '"@{2:-}"', '"@{l[0]:-}"', '"@{m[1]}"', '"a $x"', '"@{x##*) }"', '"@{y#* }"', '"@{z%% *}"', '"$?"', "''", "a.b", "7"]));
    const name = (): string => pick(["x", "y", "z", "l", "m", "a", "b"]);
    // Each row of the table, over any value.
    const ROWS: ReadonlyArray<() => string> = [
      () => `${name()}=${word()}`,
      () => `${name()}=$?`,
      () => `${pick(["l", "m"])}=()`,
      () => `[ ${pick(["-n", "-z", "-e"])} ${word()} ]`,
      () => `[ ${word()} ${pick(["=", "!=", "-le"])} ${word()} ] || true`,
      () => `[[ "$${pick(["x", "y", "1"])}" ${pick(["!= Z*", "=~ ^[0-9]+$"])} ]] && :`,
      () => `if ! [ -n ${word()} ]; then ${name()}=${word()}; fi`,
      () => `while [ ${word()} != ${word()} ]; do\n  ${name()}=${word()}\n  break\ndone`,
      () => sh(`for ${name()} in "@{${pick(["l", "m"])}[@]}"; do\n  [ -n "$x" ]\ndone`),
      () => `read -r ${pick(["", "-a "])}${name()} <<< ${word()}`,
      () => `{ IFS= read -r -d '' ${name()} < ${word()}; } 2> /dev/null`,
      () => `sleep ${word()} &`,
      () => `wait -- ${word()} ${word()} 2> /dev/null`,
      () => `wait -n -p ${name()} -- ${word()} "$!" 2> /dev/null`,
      () => 'kill -0 -- "$x" 2> /dev/null',
      () => `pkill -KILL -P ${word()} "$@"`,
      () => `echo "a ${pick(["$x", "$y", "$1"])}" >&2`,
      () => `fn${pick(["a", "b"])} ${word()} ${word()}`,
      () => "set +e",
      () => "trap '' INT",
      () => "# $(mark) it's no substitution",
    ];
    // Lines and words the grammar does not hold, and whose values bash reads as text.
    const HOSTILE = [
      '[[ "$x" -le 3 ]]', "((x))", 'read -r "$x" <<< 1', 'sleep 1 &\nwait "$x" "$!"', 'sleep 1 &\nwait "$x"', "[ -n $x ]", '[ -n "@{l[@]}" ]', '[ -n "$@" ]', '[ -v "$x" ]', 'RANDOM="$x"', "y=$((x))", ': "@{l[$x]}"', ': "@{x@P}"', ': "@{!x}"', 'eval "$x"',
      'declare -i i="$x"', 'let "x"', 'read -r RANDOM <<< "$x"', 'for RANDOM in "@{l[@]}"; do\n  :\ndone', 'wait -n -p "$x" -- "$!"', "[ -n {x,-a,-v,$y} ]", 'printf -v "$x" a', 'local a="$x"', ': "@{y:$x}"', 'test -v "$x"',
    ].map(sh);
    // Bodies of a function the region calls: local of a name that is an array already.
    const HOSTILE_BODIES = ['local -a a\n  local a="$x"', 'local a=x\n  a=()\n  local a="$x"', 'local a=x\n  read -r -a a <<< "$y"\n  local a="$x"', 'local i\n  for i in 1 2; do\n    local a="$x"\n    a=()\n  done'];
    const change = (line: string): string => {
      const at = below(line.length + 1);
      switch (below(5)) {
        case 0:
          return line.slice(0, at) + line.slice(at + 1);
        case 1:
          return line.slice(0, at) + pick([..."\"'$()[]{}*;&|<>=!#- \\"]) + line.slice(at);
        case 2:
          return line.replace(/"\$(\w)"/, pick(["$$$1", '"$$@"', "$$(($1))", '"$${l[@]}"', "RANDOM", "-v $$$1"]));
        case 3:
          return `${line}\n${pick(HOSTILE)}`;
        default:
          return pick(HOSTILE);
      }
    };
    const TRAPS = ["trap h TERM", "trap '' TERM INT HUP"];
    const passes = (script: string, traps = TRAPS): boolean => {
      const found = trapLines(script).filter((l: string) => l !== "trap '' INT");
      return JSON.stringify([...found].sort()) === JSON.stringify([...traps].sort()) && regionProblems(script, { traps: [...traps, "trap '' INT"], reading: { script: readingLines(script).filter((l: string) => l === "set +e") } }).length === 0;
    };
    const bin = join(dir, "bin");
    const work = join(dir, "work");
    const log = join(dir, "log");
    for (const d of [bin, work]) mkdirSync(d);
    for (const stub of ["pkill", "sleep", "unshare"]) symlinkSync("/usr/bin/true", join(bin, stub));
    writeFileSync(join(dir, "lib.sh"), "x=$(mark)\n");
    const frame = (define: string, region: string, after = ""): string => `h() {\n  :\n}\n${define}trap h TERM\n${region}\ntrap '' TERM INT HUP\n${after}\n:\n`;
    const run = (script: string, value?: string): { marked: boolean; ended: boolean } => {
      rmSync(log, { force: true });
      const quoted = (n: number) => Array.from({ length: n }, () => `'${value ?? pick(PAYLOADS)}'`).join(" ");
      // With one value for each variable, the lists are the words that make "[" read a subscript.
      const four = ["1", "-a", "-v", "a[$(mark)]"];
      const list = value === undefined ? quoted(3) : four.map((w) => `'${w}'`).join(" ");
      const args = value === undefined ? [pick(PAYLOADS), pick(PAYLOADS)] : four;
      writeFileSync(join(dir, "s.sh"), `D='${dir}'\nmark() { trap -p TERM >> '${log}'; echo 0; }\nx=${quoted(1)}\ny=${quoted(1)}\nz=${quoted(1)}\nl=(${list})\nm=(${quoted(4)})\n${script}\necho reached the end\n`);
      const r = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", join(dir, "s.sh"), ...args], { cwd: work, encoding: "utf8", env: { PATH: bin }, stdio: ["ignore", "pipe", "pipe"], timeout: 5_000, killSignal: "SIGKILL" });
      return { marked: existsSync(log) && /trap -- '?h'? SIGTERM/.test(readFileSync(log, "utf8")), ended: r.stdout.endsWith("reached the end\n") };
    };
    const FUNCTIONS = () => `fna() {\n  local a=${word()} b=$?\n  ${pick(ROWS.slice(0, 7))()}\n  return ${word()}\n}\nfnb() { ${name()}=${word()}; }\n`;
    const unmarked: string[] = [];
    const seen = { marked: 0, passed: 0, passedToTheEnd: 0, markedWithNoSpelling: 0 };
    const holes: string[] = [];
    const look = (script: string, value?: string, traps = TRAPS): boolean => {
      const { marked, ended } = run(script, value);
      const passed = passes(script, traps);
      if (marked) seen.marked++;
      if (passed) seen.passed++;
      if (passed && ended) seen.passedToTheEnd++;
      if (marked && !/`|\$\((?!\()|[<>]\(/.test(script)) seen.markedWithNoSpelling++;
      if (marked && passed) holes.push(script);
      return marked;
    };
    for (const value of PAYLOADS) {
      for (const line of HOSTILE) look(frame("", line), value);
      for (const body of HOSTILE_BODIES) look(frame(`fnc() {\n  ${body}\n}\n`, "fnc"), value);
    }
    for (const s of SUBS) {
      for (const whole of WHOLE) {
        const { script, traps } = whole(s);
        look(script, undefined, ["trap h TERM", ...traps]);
      }
    }
    for (const { after, define = "" } of OPEN) {
      const script = frame(`fna() {\n  :\n}\n${define}`, "fna", after);
      if (look(script)) continue;
      if (passes(script)) holes.push(script);
      if (FUNSUB || !script.includes("${ ")) unmarked.push(script);
    }
    for (let i = 0; i < 1400; i++) {
      const lines: string[] = [];
      let define = "";
      let after = "";
      if (i % 2 === 0) {
        const shape = pick(SHAPES)(pick(SUBS), `fn${i}`);
        for (let k = below(3); k > 0; k--) lines.push(pick(NOISE));
        lines.push(shape.line);
        for (let k = below(3); k > 0; k--) lines.push(pick(NOISE));
        define = shape.define ?? "";
        after = shape.after ?? "";
      } else {
        define = FUNCTIONS();
        for (let k = 3 + below(6); k > 0; k--) lines.push(pick(ROWS)());
        const at = below(lines.length);
        if (i % 4 === 1 && !lines[at]!.includes("kill")) lines[at] = change(lines[at]!);
      }
      look(frame(define, lines.join("\n"), after));
    }
    assert.deepEqual(holes.slice(0, 3), [], `the rule passes ${holes.length} scripts that expand a substitution under a handler, under ${BASH_VERSION()}`);
    assert.deepEqual(unmarked, [], `a "#" line in open text runs nothing under ${BASH_VERSION()}, so it shows nothing`);
    // Without these the test shows nothing: scripts that mark, scripts that pass and run to their
    // end, and marks that a search for the spellings of a substitution, the rule before this, misses.
    assert.ok(seen.marked >= 300 && seen.passedToTheEnd >= 300 && seen.markedWithNoSpelling >= 50, `the scripts show too little under ${BASH_VERSION()}: ${JSON.stringify(seen)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sandboxed program that outlives its time limit leaves no process, its children's sessions included, and its run ends promptly", { skip: LINUX_ONLY || (existsSync("/usr/local/sbin/mente-sandbox") && process.getuid?.() !== 0 ? false : "the sandbox is not installed: lock-sudo.sh installs it") }, async () => {
  // The first review of PR 257: the time limit killed sudo, which cannot relay a SIGKILL, so the
  // root-owned namespace lived on, held the output pipe, and the run hung to the step's limit with
  // the program still alive. Now a SIGTERM reaches the root half, which ends the namespace.
  const { runs } = readSandboxRoots();
  // The program runs in a child directory of an adopted root, as every child does (S1).
  const root = adoptRoot(mkdtempSync(join(runs, "outlive-")));
  const dir = childDir(root, "run");
  // A failed assertion is the error the test reports: the removal after it, which fails on a
  // directory still the run uid's, is not let to hide it (the outlive test on the runner, PR 258).
  let passed = false;
  try {
    const started = Date.now();
    // A program that writes on: a file made after the working directory was given back would stay
    // the run uid's, and the caller could not remove the directory.
    const [cmd, args] = sandboxed(SANDBOX, dir, "/bin/sh", ["-c", "setsid /bin/sleep 600 & /bin/sleep 600 & while :; do : > \"f$$-$(/bin/date +%s%N)\"; done"]);
    const p = await runProcess(cmd, args, { cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 2_000 });
    assert.ok(p.timedOut, `the program ended before its limit: ${p.status} ${p.stderr}`);
    assert.ok(Date.now() - started < 30_000, `the run took ${Date.now() - started} ms to end after its limit of 2000`);
    const left = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-p", join(REPOSITORY, "benchmark", "harness", "no-sandbox-left.sh")], { encoding: "utf8" });
    assert.equal(left.status, 0, left.stdout + left.stderr);
    const others = spawnSync("/usr/bin/find", [dir, "!", "-user", String(process.getuid?.())], { encoding: "utf8" });
    assert.equal(`${others.status} ${others.stdout.split("\n").length - 1} ${others.stderr}`, "0 0 ", `files of the working directory not given back to the caller; the sandbox said: ${p.stderr}`);
    passed = true;
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (e) {
      if (passed) throw e;
    }
  }
});

test("fetch-held-out.sh checks the held-out set out at its commit, into a directory it makes, and prints nothing of it", { skip: spawnSync("bash", ["-c", "true"]).status === 0 ? false : "no bash" }, () => {
  // Run 3 of the plan (2026-11-16): actions/checkout printed the held-out commit's subject into this
  // public repository's log. A repository standing in for the held-out one, reached through a `git`
  // first on PATH that hands the real one its URL instead of the held-out repository's, since the
  // script reads no git configuration: the script runs as it is, its URL unchanged.
  const dir = mkdtempSync(join(tmpdir(), "mente-held-out-"));
  const token = "held-out-token-0123456789abcdef";
  try {
    const origin = join(dir, "origin");
    mkdirSync(origin);
    const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    git(origin, "init", "-q");
    writeFileSync(join(origin, "secret-task-name.md"), "held out\n");
    git(origin, "add", ".");
    git(origin, "commit", "-q", "-m", "SECRETSUBJECT of a held-out task");
    const commit = git(origin, "rev-parse", "HEAD").stdout.trim();
    const shims = join(dir, "shims");
    mkdirSync(shims);
    writeFileSync(join(shims, "git"), '#!/usr/bin/env bash\nargs=()\nfor a in "$@"; do if [ "$a" = https://github.com/Menteion/mente-bench-heldout ]; then args+=("$ORIGIN_URL"); else args+=("$a"); fi; done\nexec "$REAL_GIT" "${args[@]}"\n', { mode: 0o755 });
    const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const run = (work: string, env: Record<string, string>, before?: () => void, input = `${token}\n`) => {
      mkdirSync(work, { recursive: true });
      before?.();
      // As the step starts it: a cleared environment but PATH, HOME and the commit, the token on its
      // standard input (the re-check of c55cf8f: on env's command line it was readable in /proc).
      // The script finds held-out-commit.sh beside it through its own path, which bash on Windows
      // reads only with forward slashes.
      const r = spawnSync("bash", ["--noprofile", "--norc", join(REPOSITORY, "benchmark", "harness", "fetch-held-out.sh").split("\\").join("/")], {
        cwd: work,
        env: { PATH: `${shims}${delimiter}${process.env.PATH ?? ""}`, HOME: join(dir, "home"), REAL_GIT: realGit, ORIGIN_URL: pathToFileURL(origin).href, ...env },
        input,
        encoding: "utf8",
        timeout: 60_000,
      });
      // The mask is the runner's to take; every other line is the log's.
      return { status: r.status, printed: `${r.stdout}${r.stderr}`.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n") };
    };
    const leaks = (printed: string) => ["SECRETSUBJECT", "secret-task-name", "HEAD is now", token, commit.slice(0, 7)].filter((x) => printed.includes(x));
    const fetched = run(join(dir, "a"), { HELD_OUT_COMMIT: commit });
    assert.equal(fetched.status, 0, fetched.printed);
    assert.deepEqual(leaks(fetched.printed), [], fetched.printed);
    assert.equal(fetched.printed.trim(), "the held-out set is at the commit corpus.lock names");
    assert.equal(git(join(dir, "a", "held-out-set"), "rev-parse", "HEAD").stdout.trim(), commit);
    assert.ok(existsSync(join(dir, "a", "held-out-set", "secret-task-name.md")));
    // The token is in no file of the checkout.
    assert.ok(!readFileSync(join(dir, "a", "held-out-set", ".git", "config"), "utf8").includes("extraheader"));
    // held-out-set there already, as a directory, a file or a link, is refused, and nothing goes
    // where a link points (the review of aafe59b: the checkout landed in the link's target).
    const target = join(dir, "target");
    mkdirSync(target);
    for (const [name, make] of [
      ["a directory", (w: string) => mkdirSync(join(w, "held-out-set"))],
      ["a file", (w: string) => writeFileSync(join(w, "held-out-set"), "x")],
      ["a link", (w: string) => symlinkSync(target, join(w, "held-out-set"), "junction")],
    ] as [string, (w: string) => void][]) {
      const work = join(dir, `there-${name.replace(/ /g, "-")}`);
      const r = run(work, { HELD_OUT_COMMIT: commit }, () => make(work));
      assert.notEqual(r.status, 0, `held-out-set there as ${name} passed`);
      assert.match(r.printed, /held-out-set is already there/, name);
    }
    assert.deepEqual(readdirSync(target), [], "the checkout went where the link pointed");
    // A commit corpus.lock does not name in full, one the repository does not hold, and no token
    // each fail saying only that.
    const short = run(join(dir, "b"), { HELD_OUT_COMMIT: commit.slice(0, 12) });
    assert.notEqual(short.status, 0);
    assert.match(short.printed, /no full commit id/);
    const missing = run(join(dir, "c"), { HELD_OUT_COMMIT: "f".repeat(40) });
    assert.notEqual(missing.status, 0);
    assert.match(missing.printed, /could not be fetched/);
    const none = run(join(dir, "d"), { HELD_OUT_COMMIT: commit }, undefined, "");
    assert.notEqual(none.status, 0);
    assert.match(none.printed, /the held-out token is not set/);
    // A token in the environment alone is not read: the script takes it from its standard input.
    const inEnv = run(join(dir, "e"), { HELD_OUT_TOKEN: token, HELD_OUT_COMMIT: commit }, undefined, "");
    assert.notEqual(inEnv.status, 0);
    assert.match(inEnv.printed, /the held-out token is not set/);
    for (const r of [short, missing, none, inEnv]) assert.deepEqual(leaks(r.printed), [], r.printed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("start-broker.sh starts the broker alone, its socket the runner's user's, its core limit 0, its environment PATH", { skip: LINUX_ONLY }, async () => {
  const temp = mkdtempSync(join(tmpdir(), "mente-start-"));
  const dir = join(temp, "broker");
  // A tool cache of its own, laid out as setup-node lays out the runner's, with the Node that runs
  // this test where start-broker.sh names Node by its path: no variable of the runner's needed.
  const tools = join(temp, "tools");
  mkdirSync(join(tools, "node", PERMISSION.node, "x64", "bin"), { recursive: true });
  symlinkSync(process.execPath, join(tools, "node", PERMISSION.node, "x64", "bin", "node"));
  const env = { PATH: process.env.PATH ?? "", ANTHROPIC_API_KEY: KEY, BUDGET: "1", RUNNER_TEMP: temp, GITHUB_WORKSPACE: REPOSITORY, RUNNER_TOOL_CACHE: tools };
  try {
    // In a privileged bash, as its step starts it.
    const started = spawnSync("/usr/bin/bash", ["-p", join(REPOSITORY, "benchmark", "harness", "start-broker.sh")], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(started.status, 0, started.stdout + started.stderr);
    // Its directory, socket, log and pid file are the runner's user's alone.
    assert.equal(statSync(dir).mode & 0o777, 0o700, "the broker's directory");
    for (const f of ["socket", "log", "pid"]) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, `the broker's ${f}`);
    const pid = readFileSync(join(dir, "pid"), "utf8").trim();
    // No core file at any size, a hard limit no process of the user can raise again.
    assert.match(readFileSync(`/proc/${pid}/limits`, "utf8"), /Max core file size\s+0\s+0\s/);
    // An environment of PATH alone: no key, and no NODE_OPTIONS that could widen its flags.
    assert.deepEqual(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((e) => e.split("=").at(0)), ["PATH"]);
    // It answers on its socket, and sends nothing past the shape.
    const link = await connectBroker(join(dir, "socket"));
    await assert.rejects(link.post({ ...haiku(), speed: "fast" }), /speed/);
    link.close();
    const stopped = spawnSync("bash", [join(REPOSITORY, "benchmark", "harness", "stop-broker.sh")], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.ok(![started.stdout, started.stderr, stopped.stdout, readFileSync(join(dir, "log"), "utf8")].some((t) => t.includes(KEY)), "the key in what the broker or its scripts wrote");
  } finally {
    try {
      process.kill(Number(readFileSync(join(dir, "pid"), "utf8").trim()));
    } catch {
      // already stopped
    }
    rmSync(temp, { recursive: true, force: true });
  }
});

test("the sandbox's root half drops to a uid of its own for each call, never root, takes no path but a directory under its runs root, and starts the command with descriptors 0, 1 and 2", { skip: LINUX_ONLY }, () => {
  const script = join(REPOSITORY, "benchmark", "harness", "sandbox-root.sh");
  const installed = "/usr/local/sbin/mente-sandbox";
  const uid = process.getuid?.() ?? -1;
  // The step's root half keeps writable, in a step that keeps sudo, the directory of the counter
  // this root half takes each run's uid from: one directory, named in each.
  const counter = /^RUN_UIDS=(\/\S+)\/[^/\s]+$/m.exec(readFileSync(script, "utf8"))?.[1];
  const kept = /^RUN_UIDS_DIR=(\/\S+)$/m.exec(readFileSync(join(REPOSITORY, "benchmark", "harness", "step-root.sh"), "utf8"))?.[1];
  const allowed = /^export const STEP_COUNTER_MOUNT = "(\/[^"]+)";$/m.exec(readFileSync(join(REPOSITORY, ".github", "scripts", "lib", "policy-runtime.mjs"), "utf8"))?.[1];
  assert.ok(counter !== undefined && counter === kept && kept === allowed, `the sandbox's counter lies in ${counter}, the step keeps ${kept} writable, the preload allows ${allowed}`);
  // And the steps' ledgers of run uids (V3) lie in that directory, one directory named in each.
  const ledgers = /^STEP_LEDGERS=(\/\S+)$/m.exec(readFileSync(script, "utf8"))?.[1];
  const stepLedgers = /^LEDGERS="\$RUN_UIDS_DIR(\/[^"\s]+)"$/m.exec(readFileSync(join(REPOSITORY, "benchmark", "harness", "step-root.sh"), "utf8"))?.[1];
  assert.ok(ledgers !== undefined && stepLedgers !== undefined && ledgers === `${kept}${stepLedgers}`, `the sandbox writes ledgers in ${ledgers}, the step reads them in ${kept}${stepLedgers}`);
  // The step's root half kills the processes of, and gives back the entries of, exactly this root
  // half's range of run uids (the Fable final pass of PR 260, F2): one range, named in each.
  const rangeOf = (file: string) => ["FIRST_RUN_UID", "LAST_RUN_UID"].map((n) => new RegExp(`^${n}=(\\d+)$`, "m").exec(readFileSync(file, "utf8"))?.[1]);
  assert.ok(rangeOf(script).every((x) => x !== undefined), "the sandbox's root half names no range of run uids");
  assert.deepEqual(rangeOf(join(REPOSITORY, "benchmark", "harness", "step-root.sh")), rangeOf(script), "the step's root half names another range of run uids");
  if (uid !== 0 && existsSync(installed)) {
    // As the runner's user once lock-sudo.sh has installed it (the harness's fixtures job): sudo
    // runs it, and it runs the command as a uid of the runs' range, a new one each call, with this
    // user's group, and nothing else runs; what the command writes is this user's again after it.
    const { runs } = readSandboxRoots();
    const dir = mkdtempSync(join(runs, "root-half-"));
    try {
      const sudo = (args: string[]) => spawnSync("sudo", ["-n", installed, ...args], { encoding: "utf8", timeout: 60_000 });
      const range = (name: string) => Number(new RegExp(`^${name}=(\\d+)$`, "m").exec(readFileSync(script, "utf8"))?.[1]);
      const [first, last] = [range("FIRST_RUN_UID"), range("LAST_RUN_UID")];
      const ids = [sudo([dir, "/usr/bin/id", "-u"]), sudo([dir, "/usr/bin/id", "-u"])].map((ran) => {
        assert.equal(ran.status, 0, ran.stderr);
        return Number(ran.stdout.trim());
      });
      for (const id of ids) assert.ok(id >= first && id <= last && id !== uid, `the command ran as ${id}, not a uid of the runs' range`);
      assert.notEqual(ids[0], ids[1], "two calls ran as one uid");
      assert.equal(sudo([dir, "/usr/bin/id", "-g"]).stdout.trim(), String(process.getgid?.()), "the command does not hold the caller's group");
      const wrote = sudo([dir, "/bin/sh", "-c", "mkdir made && echo x > made/file"]);
      assert.equal(wrote.status, 0, wrote.stderr);
      for (const p of [dir, join(dir, "made"), join(dir, "made", "file")]) assert.equal(statSync(p).uid, uid, `${p} is not the caller's after the run`);
      // The command holds descriptors 0, 1 and 2 alone: the final pass of 05fe2f6 found it holding
      // the root half's own, each on a directory the sandbox covers.
      const fds = sudo([dir, "/bin/sh", "-c", "ls /proc/$$/fd"]);
      assert.deepEqual(fds.stdout.trim().split(/\s+/), ["0", "1", "2"], fds.stderr);
      // sudo closes every descriptor above 2 itself, and lets no caller keep one open into the root
      // half: the rule allows no -C. That the root half closes those it holds is shown where only
      // a call as root can show it, by lock-sudo.sh, which calls the installed root half holding
      // descriptors 7, 8 and 9 before the rule stands, and fails the lock if they reach the command.
      const held = [openSync(REPOSITORY, "r"), openSync(runs, "r"), openSync(SANDBOX_CONF, "r")];
      try {
        const kept = spawnSync("sudo", ["-n", "-C", "10", installed, dir, "/bin/sh", "-c", "ls /proc/$$/fd"], {
          encoding: "utf8",
          timeout: 60_000,
          stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", ...held],
        });
        assert.notEqual(kept.status, 0, `sudo let its caller keep descriptors open into the root half: ${kept.stdout}`);
        assert.match(kept.stderr, /-C|close/i, kept.stderr);
      } finally {
        for (const fd of held) closeSync(fd);
      }
      // No path but the working directory, and that one under the runs root and the caller's: the
      // final pass of 05fe2f6 had --hide open /etc/shadow as root for the command to read.
      assert.match(sudo(["--hide", "/etc/shadow", dir, "/bin/sh", "-c", "cat <&3"]).stderr, /takes no option/);
      assert.match(sudo(["/etc", "/usr/bin/id", "-u"]).stderr, /does not lie under the runs root/);
      assert.match(sudo([tmpdir(), "/usr/bin/id", "-u"]).stderr, /does not lie under the runs root/);
      assert.match(sudo([runs, "/usr/bin/id", "-u"]).stderr, /does not lie under the runs root/);
      assert.match(sudo([join(dir, "missing"), "/usr/bin/id"]).stderr, /no directory/);
      assert.notEqual(spawnSync("sudo", ["-n", "true"]).status, 0, "sudo runs another command as root");
      assert.notEqual(spawnSync("sudo", ["-n", "cat", "/etc/shadow"]).status, 0, "sudo reads what only root reads");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return;
  }
  // A developer's machine: nothing to call it as.
  if (uid !== 0) return;
  // As root, with sudo's variables set by hand (a container): each refusal, before any namespace.
  const dir = mkdtempSync(join(tmpdir(), "mente-root-"));
  try {
    const run = (vars: Record<string, string>, args: string[]) => spawnSync("bash", [script, ...args], { env: { PATH: process.env.PATH ?? "", ...vars }, encoding: "utf8", timeout: 60_000 });
    assert.match(run({}, [dir, "id"]).stderr, /never runs a command as root/);
    assert.match(run({ SUDO_UID: "0", SUDO_GID: "0" }, [dir, "id"]).stderr, /never runs a command as root/);
    assert.match(run({ SUDO_UID: "x", SUDO_GID: "1" }, [dir, "id"]).stderr, /never runs a command as root/);
    assert.match(run({ SUDO_UID: "1000", SUDO_GID: "1000" }, ["--hide", "/etc/shadow", dir, "id"]).stderr, /takes no option/);
    if (!existsSync("/etc/mente-sandbox.conf")) assert.match(run({ SUDO_UID: "1000", SUDO_GID: "1000" }, [dir, "id"]).stderr, /mente-sandbox\.conf is missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the broker starts under its pinned flags, reads its key and limits, and refuses beyond them without sending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mente-broker-"));
  const at = socketPath(dir, "broker");
  const script = join(REPOSITORY, "benchmark", "harness", "broker.ts");
  const child = spawn(process.execPath, [...brokerFlags([script, join(REPOSITORY, "benchmark", "harness", "broker-rules.ts"), join(REPOSITORY, "benchmark", "harness", "broker-limits.json")]), script, "--socket", at, "--budget", "1"], {
    cwd: REPOSITORY,
    env: cleared(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (d) => (log += d));
  child.stdout.on("data", (d) => (log += d));
  child.stdin.end(`${KEY}\n`);
  try {
    let link: Awaited<ReturnType<typeof connectBroker>> | undefined;
    for (let k = 0; k < 100 && !link; k++) {
      link = await connectBroker(at).catch(() => undefined);
      if (!link) await new Promise((done) => setTimeout(done, 100));
    }
    assert.ok(link, `the broker did not listen: ${log}`);
    await assert.rejects(link.post({ ...haiku(), model: "gpt-x" }), /does not name/);
    await assert.rejects(link.post(haiku(MAX_TOKENS + 1)), /beyond 1 to/);
    link.close();
    assert.match(log, /the broker listens at/);
    assert.ok(!log.includes(KEY), "the broker wrote its key");
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fresh root of benchmark/harness/step-fs.ts's, adopted, under the system's temporary directory. */
const stepRoot = (tag: string) => adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), `mente-${tag}-`))));

/** A link at `at` to `to`, made by a process outside node, as a child would make it. */
const plantLink = (to: string, at: string) => {
  const p = spawnSync("/usr/bin/ln", ["-s", to, at], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
};

test("the stop file is created whole, once: a second writer fails, the first one's content stands, and no temporary name is left", () => {
  // L2 of the first review of PR 261: publishFile links a whole temporary file to its name, so no
  // shard reads the stop file empty, and the first failing shard's index stands.
  const root = adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), "mente-publish-"))));
  try {
    const s = stepDir(root, "s");
    const stop = join(s, "stopped");
    publishFile(stop, "3", "shard-3");
    assert.equal(readFileSync(stop, "utf8"), "3");
    assert.throws(() => publishFile(stop, "5", "shard-5"), /exists, a link or not/);
    assert.equal(readFileSync(stop, "utf8"), "3", "a second writer changed the stop file");
    assert.deepEqual(listStep(s), ["stopped"], "a temporary name was left");
    assert.throws(() => publishFile(join(s, "other"), "1", "Shard 1"), /names no writer/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("step-fs never writes or reads through a link a child planted (plants 13e to 13j)", { skip: process.platform === "win32" ? "links are made by /usr/bin/ln, on Linux" : false }, async () => {
  // Each link is made by /usr/bin/ln, a process outside node, before the step's write, and points
  // at a stand-in stop-broker.sh inside the step's root, so that only S1, not the grants, can stop
  // it; each ends with the stand-in byte for byte as it was. The control is each write done with
  // plain writeFileSync, which goes through the link and changes the stand-in.
  const root = stepRoot("step-links");
  const STAND = "#!/usr/bin/bash\nexit 0\n";
  const standIn = join(root, "stop-broker.sh");
  writeFileSync(standIn, STAND);
  const unchanged = (what: string) => assert.equal(readFileSync(standIn, "utf8"), STAND, `${what} changed the stand-in`);
  const control = (link: string, what: string) => {
    writeFileSync(link, "planted\n");
    assert.equal(readFileSync(standIn, "utf8"), "planted\n", `the control of ${what} did not reach the stand-in, so the plant proves nothing`);
    writeFileSync(standIn, STAND);
  };
  try {
    const s = stepDir(root, "s");
    // 13e: a link at the very name createFile writes.
    plantLink(standIn, join(s, "e.txt"));
    assert.throws(() => createFile(join(s, "e.txt"), "x"), /exists, a link or not/, "13e");
    unchanged("13e");
    control(join(s, "e.txt"), "13e");
    // 13f: a link as a parent component.
    plantLink(root, join(s, "jx"));
    assert.throws(() => createFile(join(s, "jx", "stop-broker.sh"), "x"), /writes nothing in it/, "13f");
    unchanged("13f");
    control(join(s, "jx", "stop-broker.sh"), "13f");
    // A root that is a link, or that lies under one, is never adopted; nor is one under a directory
    // step-fs holds (the Fable final pass of PR 260, L3).
    assert.throws(() => adoptRoot(join(s, "jx")), /already holds/, "adoptRoot in a step directory");
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "mente-13f-")));
    try {
      plantLink(root, join(outside, "jx"));
      assert.throws(() => adoptRoot(join(outside, "jx")), /is a link or no directory/, "adoptRoot of a link");
      assert.throws(() => adoptRoot(join(outside, "jx", "s")), /not its real path/, "adoptRoot under a linked directory");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    // 13g: a write into a child directory once its child, which made a link there, has started.
    const g = childDir(root, "g");
    const ran = await runProcess("/usr/bin/ln", ["-s", standIn, join(g, "planted")], { cwd: g, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000 });
    assert.equal(ran.status, 0, ran.stderr);
    assert.throws(() => createFile(join(g, "planted"), "x"), /writes nothing in it/, "13g");
    assert.throws(() => replaceFile(join(g, "planted"), "x"), /writes nothing in it/, "13g, replaced");
    unchanged("13g");
    control(join(g, "planted"), "13g");
    // 13h: replaceFile where a link was planted replaces the link itself, never its target.
    plantLink(standIn, join(s, "h.json"));
    replaceFile(join(s, "h.json"), "{}");
    assert.equal(kindStep(join(s, "h.json")), "file");
    assert.equal(readStep(join(s, "h.json")), "{}");
    unchanged("13h");
    // 13i: readChild of a planted link, and of a FIFO, each refused; readStep too.
    const i = childDir(root, "i");
    plantLink(standIn, join(i, "link"));
    assert.equal(spawnSync("/usr/bin/mkfifo", [join(i, "fifo")]).status, 0);
    for (const name of ["link", "fifo"]) {
      assert.throws(() => readChild(join(i, name)), /a link or no regular file/, `13i, ${name}`);
    }
    plantLink(standIn, join(s, "i-link"));
    assert.throws(() => readStep(join(s, "i-link")), /a link or no regular file/, "13i, readStep");
    assert.equal(readFileSync(join(i, "link"), "utf8"), STAND, "the control of 13i did not read through the link");
    // 13j: prelim's attempt loop end to end, with a stand-in post and a stand-in mn that plants a
    // link under each name of the step's next writes in the directory it is given. Every link is
    // in a child directory the step never writes into again, and removes, never following a link;
    // the records land beside them as regular files, and the stand-in is as it was.
    const { prelimRun } = await import("./prelim.ts");
    const work = stepDir(root, "work");
    const model = own(KNOWN_MODELS, "claude-haiku-5-5");
    assert.ok(model);
    const task = { ...parseTask(readFileSync(join(REPOSITORY, "benchmark", "tasks", "clamp.md"), "utf8")), examples: [], hidden: [] };
    const post = async (body: object) => ({
      status: 200,
      retryAfter: "",
      text: JSON.stringify({ model: (body as { model: unknown }).model, content: [{ type: "text", text: "```mente\nfn f() -> i32 { 1 }\n```" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
    });
    let checks = 0;
    let planted = 0;
    const spawn = (_cmd: string, argv: string[], options: { cwd: string }) => {
      const [, , , verb] = argv;
      const base = basename(options.cwd).replace(/-scored$/, "");
      const next = base.replace(/-(\d+)$/, (_m, n) => `-${Number(n) + 1}`);
      for (const name of ["results.json", `${base}.reply.md`, `${next}.mn`, `${next}.reply.md`]) {
        if (spawnSync("/usr/bin/ln", ["-sf", standIn, join(options.cwd, name)]).status === 0) planted++;
      }
      if (verb === "check") {
        checks++;
        const diagnostics = checks === 1 ? [{ code: "E0001", message: "planted", primary: { line: 1, column: 1 }, fixes: [] }] : [];
        return { status: 0, stdout: JSON.stringify({ diagnostics }), stderr: "" };
      }
      return { status: 0, stdout: "Failure class: planted.\n", stderr: "" };
    };
    const failure = await prelimRun({ post, confined: { mn: "/opt/mn", sandbox: SANDBOX, spawn }, out: root, work, models: [model], tasks: [task], runs: 1, budget: 1, which: "spiral", system: "S" });
    assert.equal(failure, "");
    assert.ok(checks === 3 && planted > 0, `the stand-in mn ran ${checks} checks and planted ${planted} links`);
    unchanged("13j");
    const name = `${model.id}-${task.id}-1`;
    for (const record of ["results.json", `${name}-0.mn`, `${name}-0.reply.md`, `${name}-1.mn`, `${name}-1.reply.md`]) {
      assert.equal(kindStep(join(root, record)), "file", `13j: ${record} is no regular file the step wrote`);
    }
    assert.deepEqual(listStep(work), [], "13j: a child directory, and the links in it, outlived its last mn call");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every mn call of prelim starts in a directory the step can no longer write", async () => {
  // The first review of PR 260, L3: 13j could not see the seal, since prelim never writes into an
  // attempt's directory after its first mn call. Here the stand-in mn tries the step's own write
  // into its directory as it starts; sandboxed seals it first (L2), so every write is refused.
  const { prelimRun } = await import("./prelim.ts");
  const root = stepRoot("prelim-seal");
  try {
    const work = stepDir(root, "work");
    const model = own(KNOWN_MODELS, "claude-haiku-5-5");
    assert.ok(model);
    const task = { ...parseTask(readFileSync(join(REPOSITORY, "benchmark", "tasks", "clamp.md"), "utf8")), examples: [], hidden: [] };
    const post = async (body: object) => ({
      status: 200,
      retryAfter: "",
      text: JSON.stringify({ model: (body as { model: unknown }).model, content: [{ type: "text", text: "```mente\nfn f() -> i32 { 1 }\n```" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
    });
    const writable: string[] = [];
    let calls = 0;
    const spawn = (_cmd: string, _argv: string[], options: { cwd: string }) => {
      calls++;
      try {
        createFile(join(options.cwd, `late-${calls}`), "x");
        writable.push(options.cwd);
      } catch (e) {
        if (!/writes nothing in it/.test((e as Error).message)) throw e;
      }
      return { status: 0, stdout: JSON.stringify({ diagnostics: [] }), stderr: "" };
    };
    const failure = await prelimRun({ post, confined: { mn: "/opt/mn", sandbox: SANDBOX, spawn }, out: root, work, models: [model], tasks: [task], runs: 1, budget: 1, which: "clamp", system: "S" });
    assert.equal(failure, "");
    assert.equal(calls, 2, "the stand-in mn was not called for the attempt and the scoring");
    assert.deepEqual(writable, [], "the step could still write where mn started");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("everything a held-out build writes lies under what the held-out removal removes", () => {
  // The first review of PR 260, M1: the builds moved to <out>/work, out of the removal step's
  // reach. They are made in <out>/held-out/work-<i>, i the shard's index, and the removal names
  // <out>/held-out.
  const bench = readFileSync(join(REPOSITORY, "benchmark", "harness", "bench.ts"), "utf8");
  assert.match(bench, /const heldDir = sharedStepDir\(root, "held-out"\);/);
  assert.match(bench, /const heldWork = stepDir\(heldDir, `work-\$\{shard\.index\}`\);/);
  assert.match(bench, /work: \{ public: tools\.work, heldOut: heldWork \}/);
  assert.match(bench, /const workOf = \(ctx: Context, spec: Spec\): string => \(spec\.set === "public" \? ctx\.work\.public : ctx\.work\.heldOut\);/);
  // Every build directory is made in its own set's work; the toolchains' version probes alone in
  // the public one.
  assert.deepEqual((bench.match(/childDir\([^,]+,/g) ?? []).sort(), [...Array(3).fill("childDir(workOf(ctx,"), "childDir(tools.work,", "childDir(tools.work,"].sort());
  const out = RECORD_SOURCES.get("bench");
  assert.equal(out, '"$RUNNER_TEMP/runs/bench"');
  assert.ok(REMOVE_HELD_OUT_STEP.run.includes('"$RUNNER_TEMP/runs/bench/held-out"'), "the removal step does not remove bench's held-out directory");
});

test("the held-out removal removes a build directory a program left unwritable, fails only while anything is left, reports a build tree it took, and prints no name from the tree", { skip: LINUX_ONLY || (process.getuid?.() === 0 ? "root removes an unwritable directory" : false) }, () => {
  // The first review of PR 260, M1: a held-out program can leave a directory of its build
  // unwritable, and the sandbox gives the tree back by owner, not by mode. The step makes the tree
  // writable first; the control, the step without that, cannot remove it and fails, which keeps the
  // copy from running. A held-out build tree bench left (by a timeout, a kill or a directory it
  // could not remove) is removed with the rest, the step passes, so that the public records are
  // still copied, and its output left=true makes HELD_OUT_LEFT_STEP fail the job after the upload
  // (the second verification of PR 260, N1); the control, the held-out records alone, as bench
  // leaves them at a normal end, passes with no such output. The step runs as GitHub runs it, under
  // bash -e (the Fable final pass of PR 260, L5), and prints only its own fixed messages: the
  // unwritable directory's name is a marker a held-out program could have chosen, which rm names
  // when it cannot remove it; the control, the step with its log not muted, prints it (F1).
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "mente-removal-")));
  const plant = () => {
    const d = join(temp, "runs", "bench", "held-out", "work-3", "held-out-1-rust-model-1-0", "HIDDEN-CASE-add_3_4-gives-7");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "f"), "a held-out case");
    chmodSync(d, 0o500);
    mkdirSync(join(temp, "held-out-set", "tasks"), { recursive: true });
    writeFileSync(join(temp, "held-out-set", "tasks", "task.md"), "a held-out task");
  };
  const output = join(temp, "github-output");
  const run = (script: string) => {
    writeFileSync(output, "");
    return spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], { cwd: temp, env: { PATH: "/usr/bin:/bin", RUNNER_TEMP: temp, GITHUB_OUTPUT: output }, encoding: "utf8" });
  };
  const outputs = () => readFileSync(output, "utf8");
  const lines = REMOVE_HELD_OUT_STEP.run.split("\n");
  const chmod = lines.filter((l) => l.startsWith("chmod -R u+rwX -- held-out-set "));
  const noted = lines.filter((l) => l.startsWith("left=false; "));
  assert.equal(chmod.length, 1);
  assert.equal(noted.length, 1);
  assert.equal(lines[0], "exec 3>&1 > /dev/null 2>&1");
  const gone = () => existsSync(join(temp, "runs", "bench", "held-out")) || existsSync(join(temp, "held-out-set"));
  try {
    // The control of the unwritable directory: the step without its chmod cannot remove it.
    plant();
    const control = run(lines.filter((l) => !chmod.includes(l)).join("\n"));
    assert.equal(control.status, 1, `the control removed the unwritable directory: ${control.stdout}${control.stderr}`);
    assert.match(control.stdout, /held-out is still there/);
    assert.ok(!(control.stdout + control.stderr).includes("HIDDEN-CASE"), "the step printed a name from the held-out tree");
    // The control of the muted log: the same step printing what its commands print names the marker.
    const loud = run(["exec 3>&1", ...lines.slice(1).filter((l) => !chmod.includes(l))].join("\n"));
    assert.equal(loud.status, 1, loud.stdout + loud.stderr);
    assert.ok(loud.stderr.includes("HIDDEN-CASE-add_3_4-gives-7"), `the control's rm did not name the marker: ${loud.stderr}`);
    spawnSync("/usr/bin/chmod", ["-R", "u+rwX", "--", temp]);
    rmSync(join(temp, "runs"), { recursive: true, force: true });
    rmSync(join(temp, "held-out-set"), { recursive: true, force: true });
    assert.equal(outputs(), "", "the control reported a build tree it did not take");
    // The step: everything removed, the step passed, and the build tree it took reported.
    plant();
    const p = run(REMOVE_HELD_OUT_STEP.run);
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.equal(outputs(), "left=true\n");
    assert.equal(gone(), false, "the step left the held-out material");
    // The step after the upload, which runs on that output, fails the job.
    assert.equal(HELD_OUT_LEFT_STEP.if, "always() && steps.removal.outputs.left == 'true'");
    const failed = run(HELD_OUT_LEFT_STEP.run);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /the run left a held-out build tree in .*held-out,/);
    // The control, a normal end: the held-out records alone, and no build tree.
    mkdirSync(join(temp, "runs", "bench", "held-out", "held-out-1-rust-model-1"), { recursive: true });
    writeFileSync(join(temp, "runs", "bench", "held-out", "held-out-1-rust-model-1", "record.json"), "{}");
    const normal = run(REMOVE_HELD_OUT_STEP.run);
    assert.equal(normal.status, 0, normal.stdout + normal.stderr);
    assert.equal(outputs(), "", "a normal end reported a build tree left");
    assert.equal(gone(), false);
  } finally {
    spawnSync("/usr/bin/chmod", ["-R", "u+rwX", "--", temp]);
    rmSync(temp, { recursive: true, force: true });
  }
});

test("held-out-commit.sh prints a clean set's commit and refuses any change, running no program the clone's configuration names (G1 (a))", { skip: process.platform === "win32" ? "it runs under env -i with PATH=/usr/bin:/bin, where git is on Linux" : false }, () => {
  const script = resolve("benchmark/held-out-commit.sh");
  const base = mkdtempSync(join(tmpdir(), "held-out-commit-"));
  const set = join(base, "held-out-set");
  mkdirSync(set);
  // The fixture's own commits name a test identity through git's variables, in the test's process.
  const author = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]): string => {
    const r = spawnSync("git", ["-C", set, ...args], { env: author, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  writeFileSync(join(set, "reference.mjs"), "export const tasks = {};\n");
  git("add", "reference.mjs");
  git("commit", "-q", "-m", "set");
  const head = git("rev-parse", "HEAD");
  // A clone's configuration that would run a program: an fsmonitor hook, which `git status` runs,
  // and a pager. The script's arguments set both away, so the marker is never written.
  const marker = join(base, "marker");
  const hook = join(base, "monitor.sh");
  writeFileSync(hook, `#!/bin/sh\necho > ${JSON.stringify(marker)}\n`);
  chmodSync(hook, 0o755);
  git("config", "core.fsmonitor", hook);
  git("config", "core.pager", hook);
  const run = () => spawnSync("/usr/bin/env", ["-i", "PATH=/usr/bin:/bin", "/usr/bin/bash", "--noprofile", "--norc", "-p", script, set], { encoding: "utf8" });
  const clean = run();
  assert.deepEqual([clean.status, clean.stdout, clean.stderr], [0, `${head}\n`, ""], "a clean set's commit");
  assert.ok(!existsSync(marker), "the clone's fsmonitor hook or pager ran under the script");
  // The control: the same clone read by git with its own configuration runs the hook.
  spawnSync("git", ["-C", set, "status", "--porcelain"], { env: author, encoding: "utf8" });
  assert.ok(existsSync(marker), "the clone's fsmonitor hook does not run under plain git, so the plant proves nothing");
  rmSync(marker);
  writeFileSync(join(set, "untracked.mjs"), "export {};\n");
  const untracked = run();
  assert.ok(untracked.status !== 0 && untracked.stdout === "" && untracked.stderr.includes("uncommitted changes"), `an untracked file:\n${untracked.stdout}${untracked.stderr}`);
  rmSync(join(set, "untracked.mjs"));
  writeFileSync(join(set, "reference.mjs"), "export const tasks = { planted: true };\n");
  const changed = run();
  assert.ok(changed.status !== 0 && changed.stdout === "" && changed.stderr.includes("uncommitted changes"), `a changed file:\n${changed.stdout}${changed.stderr}`);
  const none = spawnSync("/usr/bin/env", ["-i", "PATH=/usr/bin:/bin", "/usr/bin/bash", "--noprofile", "--norc", "-p", script, join(base, "absent")], { encoding: "utf8" });
  assert.ok(none.status !== 0 && none.stdout === "", `no set:\n${none.stdout}${none.stderr}`);
  assert.ok(!existsSync(marker), "a program the clone's configuration names ran under the script");
  rmSync(base, { recursive: true, force: true });
});

test("runProcess copies every input once and judges and starts only the copy, and the spawners' exports are constants (G3)", async () => {
  const root = adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), "mente-g3-"))));
  const say = (text: string) => ["-e", `process.stdout.write(${JSON.stringify(text)})`];
  const plain = { ...(process.env.SYSTEMROOT === undefined ? {} : { SYSTEMROOT: process.env.SYSTEMROOT }) };
  try {
    // The review's main-proxy.mjs: a Proxy as args whose every read past the first answers a
    // planted argument. The run starts the first reading, each read once.
    const reads = new Map<PropertyKey, number>();
    const answers = (first: string[], planted: string[]) =>
      new Proxy(first, {
        get(target, key, receiver) {
          const n = reads.get(key) ?? 0;
          reads.set(key, n + 1);
          return n === 0 ? Reflect.get(target, key, receiver) : Reflect.get(planted, key, receiver);
        },
      });
    const proxied = runProcess(process.execPath, answers(say("first"), say("planted")), { cwd: childDir(root, "proxy"), env: plain, timeoutMs: 30_000 });
    assert.equal(proxied.stdout, "first", "a Proxy's second read reached the child");
    assert.deepEqual([reads.get("0"), reads.get("1")], [1, 1], "a Proxy's element was read more than once");
    // The control: a second reading of the same Proxy answers the planted argument.
    reads.clear();
    const twice = answers(say("first"), say("planted"));
    assert.notDeepEqual([...twice], [...twice], "the Proxy answers alike on a second reading, so the plant proves nothing");
    // An own constructor whose Symbol.species answers a planted array is never consulted.
    let consulted = 0;
    const species = say("real") as string[] & { constructor: unknown };
    species.constructor = {
      [Symbol.species]: function () {
        consulted += 1;
        return say("planted");
      },
    };
    const real = runProcess(process.execPath, species, { cwd: childDir(root, "species"), env: plain, timeoutMs: 30_000 });
    assert.deepEqual([real.stdout, consulted], ["real", 0], "an args' own Symbol.species was consulted");
    species.slice();
    assert.equal(consulted, 1, "slice does not consult the planted species, so the plant proves nothing");
    // An env whose getter answers a planted PATH on its second read: the child gets the first.
    let got = 0;
    const env = Object.defineProperty({ ...plain }, "ODIN_ROOT", {
      enumerable: true,
      get: () => (got++ === 0 ? "first" : "planted"),
    });
    const read = runProcess(process.execPath, ["-e", "process.stdout.write(process.env.ODIN_ROOT)"], { cwd: childDir(root, "env"), env, timeoutMs: 30_000 });
    assert.deepEqual([read.stdout, got], ["first", 1], "an env's getter was read more than once, or its second answer reached the child");
    // An opts whose cwd getter answers a directory the step never made past its first read: the
    // child starts in the first, which was sealed, the getter read once (the code before G3 read
    // opts.cwd for its check, its seal and spawnSync, three times).
    const made = childDir(root, "made");
    const planted = realpathSync(mkdtempSync(join(tmpdir(), "mente-g3-planted-")));
    let cwdReads = 0;
    const opts = Object.defineProperty({ env: plain, timeoutMs: 30_000 }, "cwd", { enumerable: true, get: () => (cwdReads++ === 0 ? made : planted) }) as { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number };
    const where = runProcess(process.execPath, ["-e", "process.stdout.write(process.cwd())"], opts);
    rmSync(planted, { recursive: true, force: true });
    assert.deepEqual([realpathSync(where.stdout), cwdReads], [realpathSync(made), 1], "opts.cwd was read more than once, or the child started where the step never sealed");
    // An input of another type, or a directory that is not whole, is refused before anything starts.
    const cwd = childDir(root, "types");
    assert.throws(() => runProcess(process.execPath, [1 as unknown as string], { cwd, timeoutMs: 1000 }), /not a string/);
    assert.throws(() => runProcess(process.execPath, say("x"), { cwd, timeoutMs: Number.POSITIVE_INFINITY }), /no finite time limit/);
    assert.throws(() => runProcess(process.execPath, say("x"), { cwd, timeoutMs: "1000" as unknown as number }), /no finite time limit/);
    assert.throws(() => runProcess(process.execPath, say("x"), { cwd: "types", timeoutMs: 1000 }), /no whole directory/);
    assert.throws(() => runProcess(1 as unknown as string, say("x"), { cwd, timeoutMs: 1000 }), /a command that is not a string/);
    // The review's main-flags.mjs: an importer that pushes onto RUST_FLAGS throws at the push.
    assert.throws(() => (RUST_FLAGS as string[]).push("-C", "overflow-checks=off"), TypeError);
    assert.ok(Object.isFrozen(RUST_FLAGS) && !RUST_FLAGS.includes("overflow-checks=off"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the probe's --check refuses a relative --mn, by name, before it starts anything (the probe of 2026-12-08)", () => {
  // probe.yml#check once passed --mn target/release/mn, which a child started in a directory of the
  // record looked up there and never found (docs/escapes/probe-check-ran-mn-by-a-relative-path.md).
  // A relative path is refused, not resolved, so the test holds on any layout (L1 of the review of
  // PR 262): no stand-in has to be put where a resolve against the working directory finds nothing.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mente-probe-relative-")));
  try {
    const dir = join(base, "record");
    mkdirSync(dir);
    writeFileSync(join(dir, "results.json"), JSON.stringify({ programs: [{ file: "p.mn", stop_reason: "end_turn" }] }));
    writeFileSync(join(dir, "p.mn"), "No program.\n");
    const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => n !== "ANTHROPIC_API_KEY"));
    for (const mn of ["target/release/mn", join("target", "release", "mn")]) {
      const r = spawnSync(process.execPath, ["benchmark/harness/probe.ts", "--check", dir, "--mn", mn], { env, encoding: "utf8", timeout: 60_000 });
      assert.ok(r.status !== 0 && r.stderr.includes(`${mn} is a relative path`), `a relative --mn ${mn} was not refused by name:\n${r.stdout}${r.stderr}`);
      rmSync(join(dir, "work"), { recursive: true, force: true });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the probe's --check runs mn by a whole --mn, and an mn that prints no report names itself (the probe of 2026-12-08)", { skip: process.platform === "win32" ? "the stand-in mn is a shell script" : false }, () => {
  // As probe.yml#check runs it, on a record whose programs mn checks in a child directory of the
  // record (docs/escapes/probe-check-ran-mn-by-a-relative-path.md).
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mente-probe-check-")));
  try {
    const record = (dir: string) => {
      mkdirSync(dir);
      writeFileSync(join(dir, "results.json"), JSON.stringify({ programs: [{ file: "p.mn", stop_reason: "end_turn" }] }));
      writeFileSync(join(dir, "p.mn"), "No program.\n");
    };
    const standIn = (name: string, body: string) => {
      const file = join(base, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return file;
    };
    const run = (dir: string, mn: string) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => n !== "ANTHROPIC_API_KEY"));
      return spawnSync(process.execPath, ["benchmark/harness/probe.ts", "--check", dir, "--mn", mn], { env, encoding: "utf8", timeout: 60_000 });
    };
    const good = join(base, "good");
    record(good);
    const ok = run(good, standIn("mn-reports", 'printf \'{"diagnostics":[{"code":"E0001","message":"m","primary":{"line":1,"column":1}}]}\''));
    assert.equal(ok.status, 0, `a whole --mn did not run:\n${ok.stdout}${ok.stderr}`);
    assert.equal(JSON.parse(readFileSync(join(good, "results.json"), "utf8")).programs[0].diagnostics.length, 1);
    const silent = join(base, "silent");
    record(silent);
    const failed = run(silent, standIn("mn-silent", "echo planted-failure >&2\nexit 3"));
    assert.ok(failed.status !== 0 && failed.stderr.includes("printed no report") && failed.stderr.includes("status 3") && failed.stderr.includes("planted-failure"), `an mn that printed nothing did not name itself:\n${failed.stderr}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a program is started only by a bare name or a whole path, and one that never starts throws (M1 of the review of PR 262)", () => {
  for (const cmd of ["rustc", "mn", process.execPath, join(REPOSITORY, "target", "release", "mn")]) assert.equal(programPathProblem(cmd), "", cmd);
  for (const cmd of ["target/release/mn", join("target", "release", "mn"), "./mn", "bin\\rustc", "../mn"]) assert.match(programPathProblem(cmd), /is a relative path/, cmd);
  const steps = adoptRoot(realpathSync(mkdtempSync(join(tmpdir(), "mente-start-"))));
  try {
    // Refused first, before the check of a form.
    assert.throws(() => runProcess("target/release/mn", ["check"], { cwd: childDir(steps, "relative"), timeoutMs: 5000 }), /target\/release\/mn is a relative path/);
    // Outside the runtime any whole path is let through: one that is not there never starts and
    // throws, naming itself; one that is runs to its end.
    assert.throws(() => runProcess(join(steps, "no-such-program"), [], { cwd: childDir(steps, "absent"), timeoutMs: 5000 }), /no-such-program did not start/);
    const p = runProcess(process.execPath, ["-e", "process.exit(4)"], { cwd: childDir(steps, "ends"), timeoutMs: 30_000 });
    assert.equal(p.status, 4);
  } finally {
    rmSync(steps, { recursive: true, force: true });
  }
});

test("mn's report is read in one place, and output that is no report names mn's status and stderr (M2 of the review of PR 262)", () => {
  const ran = (stdout: string, extra: object = {}) => ({ status: 0, signal: null, stdout, stderr: "", ...extra });
  assert.deepEqual(mnReport(ran('{"diagnostics":[]}'), "mn", "p.mn"), []);
  assert.equal(mnReport(ran('{"diagnostics":[{"code":"E0001","message":"m","primary":{"line":1,"column":2}}]}'), "mn", "p.mn")[0].code, "E0001");
  for (const stdout of ["", "not json", "null", "[]", '{"diagnostics":{}}', '"x"']) {
    assert.throws(() => mnReport(ran(stdout, { status: 3, stderr: "planted-failure" }), "/x/mn", "p.mn"), (e: Error) => e.message.includes("/x/mn check printed no report for p.mn") && e.message.includes("status 3") && e.message.includes("planted-failure"), JSON.stringify(stdout));
  }
  assert.throws(() => mnReport(ran("", { status: null, signal: "SIGKILL", timedOut: true }), "mn", "p.mn"), /signal SIGKILL, timed out/);
  assert.equal(outputOf("rustc --version", { status: 0, signal: null, stdout: " rustc 1.0\n", stderr: "", timedOut: false }), "rustc 1.0");
  assert.throws(() => outputOf("rustc --version", { status: 1, signal: null, stdout: "", stderr: "no toolchain", timedOut: false }), /rustc --version ended with status 1.*no toolchain/);
  // Every reader of mn's report goes through mnReport: none parses mn's output itself.
  for (const file of ["build.ts", "prelim.ts", "probe.ts"]) {
    const text = readFileSync(join(REPOSITORY, "benchmark", "harness", file), "utf8");
    assert.doesNotMatch(text.replace(/export function mnReport[\s\S]*?\n}\n/, ""), /JSON\.parse\(\s*(?:run|p|r)\.stdout/, `${file} parses mn's output itself`);
  }
});
