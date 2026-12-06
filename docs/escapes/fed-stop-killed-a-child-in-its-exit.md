---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/253
area: local checks
missed-by: mente-threads' tests, which stopped only a child still busy, never an idle one at the end of its input, so that no test saw Fed::stop kill a child in its own exit; the Coverage job on main's push at 77069f28 found it, as a coverage profile llvm-profdata could not read.
guard: fn test_a_stopped_child_ends_of_itself_or_is_killed_after_its_grace in mente-threads
---

`Fed::stop` closed a child's input and killed it at once. An idle worker ends of itself at the end of its input, so the kill often landed in its exit, where a build instrumented for coverage writes its profile. The profile was left half written, and `cargo llvm-cov report` failed the Coverage job on `main` with "file header is corrupt" for a profile no test had broken.

Root cause: a stop that does not wait for the child it stops. Closing the input asks an idle worker to end; killing it before it can races that end.

Removed at the root: `Fed::stop` now gives the child `STOP_GRACE` to end of itself once its input is closed, and kills only one still running then. An idle child is never killed in its exit. A busy child, or one past its limit in `ended`, still can be; the Coverage job's merge skips such a profile by name (`--failure-mode=all`) and fails past a budget of drops, so a kill of that kind that becomes common is reported, not hidden.

Guard: the mente-threads test named above stops an idle child and requires that it ended of itself with success, its output whole, and stops a busy one and requires that it was killed, no sooner than the grace and within a margin. Without the grace, the idle child's status is a kill's on a loaded runner.
