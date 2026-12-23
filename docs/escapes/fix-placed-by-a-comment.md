---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The tests of the fixes that open an expression body as a block, none of which wrote a comment between the body and the `=` before it.
guard: fn test_a_binding_opens_a_body_at_its_equals_sign in mente-sema
---

Two fixes write a line ahead of an expression body, a binding of `E0222` and a `guard` of Tier 1,
and open the body as a block at its `=`. Each found that `=` by a search backwards over the text, so
with a comment such as `// the cube = 3` between the two the edit began inside the comment, and what
it left did not parse. A value over several lines was also copied into the block without the
parentheses that let it span them.

The parser now records the body's `=`, one function, `text::body_block`, writes the block for both,
and no fix is placed by a search of the text.
