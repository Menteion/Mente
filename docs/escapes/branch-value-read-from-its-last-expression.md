---
date: 2026-12-13
fixed-by: https://github.com/Menteion/Mente/pull/272
area: checker
missed-by: The program generator, which wrote no branch whose statement leaves before its last expression, so no generated program held one; and the readers of a join in the checker, the lowering and the interpreter, each of which took a branch's last expression for its value by a walk of its own, which nothing held to the one definition of whether a value is given.
guard: fn test_values_that_leave_in_an_operand_are_generated in mente-cli
---

The second review of pull request 272 found valid programs refused, the checker counting in an
`if`'s or a `match`'s value an expression that no run reaches:

```text
pub fn ret_after(c: bool, x: u128) -> u128 {
  val y: u128 = if c { x } else {
    return 0
    -1
  }
  y
}
```

The `else` block leaves at its `return`, so by `core-calculus.md`, item 6, it gives no value,
and the `if` gives `x`'s. The checker's hull took `-1` for the branch's value and refused the
`if` with `E0222`, since no type holds a `u128` and `-1` together; a statement that leaves in an
operand, `_ = todo("a")` or `_ = 0 + todo("a")`, did the same. The checker's comparison of a
literal operand read the branches so as well, and refused
`(if c { 1 } else { return false \n 300 }) == x` for a `u8` `x` with `E0233`. The lowering's join,
the interpreter's derivation of an operator's type and the coverage table each read the
branches the same way, by a walk of their own.

It is the class of [`join-reached-by-no-branch`](join-reached-by-no-branch.md): a reader that
composed whether a branch gives a value from a piece of the fact, here its last expression,
rather than asking the one definition. Which branches of an `if` or a `match` give a value, and
which expression gives it, is now `ends::branches` alone, the one place a block's last
expression is read for its value, through `Branch::value`; it reads no type, so the checker's
own readers, which run before its types are known, ask it too. The lint that lists every reading
of the fact outside `ends.rs` now lists every read of a block's last statement, each with why it
decides no value.

The program generator's `leaving_values` writes a branch or an arm whose statement leaves before
a last expression its type cannot hold, beside one of `u128`, and as a literal operand of a
comparison. The conformance program `branch_that_leaves_before_its_last_expression.mn` holds the
review's programs, and the three paths run them alike.
