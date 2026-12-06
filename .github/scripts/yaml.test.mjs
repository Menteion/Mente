// The YAML reader the workflow policy test reads the workflows with (lib/yaml.mjs): `npm run test:ci`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYaml } from "./lib/yaml.mjs";

test("mappings, sequences and scalars read as YAML reads them", () => {
  const doc = parseYaml(`# a comment
name: CI
on:
  pull_request:
    types: [opened, edited]
  merge_group:
permissions:
  contents: read
jobs:
  a:
    name: Rust (\${{ matrix.name }})
    strategy:
      matrix:
        include:
          - name: x86-64 Linux # trailing comment
            os: ubuntu-24.04
          - name: 'it''s'
            os: windows-2025
    steps:
      - uses: actions/checkout@0123 # v7
        with:
          fetch-depth: 0
          persist-credentials: false
      - run: |
          echo "a #not a comment"
          # a line of the script

          tail
      - run: >-
          node x
          --flag
      - name: "quoted: with colon"
        if: \${{ !cancelled() }}
        run: echo "x" # comment
list:
- one
- two
`);
  assert.equal(doc.name, "CI");
  assert.deepEqual(doc.on, { pull_request: { types: ["opened", "edited"] }, merge_group: null });
  assert.deepEqual(doc.jobs.a.strategy.matrix.include, [
    { name: "x86-64 Linux", os: "ubuntu-24.04" },
    { name: "it's", os: "windows-2025" },
  ]);
  const [checkout, script, folded, last] = doc.jobs.a.steps;
  assert.deepEqual(checkout, { uses: "actions/checkout@0123", with: { "fetch-depth": 0, "persist-credentials": false } });
  assert.equal(script.run, 'echo "a #not a comment"\n# a line of the script\n\ntail\n');
  assert.equal(folded.run, "node x --flag");
  assert.deepEqual(last, { name: "quoted: with colon", if: "${{ !cancelled() }}", run: 'echo "x"' });
  assert.deepEqual(doc.list, ["one", "two"]);
});

test("what the subset leaves out is refused, not misread", () => {
  for (const bad of [
    "a: {b: 1}\n",
    "a: &x 1\n",
    "a: *x\n",
    "a: plain\n  continued\n",
    "a: 1\na: 2\n",
    "a:\n\tb: 1\n",
    "a: 'open\n",
    "a: 1\n---\nb: 2\n",
    "a:\n  - x\n   - y\n",
    '"continue-on\\u002derror": true\n',
    '"i\\x66": "false"\n',
    'a: "\\u0041"\n',
    'a: "\\x41"\n',
    "a:\n  - \"i\\u0066\": x\n",
  ]) {
    assert.throws(() => parseYaml(bad), /line \d+/, JSON.stringify(bad));
  }
});

test("a character GitHub's reader could break a line at, or any other outside printable ASCII, is refused", () => {
  // The fourth review of PR 137: NEL (U+0085) in a comment hid a step from this reader and from
  // every pin, while GitHub's reader broke the line there and read the step.
  for (const c of [0x85, 0x2028, 0x2029, 0xa0, 0x200e, 0xfeff, 0x0d, 0x0b, 0x0c, 0x7f, 0x1b]) {
    const ch = String.fromCharCode(c);
    assert.throws(() => parseYaml(`a: 1\n# x${ch}b: 2\n`), /line 2: a character outside printable ASCII/, `U+${c.toString(16)}`);
  }
  assert.deepEqual(parseYaml("a: 1\r\nb: 2\r\n"), { a: 1, b: 2 });
});

