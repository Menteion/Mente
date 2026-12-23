---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The test of `E0227`, whose one call names its arguments in the order of the parameters.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

`E0227`'s fix to pass a call's arguments by position deleted their names and kept the order they
were written in, though it said "in the order of the parameters". `sub(b: 1, a: 5)` became
`sub(1, 5)`, which passes `mn check` and gives -4 where 4 was meant. Writing the arguments in the
parameters' order would change the order they are evaluated in, so the fix is now offered only
where the two orders are one.
