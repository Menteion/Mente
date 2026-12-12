---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/264
area: Tier 1
missed-by: The unit tests of compound assignments in Tier 1, whose right sides all had one type, and the lowering's tests, which never put a compound operation's check beside its right side's at one key; Tier 1 and the lowering each defined the type of an operand of mixed types, and only the lowering took it as the type that holds them. The generated programs caught it on 2026-12-01 and 2026-12-07, and the nightly alarm's issue said so, but its comments carried only the exit code and nobody read them for eleven days.
guard: fn test_a_compound_whose_obligation_is_taken_away_keeps_its_check in mente-cli
---

The nightly generated programs of 2026-12-01 (run 46731066272, seed 124733977) and 2026-12-07
(run 47815770903, seed 31191511) found a wrong proof: in `y -= x + w`, for a `u8` `y`, a `u16`
`x` and a `u128` `w`, MIR without the checks Tier 1 proved ran `y - (x + w)` below 0, where the
reference interpreter and native code trap at `u128`. The operation's check is keyed at its right
side's span, beside the right side's own check of `x + w` into `u128`. The lowering took the mixed
right side as a `u128` operand and looked for the operation's check there; Tier 1 took it as an
operand of no type, recorded no check of the operation, and proved the right side's, so the
lowering found every check at that key proven and left the operation's out.

`Int::operand_type` now defines the type an operation takes an operand of mixed types as, the
smallest standard type that holds them, and Tier 1 and the lowering both read it, so the check
Tier 1 records is the one MIR keeps or leaves out. `core-calculus.md` item 4 states the case. The
conformance program `compound_assignment_by_a_mixed_right_side.mn` runs it on the three paths.

The class is a key two checks share, and a place is no name of a check. Each check is now named
by its identity ([`check-identity`](../design-review.md#check-identity)): the node that performs
it and its role there. The compound's operation and landing are performed by its statement, the
right side's own check by the right side, so no proof of one erases the other. The guard takes
Tier 1's record of the compound away, beside a proof at its place, and the compound's check
stays; the corpus and generated programs hold each check to at most the one obligation of its
identity.
