---
date: 2026-11-28
fixed-by: https://github.com/Menteion/Mente/pull/231
area: generator
missed-by: The coverage test and the comparison a pull request runs, whose seeds held no function written to relate two values past the variables Tier 1 relates, and the generator's bound on such a function's bindings (RELATED), which stood in for Tier 1's count and counted neither its parameters' scalars nor the places it indexes, so that a routed function of 148 variables passed every check but the measurement on runners.
guard: fn test_a_relating_function_past_the_relational_limit_is_generated_again in mente-cli
---

From pull request 217 (fe1364c, 2026-11-23), the program generator's routed functions write a loop's measure as an `if` or a `match`, such as `decreases (if c1 > 0 { 2 - c1 } else { 2 - c1 })`. Tier 1 proves such a measure smaller at the next round only by relating its value to the bindings it reads, and it relates the values of a function of at most 128 variables (`RELATIONAL_LIMIT`), holding each one's bounds alone past that. `Gen::relates` counts every routed function among those that must prove a relation, and the generator keeps such a function within the limit only by bounding its bindings to 30 (`RELATED`), a stand-in for the count Tier 1 gives.

Seed 1099511643566 of the checked set holds the routed function `r5`, whose parameter `mut p3: [2]S1` alone is 26 scalars, and whose body indexes and reads fields of it at dozens of places, each a variable of its own: 148 variables, within the bound on its bindings. Tier 1 refused the program (`E0507`, "the measure changes by 0"), as both rounds of pull request 222's measurement on runners found (run 45108427358 at its second). On `main`'s generator, of 7594 functions written to relate over seeds 0 to 1999 and the checked set's 12000 to 15999, it is the one past the limit; the next largest holds 94.

The generator now reads Tier 1's own count: `generate::checked` generates again each function written to relate that holds more variables than Tier 1 relates, by the count Tier 1 gives it, in a program that checks and in one Tier 1 refuses alike, and reports one still past the limit after every round as a problem.
