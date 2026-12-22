---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: Tier 1
missed-by: The tests of a `guard`'s text, which hold no value made of literals alone beside a bound that is a name.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

A `guard` for a value entering a refined type wrote the value's text beside the bound. For
`val y: i64[0..n] = ~9 % 7 + 5` with `n` a `u8` that gave `guard ~9 % 7 + 5 < n`, where the literals
take `u8` from `n` and the value becomes 6, not 2: the `guard` passed `mn check` and stopped
`f(6)`, which is right.

A value of literals alone is now written as the number it is, with the type it has where it stands.