test("block and plain scalars are read by YAML's grammar, or refused", () => {
  // The T3 bug hunt of 19bfe68b. A tab past a block scalar's indentation is its text.
  assert.deepEqual(parseYaml("run: |\n  if true; then\n  \techo x\n  fi\n"), { run: "if true; then\n\techo x\nfi\n" });
  // A plain scalar may hold a colon, a hyphen or a question mark that starts nothing.
  assert.deepEqual(parseYaml("a: -1\nb: x:y\nc: https://x/y\nd: ?x\ne: x # c: d\nf: [x, y:z, -1]\n"), { a: -1, b: "x:y", c: "https://x/y", d: "?x", e: "x", f: ["x", "y:z", -1] });
  for (const bad of [
    // A tab within a block scalar's indentation.
    "run: |\n\tx\n",
    "run: |\n  \tx\n",
    "a:\n  run: |\n    x\n\tb: 1\n",
    // A folded scalar with a more indented line, whose breaks folding keeps.
    "run: >\n  # note\n    cargo t\n",
    "run: >-\n  a\n  \tb\n",
    // A mapping, a sequence or an indicator where a plain scalar stands.
    "steps:\n  - run : echo x\n",
    "steps:\n  - uses : someone/action@main\n",
    "a:\n  - - x\n",
    "b: [push, pull_request_target: x]\n",
    "b: [push, pull_request_target:]\n",
    "a: b: c\n",
    "a: x:\n",
    "a: - x\n",
    "a: -\n",
    "a: ? x\n",
    "a: |2\n  x\n",
    "a: @x\n",
    "a: `x\n",
    "a: %x\n",
    "a: ,x\n",
    "a:\n  - |x\n",
    // An empty item, or a comment, in a flow sequence.
    "a: [x, ]\n",
    "a: [x,, y]\n",
    "a: [x #c]\n",
  ]) {
    assert.throws(() => parseYaml(bad), /line \d+/, JSON.stringify(bad));
  }
});

test("every key is a data property of its mapping, whatever its name", () => {
  // The review of 5c01344f: `__proto__` set the mapping's prototype, so the key, its value and a
  // second one of it vanished.
  const doc = parseYaml("jobs:\n  __proto__:\n    a: 1\n  ok:\n    b: 2\n");
  assert.deepEqual(Object.keys(doc.jobs), ["__proto__", "ok"]);
  assert.ok(Object.hasOwn(doc.jobs, "__proto__"));
  assert.deepEqual(doc.jobs.__proto__, { a: 1 });
  assert.equal(Object.getPrototypeOf(doc.jobs), Object.prototype);
  assert.deepEqual(Object.entries(parseYaml("env:\n  __proto__: x\n  constructor: y\n").env), [["__proto__", "x"], ["constructor", "y"]]);
  assert.deepEqual(parseYaml("- __proto__: x\n")[0].__proto__, "x");
  assert.throws(() => parseYaml("jobs:\n  __proto__: 1\n  __proto__: 2\n"), /the key __proto__ twice/);
});

test("plain scalars take the values GitHub's core schema gives them, or are refused", () => {
  // The review of 5c01344f: `True`, `NULL` and `+1` came back as strings GitHub reads as a
  // boolean, null and a number, and `1.50` reached the runner as `1.5`.
  for (const [plain, want] of [
    ["null", null], ["Null", null], ["NULL", null], ["~", null],
    ["true", true], ["True", true], ["TRUE", true],
    ["false", false], ["False", false], ["FALSE", false],
    ["0", 0], ["+0", 0], ["-1", -1], ["+1", 1], ["007", 7], ["999999999999999", 999999999999999], ["-999999999999999", -999999999999999],
    // YAML 1.1's words and spellings are strings in the core schema, for GitHub too.
    ["on", "on"], ["yes", "yes"], ["No", "No"], ["y", "y"], ["1_000", "1_000"], ["nUll", "nUll"], ["tRue", "tRue"], ["1.2.3", "1.2.3"], ["0x", "0x"], ["v1.5", "v1.5"],
  ]) {
    assert.deepEqual(parseYaml(`a: ${plain}\n`), { a: want }, plain);
  }
  for (const plain of ["0x1F", "0xFFFFFFFF", "0o17", "1.5", "1.50", "-1.5", "+1.5", ".5", "1.", "1e3", "1E-3", "-2e+5", ".inf", "-.Inf", "+.INF", ".nan", ".NaN", ".NAN", "9007199254740993", "-99999999999999999999",
    // The review of 3e7255b7: GitHub writes these as "1E+15", "1.23456789012346E+15" and "-0".
    "1000000000000000", "-1000000000000000", "1234567890123456", "9007199254740991", "-0", "-00"]) {
    assert.throws(() => parseYaml(`a: ${plain}\n`), /line 1/, plain);
  }
});

