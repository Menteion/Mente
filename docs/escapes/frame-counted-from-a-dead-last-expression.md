---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/272
area: checker
missed-by: The conformance programs that state frames, derived by hand from the equations of item 25, none of which held a block that leaves before its last expression; and the lint over the readings of a block's last statement, which listed the frame count's reading as one that errs on the safe side, though the item defines one number.
guard: fn test_conformance_programs_give_the_frames_they_state in mente-sema
---

The final review of pull request 272 found the frame of a function counted higher than
`core-calculus.md`, item 25, defines it, on main too:

```text
pub fn dead(c: bool, big: [100]u8, x: [100]u8) -> [100]u8 {
  val y: [100]u8 = if c { big } else {
    return x
    make()
  }
  y
}
```

By item 25, a block that leaves holds what its statements hold and gives nothing. The count took
the last expression of any block for its value, so it held the 100 bytes of the dead `make()`
beside the 100 of the value the `if` would make from it: a frame of 381, where the equations give
289. Every path reads the one count, so they agreed, but a frame decides the call at which a
recursion runs out of stack, so the program's meaning was not the spec's.

It is the class of [`branch-type-read-from-whether-it-gives-a-value`](branch-type-read-from-whether-it-gives-a-value.md):
a reader that picked a block's last expression for itself rather than asking the one definition of
a branch, `ends::branches`. The count now reads it, `Branch::typed`, matched with no wildcard, and
the lint no longer lists a reading of its own for it. Item 25 now says which block leaves, item
6's, and that a block that only holds an operand that leaves counts by its last expression, which
types it. `frames_of_branches_that_leave.mn` states the frame of each, derived by hand.
