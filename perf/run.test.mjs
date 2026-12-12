// Tests of perf/run.mjs's statistics, its reading of `perf stat` output and its regression
// gate. They measure nothing: node --test perf/run.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  KERNELS,
  INSTRUCTION_TOLERANCE,
  TIME_TOLERANCE,
  gap,
  gate,
  median,
  missingBase,
  parsePerfCsv,
  readWaivers,
  report,
  summarize,
  waiverLines,
  waiverOf,
  WAIVER_CEILING,
  WAIVER_RECORDS,
  addedRecords,
  pairWaivers,
  readWaiverRecord,
  standingWaivers,
} from "./lib.mjs";

/// A waiver's record, as perf/README.md shows it, with what the arguments change.
function record({ kernel = "prefix", arch = "x86-64", limit = "9%", measurement = "8.3% more on the run of abc.", removal = "Keep the base in one register." } = {}) {
  return `---\nkernel: ${kernel}\narch: ${arch}\nlimit: ${limit}\n---\n\n# A waiver\n\n## Measurement\n\n${measurement}\n\n## Removal\n\n${removal}\n`;
}

test("a kernel the base built nothing for fails the instruction gate, unless it is new", () => {
  const failed = missingBase({ error: "E0109 at 3:5" }, { requireInstructions: true });
  assert.equal(failed.pass, false);
  assert.match(failed.reasons[0], /built no executable \(E0109/);
  assert.equal(missingBase(undefined, { requireInstructions: true }).pass, false);
  const fresh = missingBase({ error: "no such file" }, { requireInstructions: true, isNew: true });
  assert.equal(fresh.pass, true);
  assert.match(fresh.warnings[0], /new kernel/);
  const advisory = missingBase({ error: "x" }, { requireInstructions: false });
  assert.equal(advisory.pass, true);
  assert.equal(advisory.warnings.length, 1);
});

test("the CLI runs main whatever path starts it", () => {
  const cli = fs.readFileSync(path.join(HERE, "run.mjs"), "utf8");
  assert.doesNotMatch(cli, /process\.argv\[1\]|import\.meta\.url/);
  assert.match(cli, /^\s*main\(process\.argv\.slice\(2\)\);/m);
});

const HERE = path.dirname(fileURLToPath(import.meta.url));

test("median takes the middle value, or the mean of the two middle values", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(Number.isNaN(median([])));
});

test("summarize gives the spread as the range over the median", () => {
  const s = summarize([100, 90, 110, 105, 95]);
  assert.equal(s.median, 100);
  assert.equal(s.min, 90);
  assert.equal(s.max, 110);
  assert.equal(s.spread, 0.2);
});

test("parsePerfCsv reads counted events, units, modifiers and PMU prefixes", () => {
  const csv = [
    "# started on Tue Nov 10 10:00:00 2026",
    "",
    "1020304050,ns,duration_time,1020304050,100.00,,",
    "1012.50,msec,task-clock,1012500000,100.00,0.992,CPUs utilized",
    "3000000000,,cycles:u,1012500000,100.00,2.951,GHz",
    "6000000000,,cpu_core/instructions/,1012500000,100.00,2.00,insn per cycle",
    "<not supported>,,cache-misses,0,100.00,,",
    "<not counted>,,branch-misses,0,0.00,,",
  ].join("\n");
  const c = parsePerfCsv(csv);
  assert.equal(c.duration_time, 1020304050);
  assert.equal(c["task-clock"], 1012500000);
  assert.equal(c.cycles, 3000000000);
  assert.equal(c.instructions, 6000000000);
  assert.equal(c["cache-misses"], null);
  assert.equal(c["branch-misses"], null);
});

function measured(medianNs, instructions, sha256 = "a") {
  return {
    time: summarize([medianNs * 0.99, medianNs, medianNs * 1.01]),
    counters: instructions === undefined ? {} : { instructions },
    sha256,
  };
}

test("the gate passes a change within the tolerances", () => {
  const v = gate(measured(100e6, 1e9, "a"), measured(100e6 * (1 + TIME_TOLERANCE / 2), 1e9, "b"));
  assert.equal(v.pass, true);
  assert.equal(v.identical, false);
});

test("the gate reports a change slower than the base beyond the time tolerance, and passes it", () => {
  const v = gate(measured(100e6, 1e9, "a"), measured(100e6 * (1 + TIME_TOLERANCE * 1.5), 1e9, "b"));
  assert.equal(v.pass, true);
  assert.deepEqual(v.reasons, []);
  assert.match(v.warnings[0], /median time .* reported only/);
  const within = gate(measured(100e6, 1e9, "a"), measured(100e6 * (1 + TIME_TOLERANCE / 2), 1e9, "b"));
  assert.deepEqual(within.warnings, []);
});