test("a plain key is accepted only where GitHub reads it as the string written", () => {
  // The review of 3e7255b7: GitHub types a key by the core schema, then makes it a string, so
  // `0x10:` is "16" there and `16:` beside it a duplicate.
  assert.deepEqual(parseYaml("on: push\nyes: 1\n1_0: 2\nv1: 3\n"), { on: "push", yes: 1, "1_0": 2, v1: 3 });
  for (const bad of ["16: a\n0x10: b\n", "7: a\n007: b\n", "0x10: a\n", "007: a\n", "1: a\n", "True: a\n", "true: a\n", "null: a\n", "NULL: a\n", "1e3: a\n", "1.5: a\n", "jobs:\n  1: a\n"]) {
    assert.throws(() => parseYaml(bad), /line \d+/, JSON.stringify(bad));
  }
});

test("whitespace a block scalar or a blank line holds is read as YAML reads it, or refused", () => {
  // Spaces no wider than the indentation are an empty line.
  assert.deepEqual(parseYaml("a: |\n  x\n  \n\n  y\n"), { a: "x\n\n\ny\n" });
  assert.deepEqual(parseYaml("a: |\n\n  x\n"), { a: "\nx\n" });
  // A leading empty line exactly as wide as the first line of text is an empty line.
  assert.deepEqual(parseYaml("a: |\n  \n  x\n"), { a: "\nx\n" });
  assert.deepEqual(parseYaml("a: >-\n  x\n\n  y\nb: 1\n"), { a: "x\ny", b: 1 });
  for (const bad of [
    // The review of 5c01344f, L2: forms the reader does not build, and two GitHub's reader refuses.
    "a: |+\n  x\n\n\nb: 1\n",
    "a: >+\n  x\n",
    "a: >\n\n  x\n",
    "a: >\n  a\n     \n  b\n",
    "a: |\n  a\n     \n  b\n",
    "a: |\n  x\n \t\n  y\n",
    "a: |\n      \n  x\n",
    // L1: a tab on a blank line or before a comment, wherever it stands.
    "a:\n  run: |\n    x\n\t# c\nb: 1\n",
    "a:\n  run: x\n\t# c\nb: 1\n",
    "a: 1\n\t# c\nb: 2\n",
    "a: 1\n \t\nb: 2\n",
  ]) {
    assert.throws(() => parseYaml(bad), /line \d+/, JSON.stringify(bad));
  }
});

test("a quoted key and a quote in a flow sequence are refused, so that no key or item reads two ways", () => {
  // The final review of 849d3db2. A quote opens a quoted scalar only at the start of a flow item, so
  // YAML reads `[a's, x86-64 Linux]` as two items; a reader that took every quote for an opening one
  // read one, and a matrix leg GitHub names as a required check passed. A quoted key holding `${{ }}`
  // is an expression to GitHub and a string to a reader, and set NODE_OPTIONS past every rule. No
  // workflow needs either form, so both are refused wherever they stand.
  for (const text of ["v: [a's, x86-64 Linux]\n", "on: [push, x's, pull_request_target]\n", 'v: [a, "b"]\n', "v: ['a', b]\n", 'v: [a"b, c]\n']) {
    assert.throws(() => parseYaml(text), /a quote in a flow sequence/, text);
  }
  for (const text of [
    'env:\n  "${{ insert }}": x\n',
    "env:\n  \"${{ format('NODE_{0}','OPTIONS') }}\": x\n",
    "'k': v\n",
    '"if": x\n',
    '"a:b": x\n',
    'steps:\n  - "${{ x }}": y\n',
    "steps:\n  - run: x\n    'if': y\n",
  ]) {
    assert.throws(() => parseYaml(text), /a quoted key/, text);
  }
  // The plain forms beside them still read, and a quoted value is no key.
  assert.deepEqual(parseYaml("v: [a, x86-64 Linux]\nk: 'v'\nenv:\n  NODE: \"${{ x }}\"\n"), { v: ["a", "x86-64 Linux"], k: "v", env: { NODE: "${{ x }}" } });
  // A key that is not plain, quoted or not, is refused as well.
  for (const text of ["${{ x }}: y\n", "? k\n: v\n", '"k" : v\n']) assert.throws(() => parseYaml(text), /not a key and a value|unterminated/, text);
});
