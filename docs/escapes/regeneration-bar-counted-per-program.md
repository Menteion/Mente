---
date: 2026-11-28
fixed-by: https://github.com/Menteion/Mente/pull/232
area: generator
missed-by: The bar on functions generated again, which counted them per hundred programs, a stand-in for the functions those programs hold, so that pull request 217, which added two routed functions to each refined program, raised the rate it bars without any narrowing that always traps more, and nothing asked for the bar to be derived again when a program's functions changed.
guard: fn test_a_run_is_held_to_the_bars_of_its_claims in mente-cli
---

From pull request 217 (fe1364c, 2026-11-23), each refined program ends with two routed functions, about a fifth more functions in every run. The bar on functions generated again for a narrowing Tier 1 proves always traps (`E0508`) counted them per hundred programs, 12 and 6 more, and counted those generated again past the harnesses' allowance as `E0508`'s too. Pull request 222's measurement on runners found two checked sets of 4000 programs above it, 503 and 494 where 486 were allowed, with the programs' own functions generated again exactly as often as before 217.

A run now counts the functions the generator writes, the programs' own and the routed ones, and how many times one was generated again by why (`generate::Regenerated`), and the bar holds only those generated again for an `E0508`, per hundred functions written: 4, derived from 32,000 programs on runners, 3.2 in a hundred, with the margin the bar per hundred programs had over `main` before 217. A change that adds functions to a program no longer moves the rate the bar holds.

The review of pull request 232 found the record's own class twice more. The functions written were counted from two records kept beside the list of a program's functions, so a miscount loosened every bar unseen: each function is now listed with what it is (`generate::Written`), and the functions written are counted from that list, held by `test_each_function_is_listed_with_what_it_is` on generated seeds. And the functions generated again past the harnesses' allowance or past the variables Tier 1 relates, taken out of the bar, had none of their own: each now has its bar in ten thousand functions written. Every bar's value is held to the figures of its derivation by `test_each_bar_of_generating_again_is_its_derivation`.
