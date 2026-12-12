---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/265
area: generator
missed-by: The program generator's test of the claims it reads, test_an_always_trap_claim_is_read_from_its_message, which held one program of each wording Tier 1 had when it was written and so none of the rule Tier 1 added for an index of an array of 0 on 2026-11-29; the generated programs of that pull request's own run reached no such index. The nightly met it unread on 2026-11-30 and on most nights after, and the nightly alarm's issue said so, but its comments carried only the exit code and nobody read them.
guard: fn test_every_always_trap_claim_of_the_conformance_suite_is_read in mente-cli
---

From the nightly of 2026-11-30 (run 46416408715, seed 124727318) the generated programs reported
"an E0508 whose claim is not read: Tier 1 proves `0` is at least 0 here, where an array of 0 holds
no index, so this index always traps". Tier 1 was right: an index of an array of 0 traps whatever
its value, and commit 3b29f3b5 of 2026-11-29 gave that case a rule of its own,
since there are no bounds to name. The generator reads each `E0508` it meets as a claim, which the
reference interpreter then checks on runs, and its reader knew only the rules that name bounds.

The reader now reads the rule as no bounds, which every value lies outside. The class is a wording
Tier 1 adds that the reader does not know: a new rule of the language comes with its conformance
program, and the generator's tests now read every `E0508` the conformance suite expects, so the
pull request that adds a wording fails there, before a nightly meets it. The conformance program
`index_of_an_array_of_none.mn` holds this one.
