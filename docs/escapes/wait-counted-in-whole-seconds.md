---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/290
area: harness
missed-by: The test of no-sandbox-left.sh's wait in benchmark/harness/harness.test.ts, which asked for a wait of 2 seconds from whatever moment of a second it ran at. The script ended up to a second early only when the wait began late in one, so the test passed by luck on every run until the merge queue's of 2026-12-23. No review asked what bash's SECONDS counts.
guard: node test "a wait of the harness's scripts is never shorter than its caller asked for, begun late in a second too"
---

`benchmark/harness/no-sandbox-left.sh` waited until bash's `SECONDS` had grown by the seconds asked
for. `SECONDS` is the difference of two readings of the wall clock's whole second, so its first step
comes as soon as that second ends: a wait of 2 begun at 0.7 of a second ended after 1.3. The merge
queue put back a pull request that had nothing to do with it. In the jobs that hold a secret, whose
wait is 270 seconds, the check could fail a run up to a second early; it could never pass one with
a process left.

Removed at the root: the wait is measured in hundredths of a second since boot, from `/proc/uptime`,
which nothing sets, and is over only once more than the seconds asked for have passed. The guard
begins a wait late in a second, with short pauses, so that it sees the wait end when the count steps.

The class is a wait counted on a clock of whole seconds. `timeout-plant.sh` took two such
differences, one of its own and its caller's, and could start its last root half up to two seconds
before the step's shell had run the seconds it names; it now sleeps once, for the whole wait, and
counts its caller's `SECONDS` as up to one too many, which the same guard holds. `step-root.sh` waits
while `SECONDS` is at most ten past its start, so it ends at the eleventh step, never before ten
seconds. No other script of the repository waits on `SECONDS` or on `date +%s`.
