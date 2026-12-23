---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/291
area: harness
missed-by: 'No test planted a failure of the reference interpreter under its readers, a panic, a state the checks rule out or a run that cannot start, and the type gave each reader one Stop for the program''s ends and for these, so that no compiler asked it either. A sweep of the readers and the review of the fix found them.'
guard: fn test_a_panic_of_the_reference_interpreter_is_reported in mente-cli
---

What each reader made of a failure of the interpreter:

- `mn fuzz` knew a panic only by the words "stopped unexpectedly" inside a stop for refused arguments, and passed over it with any other words. It passed over a run that could not start.
- The comparison of the paths told stops apart by their printed text, and blamed the lowering.
- The independent encoding's test (`smt_independent.rs`) skipped each run that ended in neither a value nor a trap, a failed one included.
- The confirmation of that encoding's answers (`confirm_one`) called a failed run a defect of the encoding.
- The check of the order of evaluation passed over a broken state in its traced run, and threw away the outcome of its observed run.
- The runs of routed clauses took a failed run for a call no clause stopped, and the check of an always-traps claim took it for a call that never reached the claim.
- The operator test passed over a panic and a broken state by a wildcard.
- The count of the recorded work (`work.rs`) threw away the outcome of a run, so a failed run counted as one of fewer steps.

The instrument that should have caught them is the type. A failure stood among the stops of the program, so a reader that takes those alike took it with them, and a variant of its own would have changed only the readers that name every variant. The interpreter now answers a `Failure` around the program's outcome, and a reader does not compile until it says what it makes of one. An outcome a reader throws away compiles still. Two did: `test_a_run_that_fails_only_observed_is_a_problem` holds the order check, and `work.rs` still throws one away, which [`interpreter-failure-followups`](../../briefs/interpreter-failure-followups.md) is to mend.
