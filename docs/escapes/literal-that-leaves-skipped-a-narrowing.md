---
date: 2026-12-24
fixed-by: https://github.com/Menteion/Mente/pull/303
area: MIR
missed-by: The sweep of operands that leave, which put one under every operator and beside no array element, and the program generator's rule for such values, which wrote before the element that leaves only a value of the literal's own type, never one that may not fit it. The nightly comparison of generated programs met one by chance, through a branch of an array nested in a literal.
guard: fn test_what_stands_before_an_operand_that_leaves_is_narrowed_on_every_path in mente-cli
---

An array literal whose elements have one integer type narrows each into it before it evaluates the next (`core-calculus.md`, item 4). Where an element leaves its function, the literal gives no value, and the lowering then only evaluated the elements in order, with no narrowing: `_ = [[v, 0], [151, 2], [if q { return 0 } else { return 0 }, 1]]`, with `v` an `i8`, trapped on the reference interpreter, where 151 does not fit in `i8`, and returned 0 on MIR and native code. So a trap the language promises was left out.

The lowering now builds such a literal as it builds any other, until the element that leaves, as it already did for a struct. Only a literal that narrows nothing on the way, one of no type or one of a mix no standard type holds, whose integers stay exact, has its elements evaluated alone. The guard writes what may stand before an operand that leaves, elements, rows, repeats, arguments and fields, and holds that the paths trap alike and which operand comes first. The generator's rule for values that leave now writes such a literal too, with a typed row and a row of literals alone, which may not fit, before the row that leaves, and binds it to its own type in a share of them, the one place where Tier 1 judges the row's narrowing and a proof made too late would erase the check.
