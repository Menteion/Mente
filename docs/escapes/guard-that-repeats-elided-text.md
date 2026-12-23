---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: Tier 1
missed-by: The tests of a `guard`'s text, whose arguments and bounds each stand on one line.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

A `guard` that states a `requires` clause puts each argument's text in the place of its parameter. A
text of several lines is shortened for the message, and the `guard` took the shortened one:
`guard n < (if c { ... }).len` does not parse. The check that a repeated text can be repeated looked
at the checked value alone, and not at the other arguments or a bound.

Every text a `guard` repeats is now recorded where it is written, with what it reads, and the
`guard` is offered only where each can be repeated. The length of an array is written as its number,
and repeats nothing.
