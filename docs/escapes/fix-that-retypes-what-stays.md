---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/286
area: checker
missed-by: The programs of `kept_values`, which held no fix of `E0230`, `E0232`, `E0233` or `E0508` beside a literal that takes its type from the part the fix takes away or moves; and the generated programs of the same test, which held no second error beside the producer's.
guard: fn test_every_fix_keeps_what_the_program_means in mente-interp
---

A literal takes its type from what stands beside it, so a fix that takes a part away, or moves a
value elsewhere, may type again what it leaves. With a `u8` `b`, `~(match l { L.A => 5   L.B => 6
L.B => b })` works in `u8`: once `E0230` had removed the last arm, a dead one, it worked in `i64`, and
250 became -6. The transition of `E0232` gave the literals of its arms the type of the place, `unreachable`
in the place of `b / 0` took the type of the literals beside it (`E0508`), and the suffix of `E0233`
gave its type to the literals beside the compared one. Each fixed program passed `mn check`.

Each fix is now asked of the checker itself: the function is typed again with the fix applied, and the
fix is offered only where every expression that stays keeps its type and its narrowing and no error is
new; the one narrowing that may go is that of a result no run reaches any more. Four tests
beside the guard make such programs at random, each with a twin whose value the fixed program must
give, and hold how many fixes they show and withhold.

The question itself then had the same hole once more, found by a review before the pull request
merged. With the dead arm written `L.B => cuont`, a misspelled name, the checker had no type for it,
so its removal seemed to retype nothing; once it was gone the program passed `mn check` and gave -6
again. An expression the checker cannot type looks like one that gives no value, and one it recovers
with a guess looks like any other: the `u8` of a `var` that a call asks to be a `u16`, or a result
read from the wrong one of two functions of one name. No type tells the guess from what is known, so
the errors are read. Nothing is asked unless every error of the function has a code on a short list,
after which no type is a guess, and no declaration of the module is refused; a new code is not on the
list. The generated programs had been refused by their own test when a second error stood in them,
and that hid it: a fifth test now misspells one name in each, and a table holds one program for each
way the checker comes to guess.
