---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/296
area: harness
missed-by: the checks and the reviews of PR 283, which brought the two tests. Each run of them was green, and the reviews asked whether a control breaks and not whether it must, though its own comment left that to a storm of signals sent at random times. The merge queue met a run in which no round broke, and put out a pull request that had nothing to do with it.
guard: node test "sandbox-root.sh gives the working directory back though a trapped signal comes as it expands, or a storm of them, where the same function with its handler left set breaks"
---

Two tests of the harness show a bug of bash 5.2 that a trapped signal sets off, and each runs a
control, the text as it was, that must break, or the test shows nothing. Both controls sent their
signals from another process at some time, and hoped that one of twenty rounds would meet the place
where bash breaks. So whether the test passed was up to the machine's speed, and a red check said
nothing of the change it judged.

Root cause: a control that breaks by chance. More rounds would have made the chance smaller, and a
second try would have hidden it. Now the signal is placed where bash breaks, and each round of a
control must break. For [`give_back`](give-back-cut-by-a-trapped-signal.md), a command substitution
written just before the function's own sends the signal: the shell has it before that one ends, and
runs its handler as it starts to read the next, and says so as it breaks. For the
[lost exit](child-exit-lost-to-a-trapped-signal.md), a `waitpid` of the test's own, loaded in front
of the C library's, takes the child's exit from the kernel and raises the signal before it returns.
The text under test goes through the same placed rounds, and differs from its control in nothing but
the lines the fix changed. The storm and the race stay for the text under test alone, where a
round that meets no bad place is no failure.

The runs that measured this, beside busy loops, found a second verdict left to chance in the same
test: the shell reported the storm it had just killed wherever it learned of that before it ended,
and the test took the report for a word about `give_back`. The storm is now no job of the shell.
The first review found a third by reading: the storm started before the shell had set its handler, so
a shell held up there for as long would have died of the first signal. The handler is now set first.

The class is a test whose verdict needs a race to be lost. Other places known to have it are in the
brief `briefs/verdicts-left-to-chance.md`. That a new control breaks by construction is held by
review only.
