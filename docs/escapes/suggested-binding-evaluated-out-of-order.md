---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/282
area: checker
missed-by: The checker's tests of `E0222`'s fixes, which applied each and only checked the program again; none ran the program a fix leaves, nor knew the value the first one means, so a fix that changed the value passed, and so did one offered where its program would not even parse, a shape no test held.
guard: fn test_every_fix_of_e0222_keeps_the_value_of_each_shape in mente-interp
---

The review of pull request 282 applied the fixes of `E0222` to `b + bump(mut b)` and
`bump(mut b) + b`, for an `i128` and a `u128` operand, and ran what they left. Binding an operand
ahead of the statement evaluated it before everything the statement evaluates first, so the call's
write and the other operand's read changed places and the program gave another value, with no
error. The same binding took an operand out of the right side of an `and` that a guard on its left
protects, which then trapped, or wrote, where it had not run. It was on `main` for every `E0222`
since the first fix of an intermediate beyond 128 bits.

The guard then found more of the class. An operand bound to a 128-bit type is a typed operand of
the expression around it, so a literal under `~`, `&` or a shift beside it worked in that type: in
`x * x * (y + (~0 >> 60))` the 15 became a number of 124 bits. An operation around the binding was
checked against its new type where it had been checked against a narrower one, or no longer
checked. A literal was bound to a type that does not hold it. And the edits that made an arm or a
body a block dropped a parenthesis, or split an expression over lines that then did not parse.

One function builds every such fix, `Wide::binding` of `wide/hoist.rs`, and it now denies by
default. It offers a binding only where everything the region evaluates before the operand is of a
kind known, by matches with no wildcard, to write nothing, always to end and to read nothing the
operand writes; where each literal keeps its type and each operation its check, which it decides
by trying the new type; and where the type holds some value of the operand's range. The message
names the bindings from the fixes offered, so the two cannot disagree.

The guards, strongest first: that structure; the test of every fix of each shape listed, and the
one of every fix the conformance programs produce, which apply each fix, run what it leaves on the
reference interpreter, and compare it with outcomes worked out by hand, a narrowing trap excepted,
and which pin the fixes offered, so that a new one is read before it stands; and the conformance
programs of an operand written beside its read and of one beside a typed literal.
