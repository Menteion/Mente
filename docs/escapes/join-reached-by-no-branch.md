---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/272
area: MIR
missed-by: The tests of lowering held an if or a match of no type, whose branches all leave by the type rule, and the generated programs, which are well typed in every part, never hold code that no path reaches and that gives another type than the function's result; mn fuzz met it on 2026-12-07 and 2026-12-09, and its red nights went unread.
guard: fn test_branches_that_all_leave_in_their_operands_lower_to_no_value in mente-codegen
---

The nightly `mn fuzz` of 2026-12-07 (run 47724934911), and again of 2026-12-09, found a program
the checker accepts and lowering refuses with "block 3 returns the wrong type":

```text
fn d(c: bool) -> u8 {
  val y = if c { todo("") } else { not todo("") }
  y
}
```

The `else` branch leaves only in an operand, so by `core-calculus.md`, item 6, it gives its
operation's type, `bool`, and so does the `if`. But both branches trap where they run. So no path
reaches `y`, and the checker does not hold `y` to the result type. Lowering ended an `if` or a
`match` only when its type said that it gives no value. Here it kept lowering past the `if` into
the block where the branches meet, which no branch reaches, and returned a `bool` from a function
of `u8`.

Lowering now ends an `if` or a `match` when no branch jumps to the block where the branches meet.
That is the fact itself, and the type of the `if` only approximates it. The conformance program
`branches_that_all_leave_in_their_operands.mn` holds such an `if` and such a `match`, and the
three paths run it alike.