test("the gate fails a run that must count instructions and counted none", () => {
  const uncounted = gate(measured(100e6, undefined, "a"), measured(100e6, undefined, "b"), {}, { requireInstructions: true });
  assert.equal(uncounted.pass, false);
  assert.match(uncounted.reasons[0], /counted no instructions/);
  const identical = gate(measured(100e6, undefined, "same"), measured(100e6, undefined, "same"), {}, { requireInstructions: true });
  assert.equal(identical.pass, false);
  const counted = gate(measured(100e6, 1e9, "a"), measured(100e6, 1e9, "b"), {}, { requireInstructions: true });
  assert.equal(counted.pass, true);
  const halfCounted = gate(measured(100e6, 1e9, "a"), measured(100e6, undefined, "b"), {}, { requireInstructions: true });
  assert.equal(halfCounted.pass, false);
});

test("the gate fails a change that executes more instructions beyond their tolerance", () => {
  const more = 1e9 * (1 + INSTRUCTION_TOLERANCE * 2);
  const v = gate(measured(100e6, 1e9, "a"), measured(100e6, more, "b"));
  assert.equal(v.pass, false);
  assert.match(v.reasons[0], /instructions/);
});

test("a waiver lets its kernel exceed the base up to its limit, and a slowdown past it fails", () => {
  const { waivers, refused } = readWaivers("prefix x86-64 9%: the register allocator moves a base each round\n");
  assert.deepEqual(refused, []);
  const waiver = waiverOf(waivers, "prefix", "x64");
  assert.equal(waiver.limit, 0.09);
  const within = gate(measured(100e6, 1e9, "a"), measured(100e6, 1e9 * 1.083, "b"), {}, { waiver });
  assert.equal(within.pass, true);
  assert.match(within.waived, /8\.3% above the base's, within the waiver's 9\.0% on x86-64: the register allocator/);
  const past = gate(measured(100e6, 1e9, "a"), measured(100e6, 1e9 * 1.095, "b"), {}, { waiver });
  assert.equal(past.pass, false);
  assert.equal(past.waived, null);
  assert.match(past.reasons[0], /9\.5% above the base's \(tolerance 1\.0%, past the waiver's 9\.0% on x86-64\)/);
  const without = gate(measured(100e6, 1e9, "a"), measured(100e6, 1e9 * 1.083, "b"));
  assert.equal(without.pass, false);
});

test("a waiver covers only the kernel and the architecture it names", () => {
  const { waivers } = readWaivers("prefix x86-64 9%: a\nbsearch aarch64 2%: b\n");
  assert.equal(waiverOf(waivers, "matmul", "x64"), undefined);
  assert.equal(waiverOf(waivers, "prefix", "arm64"), undefined);
  assert.equal(waiverOf(waivers, "bsearch", "x64"), undefined);
  assert.equal(waiverOf(waivers, "bsearch", "arm64").kernel, "bsearch");
  const other = gate(measured(100e6, 1e9, "a"), measured(100e6, 1e9 * 1.03, "b"), {}, {
    waiver: waiverOf(waivers, "matmul", "x64"),
  });
  assert.equal(other.pass, false);
});

test("a trailer that is no waiver is refused, and so is a second waiver of one kernel on one architecture", () => {
  const ceiling = `${Math.round(WAIVER_CEILING * 100) + 1}%`;
  for (const line of [
    "prefix x86-64: no limit",
    "prefix x86-64 9: no percent sign",
    "prefix x86-64 9%:",
    "prefix x86-64 9% no colon",
    "nosuch x86-64 9%: no such kernel",
    "prefix x64 9%: os.arch's name, not the trailer's",
    "prefix aarch64 1%: no more than the tolerance",
    "prefix aarch64 0.5%: below the tolerance",
    `prefix aarch64 ${ceiling}: past the ceiling`,
    "prefix  x86-64 9%: a doubled space",
  ]) {
    const { waivers, refused } = readWaivers(line);
    assert.deepEqual(waivers, [], line);
    assert.equal(refused.length, 1, line);
    assert.match(refused[0], /is no waiver/, line);
  }
  const twice = readWaivers("prefix x86-64 9%: a\nprefix x86-64 5%: b\n");
  assert.equal(twice.waivers.length, 1);
  assert.match(twice.refused[0], /a second waiver of prefix on x86-64/);
  assert.deepEqual(readWaivers("\n  \n").refused, []);
});

