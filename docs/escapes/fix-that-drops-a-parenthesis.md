---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The test `test_suggested_fixes_repair_the_module`, whose list holds no fix of the parser and none of an expression; and the tests of each such fix, which wrote no operand in parentheses.
guard: fn test_a_fix_takes_an_expression_with_its_parentheses in mente-sema
---

A node's span leaves out the parentheses written around it, and the fixes that quote, replace or
write before an expression took the span. `(a + b) as i64` became `(a + b` (`E0126`),
`!(a and b)` became `not a and b)` (`E0124`), and `a < (b + c) < d` was split into comparisons that
do not parse (`E0113`). `E0214`, `E0217`, `E0226`, `E0231`, `E0232` and `E0233` had the same slip,
as had the `guard` of an expression body or an arm, and an arm whose assignment `(x) = 1` becomes a
block. Some had a search of the text for the closing parenthesis, each its own.

The parser now keeps each expression's written extent, its parentheses included, in
`Expr.written`, every such fix reads it, and the searches are gone.

The first form of that change broke one fix that was right: the suffix `E0233` gives a literal took
its text from the written extent and its span from the bare one, so `(300)` became `((300)_u16)`,
which does not parse. The review of the pull request found it. The suffix goes inside the
parentheses, so both now come from the bare literal, and
`test_every_fix_keeps_what_the_program_means` holds the literal in parentheses alone, under a
minus and in a branch.
