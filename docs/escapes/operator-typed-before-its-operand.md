---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/272
area: MIR
missed-by: The tests and the conformance programs of pull request 272, which closed the lowering's other cases of an operand that leaves and swept no list of the operators, so that no arm but the ones a review named was run over an operand of no type; and the program generator, which wrote such an operand only as the right side of an addition, with no row of the coverage table to say so.
guard: fn test_an_operand_of_no_type_ends_the_call_alone_under_an_operator in mente-cli
---

The nightly fuzzer found a program the checker accepts, and the interpreter runs, which the
lowering refused whole, with "`~` of integers no standard type holds together":

```text
pub fn f(k: u8) -> u8 {
  ~todo("")
}
```

By `core-calculus.md`, item 6, `todo` has any type and control never comes back from it, so the
operation over it never runs and needs no type. The lowering of `~` asked which type its operand
is worked in before it lowered the operand, and an operand of no type has no answer. The other
arms lowered their operands first, each by its own order of lines, so that nothing but that order
kept them right.

A type now holds part of the order, and the guard the rest. `operand::Given` in
`mente-codegen/src/lower.rs` is an operand that gave a value, and only the lowered value of an
operand makes one: an operand that leaves makes none, and its operation ends there. The function
that chooses the type an operation works in takes nothing but such operands. The questions it is
made of, such as an operand's range, still take any expression, so an arm that asks one of them
too early compiles, and the guard catches it. The complement, the negation, the arithmetic and bit
operators, the shifts and the compound assignments go through it; `not`, the comparisons, `and`
and `or` ask for no type.

The guard writes an operand of no type, `todo`, `unreachable` and an `if` whose branches all
leave, in every operand place of every operator, a compound assignment's value among them, and
compares the interpreter, MIR and native code on it. The places come from the coverage table's
lists of the operators, whose patterns are matched with no wildcard, so an operator added to the
language does not compile until it stands in the sweep. The program generator writes the same
places, the coverage table has a row for each, and the conformance program
`operator_over_an_operand_that_leaves.mn` and the fuzz regression `lower-complement-of-a-todo.mn`
hold the program the fuzzer found.
