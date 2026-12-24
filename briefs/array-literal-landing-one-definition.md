---
id: array-literal-landing-one-definition
status: deferred
trigger: once Norman has answered question 1 below, which item 4 of core-calculus.md then states before any path changes
type: defect
affectedFiles: [spec/core-calculus.md, compiler/mente-sema/src/types.rs, compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/wide.rs, compiler/mente-codegen/src/lower.rs, compiler/mente-interp/src/eval.rs, compiler/mente-cli/src/mir_run/generate.rs, compiler/mente-cli/src/mir_run/coverage.rs, compiler/mente-cli/tests/golden/diagnostics.txt, compiler/mente-cli/tests/golden/mir.txt, compiler/mente-cli/tests/golden/work.txt, conformance/core-calculus/**, briefs/array-literal-landing-one-definition.md, briefs/archive/array-literal-landing-one-definition.md]
protectedFiles: [CLAUDE.md, .github/**]
---

# Decide how an array literal lands its elements once, and read it on every path

## The question for Norman, first

Item 4 of `spec/core-calculus.md` says an array literal whose elements have one integer type narrows each into it as it is built, one whose elements have different integer types keeps them exact, and each nested literal applies this by itself, a row then kept "as an array that is no literal is" until the literal around it lands. Two programs show the paths and Tier 1 answering otherwise. Neither erases a check wrongly: Tier 1 records nothing there, so the lowering keeps its check, and only a diagnostic is lost. Both are the same on `main`.

1. **Elements of different integer types that a standard type holds.** In `val arr: [2]u32 = [a * a * a, y]`, of a `u8` `a` and a `u16` `y`, the interpreter, MIR and native code narrow each element into `u16`, the type that holds both, and `held(255, 0)` traps with "16581375 does not fit in u16". The spec keeps the elements exact, so the value lands in `u32` and fits. Tier 1 follows the spec. The same where an element leaves: in `_ = [a * a * a, y, if q { return 1 } else { return 2 }]` the spec keeps the first two exact, so the function returns, and every path traps on 16581375 before the last element is evaluated, MIR and native code since pull request 303 and the interpreter before it. **Recommendation: keep the spec**, and change the three paths to keep the elements exact: a narrowing into a type the program never wrote is a trap nobody can read from the source.
2. **A row of literals beside a typed row, in a place of a wider type.** Answered: Norman decided on 2026-12-25 for the paths' reading, and item 4 states it. In `val m: [2][2]u16 = [[300, 2], xs]`, of `xs: [2]u8`, the checker types the outer literal `[2][2]u8` and the row `[2]` of literals. Every path narrows the row into `u8` as the outer literal is built, and every call traps on 300. Tier 1 keeps the row exact, as an array that is no literal, finds nothing, and `mn check` passes; with the place `[2][2]u8` the same literal is `E0508`. **Recommendation: the paths' reading.** A row of literals alone takes the type the literal around it gives, as a literal takes the type of what it meets (item 5), so the outer literal, of the one integer type `u8`, narrows it as it is built; Tier 1 records that narrowing, and an always-trapping one is `E0508` whatever the place's type. The other reading, the row kept exact until the place's `u16`, would give the row a type other than the one the checker gives it. What Tier 1 then misses is a change of its own, `briefs/row-of-literals-landing-recorded.md`.

Item 4 states the answer to question 1 too, with both programs as its examples, before any path changes (`CLAUDE.md`, invariant 6).

## Reproduction

Measured by the final pass on pull request 264, at its head `b0fdb3cf`, with `mn check`, `mn view --checks` and `mn run` on the interpreter, `--mir` and `--native`:

- `module probes` with `pub fn held(a: u8, y: u16) -> u32 { val arr: [2]u32 = [a * a * a, y]  arr[0] }`: `mn check` passes and lists no check left for `held`; `held(255, 0)` traps `narrowing at 3:21: 16581375 does not fit in u16` on all three paths, and `held(40, 0)` gives 64000 on all three.
- `pub fn rows(xs: [2]u8) -> u16 { val m: [2][2]u16 = [[300, 2], xs]  m[0][0] }`: `mn dump --typed` gives the outer literal `[2][2]u8`; `mn check` passes; `rows([1, 2])` traps `300 does not fit in u8` on all three paths, and `mn dump --mir` keeps the guard. With the place `[2][2]u8`, `mn check` reports `E0508`.
- `pub fn f(x: u8[1..=5], y: u8[1..=5]) -> u8 { val a: [2]u8[1..=9] = [x, y]  a[0] }`: Tier 1 records `Refines` under each element's identity, proven; the lowering's one refinement trap carries the whole literal's identity, and stays.

## Intent

The final pass on pull request 264 traced both cases to one root: three readings of "the literal's one integer type". Tier 1 reads `own_element_type` (`Int::type_of_its_own` of the elements), the lowering narrows each element into the literal's element shape unless its leaf has no `operand_type`, and the interpreter narrows into the `holder`. When this round is done, one definition in `compiler/mente-sema/src/types.rs` says, for an array literal's type and its elements' types, what each element is narrowed into as it is built, and Tier 1, `wide.rs`, the lowering and the interpreter's checker facts read it. The interpreter still derives its own run by the independence rule; it reads the checker's facts, never the lowering.

The same root shows a lost proof. In `val a: [2]u8[1..=9] = [x, y]`, of `x, y: u8[1..=5]`, the literal lands in place, element by element: Tier 1 records each element's refinement under the element's identity, while the lowering performs one refinement check under the whole literal's identity, which no obligation names, so Tier 1's proof never erases it. It is not unsound, since the check stays. Which node performs an element's check is part of how the literal lands, so the one definition answers it too, and the lowering's check is erased where Tier 1 proves it.

A stale branch, `nested-array-rows` (three weeks old, not read here), narrowed nested rows in MIR for an earlier wording of item 4. Read it before starting, and say in the pull request what it held.

## Negative Scope

- No change to what a literal of elements of one type with a type of its own does: it narrows each into that type as it is built, on every path, as today.
- No change to the identity of any check other than an array literal's elements.

## Invariants

- [ ] Item 4 states both cases, with these programs as its examples, in a commit before the code that follows it.
- [ ] No check is erased that the run can fail: the identity tests in `compiler/mente-cli/src/identity.rs` and the independent encoding's site test pass.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] A conformance program for each case, as item 4 decides it, seen to fail on today's paths or today's Tier 1.
- [ ] A conformance program of the refined literal landing in place, whose `mn view --checks` lists no refinement check, seen to list one today.
- [ ] One definition in `types.rs`, and a test that fails when Tier 1, `wide.rs` or the lowering reads the literal's element type otherwise.
- [ ] A rule of the program generator writes literals of elements of different types, and rows of literals beside typed rows, observed on the three paths.
