---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: Tier 1
missed-by: The test of the ways a `guard` leaves, which pinned the `return` as the text wanted, and ran neither the program nor the check a second time for a failed `ensures`.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

In a function without a result, the `guard` that Tier 1 prescribes left by `return`. A run the
failed check would have stopped then returned normally, and handed back `mut` parameters that were
half written: with `out = 1`, then a value outside `i64[0..=9]`, the caller read 1. After a failed
`ensures` the error stayed, now at the `return` the fix had written, and the same `guard` was
offered again inside its own `else`.

Every `guard` now leaves by `todo`, which Norman decided on 2026-12-22
([`every-fix-keeps-the-value`](../design-review.md#every-fix-keeps-the-value)): the module checks,
the run still stops, and `mn check` lists the `todo` until the author decides.