test("a waiver stands only with the one record this change adds that names its kernel, architecture and limit", () => {
  const { waivers: trailers } = readWaivers("prefix x86-64 9%: moves\nbsearch aarch64 2%: moves\n");
  const paired = pairWaivers(trailers, [
    { file: "perf/waivers/prefix-moves.md", text: record() },
    { file: "perf/waivers/bsearch-moves.md", text: record({ kernel: "bsearch", arch: "aarch64", limit: "2%" }) },
  ]);
  assert.deepEqual(paired.refused, []);
  assert.deepEqual(paired.waivers.map((w) => w.record), ["perf/waivers/prefix-moves.md", "perf/waivers/bsearch-moves.md"]);
  // The plant: a trailer with no record waives nothing, and the run fails on it.
  const alone = pairWaivers(trailers.slice(0, 1), []);
  assert.deepEqual(alone.waivers, []);
  assert.match(alone.refused[0], /^`Kernel-Slower: prefix x86-64 9\.0%` has no record this change adds/);
  const unpaired = gate(measured(100e6, 1e9, "a"), measured(100e6, 1e9 * 1.083, "b"), {}, { waiver: waiverOf(alone.waivers, "prefix", "x64") });
  assert.equal(unpaired.pass, false);
  for (const [other, why] of [
    [{ limit: "10%" }, "another limit"],
    [{ arch: "aarch64" }, "another architecture"],
    [{ kernel: "matmul" }, "another kernel"],
  ]) {
    const p = pairWaivers(trailers.slice(0, 1), [{ file: "perf/waivers/other.md", text: record(other) }]);
    assert.deepEqual(p.waivers, [], why);
    assert.equal(p.refused.length, 2, why);
    assert.match(p.refused[0], /has no record/, why);
    assert.match(p.refused[1], /names no Kernel-Slower trailer/, why);
  }
  const twice = pairWaivers(trailers.slice(0, 1), [
    { file: "perf/waivers/one.md", text: record() },
    { file: "perf/waivers/two.md", text: record() },
  ]);
  assert.deepEqual(twice.waivers, []);
  assert.match(twice.refused[0], /more than one record: perf\/waivers\/one\.md, perf\/waivers\/two\.md/);
});

