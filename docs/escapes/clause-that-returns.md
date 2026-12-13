---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/273
area: checker
missed-by: The checker's rule for contract clauses, which refused a clause that changes state (E0236) but said nothing of one that leaves, and the conformance suite and the program generator, which never wrote a clause holding a block; the clauses the generator writes are comparisons. A break or a continue in a clause met E0208 only where no loop stood around the clause's own loop. mn fuzz met a return in an ensures on 2026-12-11.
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

Which statements leave a clause is defined once, in `Tree::leaves` of `mente-syntax`, and the
checker refuses each clause at its first. Name resolution counts loops afresh inside a clause, so
a `break` that leaves one gets `E0237` alone, also where a loop stands around the clause's loop,
which `E0208` never caught. A conformance program holds each leave in each kind of clause, one
holds the traps and a leave of a loop inside a clause, which stay, and the input `mn fuzz` met is
a regression of `tests/fuzz`.
