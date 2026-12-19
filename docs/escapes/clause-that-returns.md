---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/273
area: checker
missed-by: The checker's rule for contract clauses, which refused a clause that changes state (E0236) but said nothing of one that leaves, and the conformance suite and the program generator, which never wrote control flow inside a clause; the generator writes clauses that hold an if, a match or a val from fixed templates (Gen::holding), never from its statement rules. Which loop a break or a continue targets was decided in four places (name resolution, the interpreter, the lowering, and later Tree::leaves), so a break in a clause met E0208 only where no loop stood around the clause's own loop. mn fuzz met a return in an ensures on 2026-12-11.
guard: fn test_a_clause_that_leaves_is_e0237 in mente-sema
---

# A contract clause that returns

`mn fuzz` met, on 2026-12-11, a function marked `@checked` whose `ensures` returned from inside
the clause: `ensures (if b { return 10 } else { true })`. The checker accepted it, since a
`return` has no type to clash with. Nothing after the checker was built for it. Lowering the
`ensures` at each return met the clause's own `return`, lowered the `ensures` again and recursed
until the stack ran out; lowering a `requires` that returns stopped with an internal error
("returns with the count open"); and the reference interpreter reported a broken state.

The language had no answer for what such a clause means: under `@checked` the program would
return from inside its own postcondition where the clause runs, and not where a proof erases it.
Norman decided on 2026-12-12 that a clause leaves only by a trap
([`clauses-leave-nothing`](../design-review.md#clauses-leave-nothing)): a `return`, and a `break`
or a `continue` of a loop outside the clause, inside a `requires`, an `ensures`, an `invariant` or
a `decreases`, is `E0237`, whose message says why and how to state the intent as a `bool`.
`todo` and `unreachable`, which trap, stay.

What leaves is defined once, in `mente-syntax`: every kind of expression and statement says what
it does with control (`Control`, with no wildcard, so that a kind added later, such as the error
union's `raise` and `!`, says whether it leaves before it compiles), and the loop each `break` and
`continue` targets is one table (`Tree::loop_targets`), which name resolution (`E0208`), the
checker (`E0237`), the reference interpreter and the lowering all read: the interpreter reports a
jump that reaches a loop it does not target as a broken run, and the lowering jumps to the loop
the table names. `Tree::leaves` reads both, and the checker refuses each clause at its first
leave, once for clauses nested. A `break` that leaves a clause gets `E0237` alone, also where a
loop stands around the clause's loop, which `E0208` never caught. The coverage table counts a
clause that leaves, which no generated program may hold. A conformance program holds each leave in each kind of clause, one
holds the traps and a leave of a loop inside a clause, which stay, and the input `mn fuzz` met is
a regression of `tests/fuzz`.
