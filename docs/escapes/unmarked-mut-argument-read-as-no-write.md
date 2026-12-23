---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The tests of `E0214`, which looked for that error among those reported, and not at what else was.
guard: fn test_an_unmarked_mut_argument_counts_as_a_write in mente-sema
---

A `var` whose only write is as the argument of a `mut` parameter, passed without its `mut`, was
refused twice: once for the mark (`E0214`), and once as a `var` that nothing assigns (`E0219`),
whose fix makes it a `val`. Both fixes together left a `val` passed as `mut` (`E0206`). An unmarked
argument for a `mut` parameter means what the marked one means (`core-calculus.md`, item 7), so it
now counts as a write, and `E0214` stands alone. An argument given by name, which `E0227` refuses,
counts alike.