test("a misshapen record is refused, and so is a record no trailer names", () => {
  assert.deepEqual(readWaiverRecord(record()), { kernel: "prefix", arch: "x86-64", limit: 0.09 });
  assert.deepEqual(readWaiverRecord(record().replace(/\n/g, "\r\n")), { kernel: "prefix", arch: "x86-64", limit: 0.09 });
  for (const [text, why] of [
    [record({ limit: "9" }), "a limit with no percent sign"],
    [record().replace("arch: x86-64\n", ""), "no architecture"],
    [record().replace("---\n", "---\nreason: x\n"), "another key"],
    [record({ measurement: "" }), "an empty measurement"],
    [record({ removal: " " }), "an empty removal"],
    [record().replace("## Removal", "## Cause"), "no removal"],
    [record().replace(/^---\n/, ""), "no front matter"],
  ]) {
    assert.ok(readWaiverRecord(text).problem, why);
    const p = pairWaivers([], [{ file: "perf/waivers/x.md", text }]);
    assert.match(p.refused[0], /^perf\/waivers\/x\.md is no waiver's record: /, why);
  }
  const stray = pairWaivers([], [{ file: "perf/waivers/stray.md", text: record() }]);
  assert.match(stray.refused[0], /stray\.md names no Kernel-Slower trailer/);
});

test("only the records this change adds count, never one the base holds", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "waivers-"));
  try {
    const [tree, base] = [path.join(root, "tree"), path.join(root, "base")];
    for (const d of [tree, base]) fs.mkdirSync(path.join(d, WAIVER_RECORDS), { recursive: true });
    fs.writeFileSync(path.join(tree, WAIVER_RECORDS, "old.md"), record());
    fs.writeFileSync(path.join(base, WAIVER_RECORDS, "old.md"), record());
    fs.writeFileSync(path.join(tree, WAIVER_RECORDS, "new.md"), record({ kernel: "sum" }));
    fs.writeFileSync(path.join(tree, WAIVER_RECORDS, ".gitkeep"), "");
    const added = addedRecords(tree, base);
    assert.deepEqual(added.map((r) => r.file), ["perf/waivers/new.md"]);
    const { waivers } = readWaivers("prefix x86-64 9%: an old record\n");
    assert.match(pairWaivers(waivers, added).refused[0], /prefix x86-64 9\.0%` has no record this change adds/);
    assert.deepEqual(addedRecords(path.join(root, "none"), base), []);
    // What the run reads: a trailer whose record the base holds stands nowhere; one whose record
    // the change adds stands; a malformed trailer is refused beside them.
    const run = standingWaivers("prefix x86-64 9%: old\nsum x86-64 9%: new\nnot a waiver\n", tree, base);
    assert.deepEqual(run.waivers.map((w) => [w.kernel, w.record]), [["sum", "perf/waivers/new.md"]]);
    assert.equal(run.refused.length, 2);
    assert.match(run.refused[0], /not a waiver` is no waiver/);
    assert.match(run.refused[1], /prefix x86-64 9\.0%` has no record/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the report prints each waiver applied, each not needed and each refused", () => {
  const trailers = readWaivers("prefix x86-64 9%: the register allocator\nsum x86-64 2%: unneeded\n");
  const { waivers, refused } = pairWaivers(trailers.waivers, [
    { file: "perf/waivers/prefix-moves.md", text: record() },
    { file: "perf/waivers/sum-unneeded.md", text: record({ kernel: "sum", limit: "2%" }) },
  ]);
  assert.deepEqual(refused, []);
  const waiver = waiverOf(waivers, "prefix", "x64");
  const results = {
    machine: { arch: "x64", cpu: "test", cores: 1, os: "linux" },
    toolchains: [],
    perf: { available: false, events: {}, paranoid: "-1" },
    rounds: 1,
    tolerances: { time: TIME_TOLERANCE, instructions: INSTRUCTION_TOLERANCE },
    requireInstructions: false,
    kernels: [
      {
        name: "prefix",
        n: 1,
        checksum: "1",
        results: { mente: measured(100e6, 1e9 * 1.083, "b"), "mente-base": measured(100e6, 1e9, "a") },
        gap: null,
        gate: gate(measured(100e6, 1e9, "a"), measured(100e6, 1e9 * 1.083, "b"), {}, { waiver }),
      },
    ],
    unusedWaivers: [waiverOf(waivers, "sum", "x64")],
    refusedWaivers: ["`Kernel-Slower: bad` is no waiver (its form)"],
  };
  const lines = waiverLines(results);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Waived \(Kernel-Slower\): prefix: instructions 8\.3% above the base's, within the waiver's 9\.0% on x86-64, perf\/waivers\/prefix-moves\.md: the register allocator\.$/);
  assert.match(lines[1], /^Not needed here \(Kernel-Slower\): sum on x86-64 up to 2\.0%, perf\/waivers\/sum-unneeded\.md: unneeded\.$/);
  assert.match(lines[2], /^Refused: /);
  for (const line of lines) assert.ok(report(results).includes(line), line);
});

test("the gate judges time alone where perf counts no instructions", () => {
  const v = gate(measured(100e6, undefined, "a"), measured(101e6, undefined, "b"));
  assert.equal(v.pass, true);
  assert.equal(v.instructionRatio, null);
});

test("the gate always passes identical executables, and still reports their ratio", () => {
  const v = gate(measured(100e6, 1e9, "same"), measured(150e6, 1e9, "same"));
  assert.equal(v.pass, true);
  assert.equal(v.identical, true);
  assert.equal(v.timeRatio, 1.5);
});

test("the gap is Mente's median over the fastest of C, C++ and Rust", () => {
  const g = gap({
    mente: measured(300e6),
    c: measured(120e6),
    cpp: measured(100e6),
    rust: measured(150e6),
    "rust-checked": measured(50e6),
  });
  assert.equal(g.ratio, 3);
  assert.equal(g.fastest, "cpp");
});

test("every kernel exists in Mente, C, C++ and Rust", () => {
  for (const k of KERNELS) {
    for (const ext of ["mn", "c", "cpp", "rs"]) {
      assert.ok(fs.existsSync(path.join(HERE, "kernels", `${k.name}.${ext}`)), `${k.name}.${ext}`);
    }
  }
  const files = fs.readdirSync(path.join(HERE, "kernels"));
  for (const f of files) {
    const name = f.replace(/\.[^.]+$/, "");
    assert.ok(KERNELS.some((k) => k.name === name), `${f} belongs to no kernel in KERNELS`);
  }
});
