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

A value of literals alone is now written as the number it is, with a type of its own where some
integer type does not hold the number. Where the literals have no one value, or none that is known
before the program runs, as in `(if c { ~1 } else { ~2 }) % 5 + 4`, the `guard` would still repeat
them beside a name: the first mend left that out, and its review found it. The type of an expression
says whether its literals alone gave it, so no `guard` repeats one of that type, in a value, a bound
or an argument, and the message says to bind the value to a `val` first.
