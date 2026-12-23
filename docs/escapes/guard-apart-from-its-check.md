---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: Tier 1
missed-by: The test `test_suggested_fixes_repair_the_module`, which applies the fixes of a list written by hand, of layouts, bit fields and one signature, and no `guard`; and the tests of Tier 1, which applied a `guard` and only checked the program again, so that one which stops a right run passed.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

A `guard` that Tier 1 prescribes went before the whole statement that holds the failed check,
whether or not the statement reaches it. For `val r: bool = c and take(b) > 1`, with
`requires n > 0` on `take`, the program with `guard b > 0` passed `mn check` and trapped on
`f(false, 0)`, where `take` is never called and the value is `false`. For
`bump(mut b) + take(b)` the `guard` read `b` before `bump` wrote it, so it stopped a run that
`take` accepts and left the error standing.

A `guard` now carries where the check it states runs, and `guard::between` walks from its place
to there over the order of evaluation, which `Tree::evaluated` defines once for the checker. It is
offered only where every run that passes it reaches the check and nothing between leaves or writes
what it reads; otherwise the message says why there is none.

The first form of the walk missed when a refinement is checked. In
`val e: [2]u8[0..5] = [x, if c { return 7 } else { 1 }]` the refinement of `x` is checked once the
whole literal is in, after the element that may leave, and the `guard x < 5` offered stopped a run
that gives 7; the review of the pull request found it. `Tree::lands_with` now says once where a
refinement is checked, and every producer of a `guard` or an `unreachable` asks the one walk.

The guards, strongest first: that structure, whose matches have no wildcard; the comparison of
`Tree::evaluated` with the reference interpreter's trace, over the conformance programs and
generated ones; and the test named above, which applies every fix offered for each program, runs
what is left, and compares it with a value worked out by hand.
