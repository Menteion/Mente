---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The test of chained comparisons, which holds no chain as an operand of `not`; and no test ran a fix to compare values.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

The fix of a chained comparison (`E0113`) writes `a < b and b < c` where `a < b < c` stood, and
`and` binds looser than what it replaces. `not 0 < a < b` became `not 0 < a and a < b`, which is
`(not 0 < a) and a < b`: it passed `mn check`, and gave another value than the range test its author
wrote.

Where the chain stands under an operator that binds tighter than the `and` the fix writes, the fix
now puts the two comparisons in parentheses, `not (0 < a and a < b)`.
