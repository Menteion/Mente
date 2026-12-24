---
date: 2026-12-24
fixed-by: https://github.com/Menteion/Mente/pull/300
area: checker
missed-by: The unit tests of static ranges and of the lowering, whose refinements all hold a value, and the program generator, which wrote no parameter that no call can enter. The nightly run of `mn fuzz` found it by editing a conformance program, and the review of the pull request found the bounds beyond the type, which its first guard did not write.
guard: fn test_a_refinement_of_no_value_lowers_as_its_bare_type in mente-codegen
---

A refinement may hold no value, as `i8[0..-1]` does: the check at the entry of a function that takes one always traps, and its body is lowered all the same. The static range of a name was its refinement's two bounds as they stand, so the range of such a name ran from 0 down to -2. The machine type of an operation on it was chosen from ends the wrong way round, and could hold the one and not the other, so that `mn` refused `fn d(x: u64, w: i8[0..-1]) -> i128 = (x + w)` with an internal error of the lowering, after the checker had passed it. No wrong code came of it: the cast that needs its support refused it.

The same holds of a refinement whose bounds lie beyond the type, as those of `i8[300..=400]` do: the range was one no value of the type has.

A name's range is now the values of its type that lie within its refinement, made from two bounds only where a value lies between them (`Range::between`), and a name whose refinement holds none has its type's range. The guard writes every operation, a join and an array literal over every pair of integer types and each way to write such a refinement, and holds that the checker answers as it does for the bare type and that what it passes is lowered. The minimized program is in the fuzz corpus as `lower-refinement-of-no-value.mn`, and a conformance program holds that every path traps at the entry. The program generator now writes such a parameter, of each integer type of at most 64 bits, in each way: its ends equal, reversed, both above the type or both below it. It writes none of `i128` or `u128`, which the guard alone holds. The parameter stands beside a use of it, and the generator calls the function from outside, where every path must give the entry's trap.
