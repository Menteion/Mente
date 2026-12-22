---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The test of chained comparisons, whose middle operands are names.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

The fix of a chained comparison (`E0113`) writes its middle operand twice. In
`a < bump(mut b) < d` that ran the call twice, on the right of an `and`, where a write is an error of
its own (`E0236`), so the fix repaired nothing. It is now offered only where the middle neither
calls, nor assigns, nor leaves.

What stands around the chain is a record of its own,
[`chain-split-under-a-not`](chain-split-under-a-not.md).
