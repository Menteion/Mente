---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/229
area: Tier 1
missed-by: The program generator, which wrote no routed `ensures` whose operand differs between the function's returns, so no claim check met one; and the unit tests, which held an operation in a routed `ensures` only where every return trapped it.
guard: fn test_a_routed_ensures_that_traps_at_one_return_is_no_refusal in mente-cli
---

Pull request 229's second round walked each routed `ensures` at every return, so that an operation in it that always traps is refused as one anywhere else a run evaluates. It decided the refusal in each return's state, and kept the first: `@checked fn e1(a: u8, b: u8) -> u8 ensures a / b <= 255 { if b == 0 { return 0 } a }` was refused, though the clause traps at the first return alone and every call that returns at the end passes it. The review reproduced all four kinds, and the generator's claim check, run by hand on them, called each refusal wrong.

An operation reached in several states always traps only where it traps in each. Tier 1 now holds that as one rule every site of an operation or a narrowing reports to (`Fx::refusable`, `Fx::may_not_trap`): a site that lets the operation through in a reached state withdraws a refusal made in another and bars any after, whatever the order of the states, in a body, a `requires`, an invariant and a routed `ensures` alike. A state where it traps still ends its path there.

The generator now writes the shape: a `@checked` routed function with an `ensures` that divides by a parameter, and a `guard` that returns early where that parameter is 0. Tier 1 must refuse none of it, and a refusal would be a claim the reference interpreter's runs contradict. The coverage test requires three seeds to reach it, and `conformance/core-calculus/operation_in_a_routed_ensures_on_some_returns.mn` holds the four kinds with one return trapping and the other not.
