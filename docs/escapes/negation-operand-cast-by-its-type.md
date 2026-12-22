---
date: 2026-12-19
fixed-by: https://github.com/Menteion/Mente/pull/282
area: MIR
missed-by: The per-change Generated programs check, whose fixed window of seeds (400 programs on Linux and 150 on Windows, 12 calls each) held no negation of an operand past its check type and required none; the coverage table, whose rows name constructs and not the placements of an operand a rule tells apart, so any negation met its row of unary minus; and the conformance suite, which held no negation of an operand that is no literal. The nightly reached it with 64 calls on a fresh window.
guard: fn test_every_checked_operator_takes_every_operand_placement_as_the_interpreter_does_part_3_of_5 in mente-cli
---

The Generated programs nightly of 2026-12-19 (run 50259233379, seed 31207694, function `r5`)
found the three paths apart on `-(MAX - x + q)`, for `MAX` the largest `i128`, a `u64` `x` and an
`i64` `q` refined to `[3..6]`. The operand of no 128-bit type is computed exactly, and is taken as
`i128`, the type that holds its types; its exact value reaches past `i128`'s largest. The
lowering cast the operand into `i128` before negating it and stated that it fit, which was false:
MIR failed its own verification, native code wrapped, and where the operand was exactly 2^127 the
reference interpreter gave `i128`'s smallest while native code trapped. `-(x * x + q)` returned a
positive number natively, and every route that read the negation, a comparison, a `guard`, a loop's
condition, a scrutinee, an argument and a contract, gave a wrong value or the wrong trap.

The class is the type a checked operation takes its operands at. Its first sighting was
[`compound-check-hidden-by-its-right-side`](compound-check-hidden-by-its-right-side.md), where
Tier 1 and the lowering each defined the type of an operand of mixed types. The second round,
pull request 267, of the brief now archived as `briefs/archive/operator-check-one-definition.md`,
made one definition of the type an operation is checked against, but not of which operators are
checked there nor of how each takes its operands, and the lowering's negation still cast its
operand.

`core-calculus.md` item 4 now states how a checked operation takes its operands: each keeps its
exact value and only the result is checked, as Norman confirmed on 2026-12-19, and an operation of
one operand taken as `i128` and one as `u128` is refused with `E0222`, as he decided the same day.
`types::checked::at_operator` is the one definition of which operations are checked at their
operator, against which type, and of their operands, matched with no wildcard over every operator;
Tier 1, the static ranges, the lowering, the coverage table and the generator read it. The
lowering has one function for every check at the operator, which holds each operand in the
machine type its static range gives it, and its cast states a fact only where a check or a static
range proves it.

The guards, strongest first: that structure; a test of every operator the definition checks by
every placement of an operand beside its check type, which holds MIR and native code to the
reference interpreter, in parts; the site tests of the independent encoding both ways; a row of
the coverage table per checked operator, an operand beyond its check type, which a rule of the
program generator writes under each, unary minus and the compound forms included; and the
generator's test of every pair of operand classes against the definition.

The placements test, as first written, returned each result as the type the operation is checked
against, so the return narrowed it whether or not the operator had checked it: it passed with no
check of a negation in the reference interpreter at all, as the review of the pull request showed.
Each operator now also stands where no place narrows its result into that type, and
`test_every_checked_operator_has_a_call_only_its_own_check_traps` fails for an operator that has no
call whose trap is its own check's.
