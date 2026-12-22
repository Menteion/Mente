---
id: checked-negation-followups
status: deferred
trigger: when the pull request that defines which operations are checked at their operator merges
type: defect
affectedFiles: [compiler/mente-sema/src/check.rs, compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/literals.rs, compiler/mente-cli/tests/golden/diagnostics.txt, conformance/core-calculus/**, briefs/checked-negation-followups.md, briefs/archive/checked-negation-followups.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
---

# Mend the diagnostics around a negation that the operand fix left as they were

## Reproduction

Measured at the head of the pull request recorded in [`negation-operand-cast-by-its-type`](../docs/escapes/negation-operand-cast-by-its-type.md), with `node tools/mn.mjs check` and `node tools/mn.mjs run` on the interpreter, `--mir` and `--native`. Each is the same on `main` before that pull request.

- **`E0222`'s suggested fix binds a literal to a type that does not hold it.** For `pub fn f() -> i128 = -(170141183460469231731687303715884105729)`, the literal past `i128`'s largest, `E0222` suggests "bind `170141183460469231731687303715884105729` to `wide: i128` first", which `i128` cannot hold.
- **`E0504`'s wording for a `requires` that holds the negation.** With `pub fn rl(x: u64, q: i64[3..6]) -> i128 requires -(170141183460469231731687303715884105727 - x + q) < 0 = 1` and a caller `pub fn c(x: u64, q: i64[3..6]) -> i128 = rl(x, q)`, `E0504` says Tier 1 "cannot rule out `x = 0, q = 3`, which violates" the clause. At that valuation the negation's operand is past `i128`'s largest, so the clause traps rather than being false, and the suggested guard repeats the same negation, so it traps where the clause did.
- **A negation of literals alone beside a `u128`.** `literals::trap` says a negation of literals alone never traps, while item 4 of `spec/core-calculus.md` says an operation over literals that traps in the type its literals take is `E0234`. `pub fn f(w: u128) -> u128 = -(5) * w` passes `mn check`, gives 0 for `w = 0` on all three paths, and traps only at the product for a non-zero `w`; `val z: u128 = -(5)` is `E0508` at its narrowing. So the negation is exact, as reading (a) of item 4 says, but no program pins it.

## Intent

The pull request that made a checked operation take its operands at their exact values, on every path, left these three for this round: its design review found them outside the class it closed. When this round is done:

- `E0222`'s fix names a binding only into a type that holds the value it binds, and suggests none where no type does;
- `E0504` says the clause may trap at the valuation where it does, and the guard it suggests does not trap there, or none is suggested;
- one conformance program pins `-(5)` beside a `u128` as exact, so that a reader who expects `E0234` there finds the answer.

## Negative Scope

- No change to which operations are checked at their operator, or to the types they are checked against.
- No change to the verdicts of Tier 1: only the text of a diagnostic and its suggested fix.

## Invariants

- [ ] The conformance programs of item 4 pass on every path.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] A conformance program holds the literal past `i128`'s largest under a negation, and its expected diagnostic names no binding into a type that cannot hold the literal.
- [ ] A conformance program holds a call of a function whose `requires` traps at the valuation Tier 1 names, and its expected diagnostic neither calls the valuation a violation nor suggests a guard that traps there.
- [ ] A conformance program pins `-(5)` beside a `u128` as exact, on all three paths.
