---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/229
area: Tier 1
missed-by: The unit tests of division, which held a divisor that touches zero and one that crosses it, and held `x / 0` only to check without a crash, never narrowing its quotient; and the program generator, which steered around the bound instead of reaching it (`Gen::int_scrutinee` wrote no `match` over a division by a divisor it knew to be zero), so that only a zero divisor Tier 1 knew of and the generator did not could find it.
guard: fn test_an_operation_that_always_traps_is_an_error in mente-sema
---

The nightly of 2026-11-22 (run 45108429795, seed 124678361) met a program refused with `E0502`. Its routed function `r4` ends with a `match` on `v2 / v2 / c5`, where `c5` is the counter of a loop whose condition holds `true and false`, so 0 after it. Tier 1 bounded a quotient by a divisor that is zero alone as one by a divisor of both signs, between the dividend's greatest magnitude and its negation, and reported that the quotient may lie outside the scrutinee's type. Such a division traps wherever it runs, and its quotient has no value; the spec named a divisor that touches zero and one that crosses it, and left this one unstated. The generator kept the counter as 0 to 1 after the loop, where Tier 1 knew 0.

Reading A of `typed-operations-that-always-trap` (Norman, 2026-11-28) removes the gap at the root: a division or a remainder by a divisor Tier 1 proves is 0, a shift past its width and an index past its array are `E0508`, and a divisor that is zero alone gives a quotient and a remainder of no value. The generator follows a loop whose condition is false on entry, so the counter keeps its start. Its rule that steered around the bound goes with the gap.

The class is held where the generator and Tier 1 part over a value: every operation Tier 1 refuses is a claim the reference interpreter checks on runs that share nothing with Tier 1, the function is written again under a bar of its own, its claims no run reaches have a bar of their own, and each run-time trap of an operation has a floor of programs that reach it, so that a generator that stopped writing operands Tier 1 cannot prove is seen.
