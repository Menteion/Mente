---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The tests of the renames of `E0202` and `E0220`, whose bindings no refinement names.
guard: fn test_a_rename_covers_the_bounds_of_refinements in mente-sema
---

The fix that renames a binding, for a name declared twice (`E0202`) or taken by a function
(`E0220`), changed the names in expressions and left those in the bounds of refinements, such as
`i64[take..=9]`, which then named nothing or another binding. The rename now covers the bounds.
