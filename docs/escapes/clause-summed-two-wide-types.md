---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/288
area: generator
missed-by: The generator's own tests, which held its model of the types arithmetic may join (`Gen::combined`) and not the sums it writes elsewhere. Pull request 282 made the checker refuse an `i128` added to a `u128` and taught `combined` so, while a `requires` of two parameters and the guard a call states for one each wrote their sum without asking; the seeds its own runs checked held no such clause.
guard: fn test_no_clause_or_guard_adds_an_i128_to_a_u128 in mente-cli
---

A run of the generated programs dispatched on 2026-12-22 (run 51187739573) generated and checked
4000 further seeds and found two whose program the checker refused: `requires p2 + p1 <= 0` of an
`i128` and a `u128` parameter (seed 1099515229379), and `requires p1 + p0 <= 4` of a `u128` and an
`i128` one (seed 1099515230039). The checker is right: no type holds both operands, and `E0222`
refuses their sum (`core-calculus.md`, item 4). Nothing but a narrowing or an operation that
always traps (`E0508`) may refuse a generated program, so the run failed, though every program it
ran gave the same results on the three paths.

The rule had four writers in the generator and two of them knew it, each in its own words.
`Cls::adds_to` now states it once, and the arithmetic of a body, a compound assignment, the sum of a
`requires` and the guard before a call all ask it.
The guard's sum, of an `i128` name and a `u128` one passed to two related parameters, was found by
reading for the class and had been met by no run.
