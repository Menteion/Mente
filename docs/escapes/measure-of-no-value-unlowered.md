---
date: 2026-12-13
fixed-by: https://github.com/Menteion/Mente/pull/272
area: MIR
missed-by: The conformance suite, which held no contract clause that reaches todo or unreachable, though the design of pull request 272 promised one; and the lowering of a loop's measure, which took every measure for an integer and refused one of no value.
guard: fn test_a_measure_of_no_value_traps_where_it_is_evaluated in mente-codegen
---

The second review of pull request 272 found a program the checker accepts, and the interpreter
runs, which the lowering refused whole, with "a measure of no value":

```text
pub fn dec(n: u8) -> u8 {
  var i: u8 = 0
  while i < n decreases todo("dec") {
    i += 1
  }
  i
}
```

A clause that reaches `todo` or `unreachable` traps where it is evaluated, on every path, as any
expression that reaches one does. The interpreter, and the lowering of an `invariant`, a
`requires` and an `ensures`, did so; the lowering of a loop's measure compared each part of it
with the measure before it, and took a part of no value for an error.

`core-calculus.md`, item 9, now states the case: nothing past the trap runs, so a measure that
gives no value is never compared. The lowering's comparison of two measures stands in a block
nothing reaches where a part of either gave no value. The conformance program
`clauses_that_reach_a_trap.mn` holds a loop's measure, a second part of one, an `invariant`, a
`requires` and an `ensures` that reach a trap, and the three paths run them alike.
