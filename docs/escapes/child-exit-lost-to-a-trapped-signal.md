---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/283
area: harness
missed-by: step-check.sh's 13z, which runs the race on each run of the Harness job and met it once in some 250 rounds. It failed that run with the word half-left alone and printed nothing of the root half left, neither that it was looping nor on what, so that the failure told no bug from a slow runner; and its last line, an rm that failed on the files of the case left behind, ended the script and skipped every check after it. The harness test of sandbox-root.sh's running() read the job table with children that had ended quietly, never as a trapped signal came. The bug was on main from the first of the two root halves to PR 283.
guard: node test "a root half's wait ends though a trapped signal made bash drop its child's exit, and one that reads the job table does not"
---

Both root halves, `step-root.sh` and `sandbox-root.sh`, wait on their namespace's first process in a
loop, since a trapped signal cuts bash's `wait` short, and go round again while the process runs.
Whether it runs they read from bash's job table, `jobs -rp`. A trapped signal that comes as the
process ends can leave that table wrong for ever: bash's `wait` has the exit from the kernel in hand
when the signal's handler makes it jump out, and drops it. The table then lists the process as
running, every later `wait` returns at once, since the kernel has no such child any more, and the root
half loops, holding its step's ledger and grant until the job's time limit. On a runner the real case
lost about four rounds in a thousand, and bash alone, on a CPU it shares with a busy loop, about three
in four.

Whether a child lives is now read from the kernel, by one function the two halves share
(`mente_child_lives` in `mounts.sh`): it is gone where no process has its pid, or one of another
parent has; and it is there in every other case, a reading that could not be made among them, so that
nothing is given back early. The wait that comes before `sandbox-root.sh` gives the working directory
back stands where the signals are ignored, so that none cuts it short.

The class is a shell that sets a trap on a signal and learns of a child's end from its own memory.
Three scripts set such a trap: the two root halves, and `test-sandbox.sh`, which already looks for
the process in /proc. The policy holds the list closed, and no command that lists the job table may
run under a handler (`policy/handler-region.mjs`). `sandbox-root.sh` still asks bash two things
there: by `wait -n`, whether the run or its time limit ended first, where a wrong answer stops the
run; and by `wait -- "$ns"`, the run's status, which is lost only with a signal that already makes
the script end with 137. The kernel's word alone ends the loop. A trap set by a script inside
another file, such as a test's own shell text, is held by review only.

13z now runs each case in a directory of its own, shows a root half left with its children and its
watcher, twice, one second apart, and counts a directory it cannot remove as one failure.
`lock-sudo.sh`'s control, whose root half stays, holds that it is shown.
