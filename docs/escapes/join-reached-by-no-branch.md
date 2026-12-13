---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/272
area: MIR
missed-by: The program generator, which wrote no value whose every branch or element leaves in an operand, by a typed value or by literals alone, so no generated program held one; and the lowering, which decided by the type alone whether a value is given, with nothing to check it against the checker, which decides by whether control reaches its end. mn fuzz met it on 2026-12-07 and 2026-12-09, and its red nights went unread.
guard: fn test_values_that_leave_in_an_operand_are_generated in mente-cli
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

It is the same class as [`every-branch-leaves-unlowered`](every-branch-leaves-unlowered.md), and
as the review of pull request 189: a reader that took the type of a value for whether it is
given. The first fix, ending an `if` where no branch reaches its join, closed this instance only.
The review of pull request 272 found the lowering still refusing well-typed values that never
end, an `if`, a `match` or an array literal over literals, such as
`val y: u8 = if c { 0 + todo("a") } else { 1 - todo("b") }`, with no static range for their
integers.

Whether a value is given is now one fact, `mente-sema/src/ends.rs`, which holds both halves of
item 6 and is private to the checker. Every other crate asks the checker's tables
(`Typing::gives_no_value`, `Typing::gives`, `Typing::ends`). What holds the class is a check of
agreement at the one entry of each path that computes it by running:
- the lowering's `Lower::expr` and `Lower::body` report a value that comes where the checker
  says control never does, or none where it says control does;
- so does the reference interpreter's `Machine::eval_as`, as a broken run.

The program generator's `leaving_values` writes such values in each form the review found, and
the coverage table counts each. The conformance programs
`branches_that_all_leave_in_their_operands.mn` and `values_that_leave_in_an_operand.mn` hold
them, and the three paths run them alike. A lint lists every read of the fact's words outside
`ends.rs`, as a tripwire.
