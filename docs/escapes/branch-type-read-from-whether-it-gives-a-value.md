---
date: 2026-12-19
fixed-by: https://github.com/Menteion/Mente/pull/272
area: interpreter
missed-by: The one definition of a branch, `ends::branches`, which gave only one of the two facts of item 6, whether a branch gives a value, so that each reader composed the other, which expression types the branch, for itself; the program generator's `leaving_values`, which wrote no branch of literals beside a branch that leaves in an operand under an operation that works in a type, so no generated program held one; and the conformance programs, which held only the mirror of the case, a dead literal after a statement that leaves. Four review rounds and the generated comparison passed it.
guard: fn test_each_branch_gives_and_types_what_item_6_says in mente-sema
---

The final review of pull request 272 found the reference interpreter giving another result than
MIR and native code:

```text
pub fn simple(c: bool, x: u8) -> u16 {
  val y: u16 = ~(if c { 1 } else { x + todo("a") })
  y
}

pub fn m_tail(c: bool, x: u8) -> u8 = ~(if c { 1 } else {
  _ = 0 + todo("a")
  x
})
```

By `core-calculus.md`, item 6, a branch has two facts: whether it gives a value, and which
expression types it. `x + todo("a")` leaves in an operand, so it gives no value, yet it is typed
by its last expression, a `u8`, which the other branch's literal takes (item 5): `~1` is `254`.
The checker, the lowering and so MIR and native code gave `254`; the interpreter's derivation of
an operator's type took a branch that gives no value for a branch of no type, typed the `if` by
its literals alone, and gave `-2`, which a `u16` does not hold. So did a block whose statement
leaves in an operand before its last expression, as in `m_tail`, under `~`, a shift and the bit
operations, and `200` beside an `i8`, or `255 << 1` in a `u8`, ran on where the other paths
trapped. Main agreed on all of them: the pull request's own earlier round, which gave the
interpreter's derivation the branches' values, made the difference.

It is the class of [`branch-value-read-from-its-last-expression`](branch-value-read-from-its-last-expression.md):
a reader that composed a fact of item 6 from a piece of another rather than asking the one
definition. That round gave `ends::branches` one of the two facts, the value; each reader that
needed the type then read it for itself, from the value or from the last statement. Now each
branch `ends::branches` gives holds both, `Branch::value` and `Branch::typed`, read from one
classification of what the branch gives, `Branch::gives`, whose fields are private, so that no
reader builds a branch of its own facts; the checker's join, the interpreter's derivation, the
literal table's walk, the frame's count and the coverage table read them. What a branch gives is read from its
syntax alone, as item 6 states it, never from its type: an array literal with an element that
leaves, `[todo("a")]`, leaves in an operand and is typed by itself, and an arm that names a
binding of no type gives that binding. The lint that lists every reading of the fact outside `ends.rs`
now reads a block's last statement in each spelling, `stmts.last()`, `stmts.split_last()`,
`i + 1 == stmts.len()` and `ends::last`.

One consequence reaches past the value a program gives. A branch that leaves is of no type, so the
literals of what stands dead in it take none from the other branches, and are typed by themselves;
before, they took the others' type. That moves which programs the checker refuses: `1 << 100`
after a `return`, beside a `u128`, is `E0234`, and `~256` there, beside a `u8`, no longer is. It
moves the frames of functions that hold such an expression, since a frame counts dead code by its
types (item 25), and with a frame the call at which a recursion runs out of stack. Item 6 now
states the rule, and `dead_shift_past_its_own_type.mn` and `dead_complement_of_its_own_type.mn`
hold both directions of it, with `dead_complement_after_an_operand_that_leaves.mn` for the branch
that leaves only in an operand, whose literals take the others' type still.

The program generator's `leaving_values` writes a branch of literals, at the edges of `u8` and `i8`,
beside a branch that leaves in an operand or before its last expression, under `~`, a shift and
the bit operations, as an operand and as an element of an indexed array literal, and the coverage
table counts it in its row. The conformance program
`branch_that_leaves_in_an_operand_types_its_literals.mn` holds the review's programs, with
controls under the operations whose result no type changes, and
`branch_that_leaves_before_its_last_expression.mn` holds their mirror with a live literal; the
three paths and the independent SMT encoding run them alike.
