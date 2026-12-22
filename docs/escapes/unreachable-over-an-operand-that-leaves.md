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

The fix is now offered only where `effects::of` finds that what goes writes nothing, cannot leave
and always ends.
