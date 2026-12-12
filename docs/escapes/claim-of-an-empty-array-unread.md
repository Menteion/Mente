---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/265
area: generator
missed-by: The program generator's reader of E0508, Claim::read, which matched Tier 1's wording as text that no definition shared with Tier 1, and its test, which held one program of each wording Tier 1 had when it was written and so none of the rule Tier 1 added for an index of an array of 0 on 2026-11-29; the generated programs of that pull request's own run reached no such index. The nightly met it unread on 2026-11-30 and on most nights after, and the nightly alarm's issue said so, but its comments carried only the exit code and nobody read them, which the brief nightly-findings-annotated answers by annotating each finding.
guard: fn test_every_refusal_reads_back_as_it_was_written in mente-sema
---

From the nightly of 2026-11-30 (run 46416408715, seed 124727318) the generated programs reported
"an E0508 whose claim is not read: Tier 1 proves `0` is at least 0 here, where an array of 0 holds
no index, so this index always traps". Tier 1 was right: an index of an array of 0 traps whatever
its value, and commit 3b29f3b5 of 2026-11-29 gave that case a rule of its own,
since there are no bounds to name. The generator reads each `E0508` it meets as a claim, which the
reference interpreter then checks on runs, and its reader knew only the rules that name bounds.

The wording of an `E0508` is now defined once, in `mente_sema::always_traps`: a `Rule` for what
the operation needs, a `Said` for what Tier 1 proves, and a `Refusal` that writes the message and
reads it back. Tier 1 writes every `E0508` through it, and the generator's `Claim::read` reads it
through it and matches each rule and each claim exhaustively. So a rule Tier 1 adds does not
compile until the generator reads it, whether or not a program reaches it. A test reads back every
message each rule can be written in. The conformance program `index_of_an_array_of_none.mn` holds
this one, and `signed_index_of_an_array_of_none.mn` a signed index: Tier 1 now refuses an index
of an array of 0 of either sign, whose values lie on both sides of bounds that hold none.

The alarm's detail, one annotation for each finding of a nightly, is the brief `briefs/nightly-findings-annotated.md`, which waits for a slot for its pull request.
