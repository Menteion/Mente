---
date: 2026-12-24
fixed-by: https://github.com/Menteion/Mente/pull/300
area: MIR
missed-by: The unit tests of the lowering and the conformance programs, whose compound assignments to a refined name all fit 128 bits by the name's type too, and the program generator, which wrote none that does not. The review of the pull request found it by reading.
guard: fn test_a_compound_assignment_reads_its_place_in_the_checkers_range in mente-codegen
---

The checker gives the place of a compound assignment the static range a read of it has, its refinement's included, and so passes `y *= c * d` for `y: u64[0..=1]` and `c` and `d` of `u64`, whose exact value fits `u128`. The lowering worked the place's range out a second time, from its type alone, where the product may pass 128 bits, so `mn` refused the program with an internal error, "an exact operation with no static range", after the checker had passed it. No wrong code came of it: the range the lowering used was never too narrow.

The lowering now asks for the range of the place as it does for every other expression, and the second reading is gone, so there is one definition. The guard writes a compound assignment to a refined name, and to an element, over every pair of integer types, and holds that what the checker passes is lowered. A conformance program holds the value on every path, and the program generator writes the shape.
