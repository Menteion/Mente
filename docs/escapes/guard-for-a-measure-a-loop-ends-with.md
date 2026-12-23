---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: Tier 1
missed-by: The tests of a negative measure, whose loops all end where the measure is 0 or more, so that a `guard` of it never met a run that is right.
guard: fn test_a_guard_of_a_measure_stops_no_loop_that_ends in mente-sema
---

A loop reads its measure only where it runs a round, and the `guard` for a negative one runs where
the loop ends too. `while c decreases n { return 1 }`, then `2`, gives 2 for `f(false, -1)`, and
trapped with the `guard n >= 0` offered before the loop, as did a loop that ends with its measure
at -1 and the `guard` offered at the end of its body. Both programs passed `mn check`.

The `guard` is now offered only where Tier 1 proves, in the state the loop ends in, that the
measure is 0 or more and that nothing in it can trap, and only where the loop's condition cannot
leave. Otherwise the message says that it would stop a run that is right.
