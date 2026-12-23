---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/293
area: harness
missed-by: The unit test of the baselines' reader, which held that a line it does not read is passed over, and the Projection benchmark job, whose base had printed medians on every run. No test gave the enforced protocol a base with none.
guard: fn test_an_enforced_projection_needs_the_medians_of_its_base in mente-cli
---

The job "Projection benchmark" compares each median of a change with the base branch's. The protocol
read a base that was not named, not there or empty as no baselines, wrote "not measured" for every
module and passed, also under `MENTE_BENCH_ENFORCE`. A base whose run prints its medians in another
form gives such a file. The final review of pull request 285 found it by reading; no run is known to have
passed that way.

Removed at the root, in two halves, each with its guard.

- What the base measured is whole. `bench-base.sh` fails unless the base's run printed one median for each
  module of the base's `examples/`, which is what the protocol measures. So its `sed` drops no module's
  line without a word, and a module the file does not name is one the base does not have. Its guard is the
  check of `bench-base.sh` in `.github/scripts/policy-run.test.mjs`.
- The protocol states what it needs. Under `MENTE_BENCH_ENFORCE` that is at least one median, whose guard
  this record names, and one of a module that is here, whose guard is
  `test_an_enforced_projection_compares_some_module_and_refuses_a_slower_one` in mente-cli. A file that is
  named and cannot be read, or a line that is no module and median, fails it in any run. A module the base
  does not name is new, and still says "not measured".
