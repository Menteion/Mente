---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/291
area: harness
missed-by: The unit test of the baselines' reader, which held that a line it does not read is passed over, and the Projection benchmark job, whose base had printed medians on every run. No test gave the enforced protocol a base with none.
guard: fn test_an_enforced_projection_needs_the_medians_of_its_base in mente-cli
---

The job "Projection benchmark" compares each median of a change with the base branch's. The protocol
read a base that was not named, not there or empty as no baselines, wrote "not measured" for every
module and passed, also under `MENTE_BENCH_ENFORCE`. A base whose run prints its medians in another
form gives such a file. The final review of pull request 285 found it by reading; no run is known to have
passed that way.

Removed at the root: the protocol states what a base must hold. Under `MENTE_BENCH_ENFORCE` it needs at
least one median, and one of a module that is here; a file that is named and cannot be read, or a line
that is no module and median, fails it in any run. A module the base does not name is new, and still
says "not measured". `bench-base.sh` fails too when the base's run printed no median, which a check of
`.github/scripts/policy-run.test.mjs` holds.
