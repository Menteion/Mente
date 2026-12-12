---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/268
area: generator
missed-by: The generated programs a pull request checks, at most 4000, in which the program generator writes a guard over a binding that a call earlier in its statement passes mut about once in thousands of programs; and no test of the generator held the guards it writes before a statement against the calls of that statement. The nightly met it on 2026-11-30 and on most nights after, and the nightly alarm's issue said so, but its comments carried only the exit code and nobody read them.
guard: fn test_no_guard_states_a_binding_an_earlier_call_of_the_statement_changes in mente-cli
---

From the nightly of 2026-11-30 (run 46416408715, seed 124725830) the generated programs met
programs Tier 1 refused with `E0502` and `E0504`: a refinement of a parameter or of a field, or a
callee's `requires`, that Tier 1 could not prove. Seed 124790432 writes

```text
guard p2 >= 2 and p2 <= 79 else { ... }
... f1(n - 1, p4, mut p2, mut p3, v1 + p1) - f0(p2) ...
```

where `f0` takes `p0: i64[2..=79]`. Tier 1 was right. Operands are evaluated left to right
(`core-calculus.md`, item 10), so `f0` reads `p2` after `f1` has changed it, and the `guard`
before the statement says nothing of that value. The generator writes the conditions an operand
needs as `guard`s before the statement it is generating. When it chose a name for such an operand,
it hid the bindings a call's `mut` arguments change only while that call's own arguments were
generated. Struct fields after such a call (seed 1099594820795) and the arms of a `match` whose
scrutinee is such a call (seed 1099594818458) met it too.

The generator now records the bindings that each call of the statement passes `mut`. Every
condition it writes before a statement goes through one function, `Gen::state`, which refuses a
condition that reads such a binding. Its caller then writes what needs no `guard`: a literal,
another name, or no call. The arguments a `guard` will be written for are chosen among the other
bindings. The one condition that does not go through `Gen::state` is that of a `guard` statement,
which is the statement itself. The conformance program `guard_before_a_call_that_passes_mut.mn`
holds Tier 1's side of the rule.
