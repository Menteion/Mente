---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: Tier 1
missed-by: The test of the operations that always trap, which applied the suggestion only over operands that do nothing but compute.
guard: fn test_an_operation_that_always_traps_is_an_error in mente-sema
---

`E0508` offers `unreachable` in the place of an operation that Tier 1 proves always traps. The
operation goes with its operands, and one of them may never reach the trap:
`(if x > 3 { return 1 } else { x }) / 0` gives 1 for an `x` of 4, and trapped once the fix had
replaced it. A call that writes, or that may never end, was dropped alike.

A first mend asked only what goes, and not what a run does between it and the check. In
`xs[9] = if c { return 1 } else { 0 }` the index is checked after the value, so `unreachable` in its
place trapped where `f(true)` had given 1; the review of the pull request found it.

The fix is now offered only where `guard::between`, the walk each `guard` asks too, finds that
nothing from the operand that goes to the check writes, leaves or may never end.
