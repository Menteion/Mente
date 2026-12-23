---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The tests of `E0218`, whose unused bindings all hold a value that does nothing.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

`E0218`'s fix for a binding nobody reads removed the whole statement, and with it what working the
value out does. After `val unused = bump(mut b)` went, `b` kept the value it had before the call.
A division that traps no longer did. And for a `var` that is assigned later, only the declaration
went, so that each assignment left behind named nothing.

A value that writes, may trap, may not end or may leave is now discarded, `_ = bump(mut b)`; one
that does nothing is removed as before; and where assignments would stay, no fix is offered and
the message says that they go too. What an expression does is defined once, in `effects.rs`, by a
match with no wildcard.
