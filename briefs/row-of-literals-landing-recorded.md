---
id: row-of-literals-landing-recorded
status: deferred
trigger: once item 4's sentence on a row of literals alone is on main
type: defect
affectedFiles: [spec/core-calculus.md, spec/diagnostics.md, compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/tier1/**, compiler/mente-cli/src/mir_run/generate.rs, compiler/mente-cli/src/mir_run/differential.rs, compiler/mente-cli/tests/golden/diagnostics.txt, compiler/mente-cli/tests/golden/work.txt, conformance/core-calculus/**, briefs/row-of-literals-landing-recorded.md, briefs/archive/row-of-literals-landing-recorded.md]
protectedFiles: [CLAUDE.md, .github/**]
---

# Refuse a row of literals that never fits, wherever its literal stands

## Intent

A row of literals alone takes the type of the rows beside it, and every path narrows it into that type once the row is built (`core-calculus.md`, item 4). Tier 1 judges that narrowing only where the literal is built in its place. That needs a place of the literal's own type, which takes the value as soon as it is evaluated: `val a: [3][2]i8 = [[v, 0], [151, 2], [3, 1]]`, with `v: i8`, is `E0508` at 151, and so is the same literal in a binding that states no type, an assignment, an element store, a struct's or a variant's field and a result, and nested in a literal built in its place. Everywhere else it records nothing for the row, so `mn check` passes a program whose every run traps. Each of these was run on 2026-12-25:

- a literal no place takes: discarded, as in `_ = [[v, 0], [151, 2]]`, asked for its `.len`, indexed, or repeated in a discarded literal;
- an argument, of the literal's own type or a wider one, since a call narrows its arguments only once the last is evaluated;
- the value of a branch of an `if`, though the place around it has the literal's own type;
- a place of a wider type, such as `val a: [3][2]i16`: a binding, an assignment, an element store, a field and a result.

When this round is done, each of those is `E0508` too.

It is a missed refusal and no unsoundness: the lowering keeps a check that no obligation names, so each of those programs traps where item 4 says.

## Reproduction

`mn check` passes this function, and every call of it traps on 151, on the interpreter, on MIR and as native code:

```text
pub fn indexed(v: i8) -> i32 {
  _ = [[v, 0], [151, 2]]
  0
}
```

With the literal bound in its place, `val a: [2][2]i8 = [[v, 0], [151, 2]]`, the same row is `E0508`.

## Where the record is made

`built_elements` in `compiler/mente-sema/src/tier1.rs` keeps a nested literal apart as `Built::Literal` and records no landing for it. The record belongs there, straight after the row is built and before the next row is evaluated, as the paths narrow it, and never in `land_built`, which runs after every row. An operand of a later row that leaves empties the state, and an empty state proves whatever follows it; a record made after such a row would so be proven, and the lowering would erase a check that a run needs. Each of these two traps on 151 today, on every path, and must go on doing so:

```text
pub fn wider(v: i8[0..=1], q: bool) -> i32 {
  val a: [3][2]i16 = [[v, 0], [if q { 151 } else { 3 }, 2], [0 + todo("t"), 1]]
  _ = a
  0
}

pub fn discarded(v: i8[0..=1], q: bool) -> i32 {
  _ = [[v, 0], [if q { 151 } else { 3 }, 2], [v + todo("t"), 1]]
  0
}
```

A call before the check that never returns, because its callee loops for ever, was not tried as a third way to an empty state: the program written for it was refused with `E0218`. Write one that checks, or say why none can.

A third is judged today, and rightly, since its literal is built in its place. It must stay as it is, trapping on 300 where `q` holds, with no proof that erases the check:

```text
pub fn in_place(k: u8, q: bool) -> i32 {
  val a: [3][2]u8 = [[k, 0], [if q { 300 } else { 3 }, 2], [0 + todo("t"), 1]]
  _ = a
  0
}
```

It is a row of `test_what_stands_before_an_operand_that_leaves_is_narrowed_on_every_path`, which must stay green. That row fails where `eval_into` records a row of a literal built in its place after the literal's last element.

## Negative Scope

- No change to a check any path performs, or to its identity.
- The other case of `briefs/array-literal-landing-one-definition.md`, elements of different integer types that a standard type holds, stays there.

## Invariants

- [ ] No check is erased that a run can fail: the identity tests in `compiler/mente-cli/src/identity.rs` and the independent encoding's site test pass.
- [ ] The three execution paths narrow a row where they do today, once it is built and before the next row.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] A conformance program for each place above, seen to pass `mn check` today and refused with `E0508` after.
- [ ] The two programs above are tests, seen to fail where the record is made in `land_built`.
- [ ] The rule of `leaving_values` that writes such a row draws no literal that never fits, so that its programs still check.
