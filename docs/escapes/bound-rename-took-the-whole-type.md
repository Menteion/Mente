---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/294
area: checker
missed-by: 'test_a_rename_covers_the_bounds_of_refinements in mente-sema, which renamed a declaration and read the bounds that name it, and never looked at the fix of a bound that is itself misspelled. The review of pull request 286 found it.'
guard: fn test_the_fix_of_an_unknown_name_replaces_the_name_alone in mente-sema
---

`E0201` for a misspelled name in a refinement's bound was reported at the whole type, and its fix
wrote the near name over that place: `val z: u8[0..cuont] = 3` became `val z: count = 3`, a type
that is none, where `val z: u8[0..count] = 3` was meant.

The fix now takes the place of the bound. The test holds the class: for each place a name is looked
up in, what the fix replaces is exactly the name the message says is unknown.
