---
id: interpreter-failure-followups
status: deferred
trigger: the next pull request that changes compiler/mente-cli/src/mir_run/work.rs, or any other that Norman approves as code owner anyway
type: chore
affectedFiles: [compiler/mente-cli/src/mir_run/containment.rs, compiler/mente-cli/src/mir_run/differential.rs, compiler/mente-cli/src/mir_run/differential/order.rs, compiler/mente-cli/src/mir_run/coverage.rs, compiler/mente-cli/src/mir_run/generate.rs, compiler/mente-cli/src/mir_run/work.rs, compiler/mente-cli/src/fuzz.rs, compiler/mente-cli/src/smt_independent.rs, compiler/mente-interp/src/tests.rs, briefs/interpreter-failure-followups.md, briefs/archive/interpreter-failure-followups.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
---

# Tell the harness's own panic from the interpreter's, and refuse a failed run's step count

## Intent

A failure of the reference interpreter is a type of its own, `mente_interp::Failure`, apart from the program's outcome (the escape [`interpreter-panic-told-by-its-words`](../docs/escapes/interpreter-panic-told-by-its-words.md)). The review of that change left three things for later:

- **The observer's panic is taken for the interpreter's.** What watches a run, the containment oracle, the order check, the routed clauses and the always-traps claims, runs on the interpreter's thread, and so does the whole closure given to `with_calls`. A panic of theirs comes back as `Failure::Panicked`. The comparison then reports one panic twice, once under `Reference` and once under `Containment`, and since `Report::failures` prints a program's first ten findings, a program with ten such calls prints no `Containment` line.
- **`work.rs` counts a failed run as no steps.** It reads the count of `mente_interp::call_counted` and drops the outcome, so a run that fails counts too few steps, and the recorded work reads as an improvement.
- **The tests' plants rest on the words of one Rust panic.** They clear a function's bindings and ask for "index out of bounds". Should the interpreter check that index, the run would end in `Failure::Broken`, and each test would need another fault at once.

## Negative Scope

- No change to what a run of a program gives, nor to `mente_interp::Failure`.
- No change to how many findings a report prints.
- `mn run`'s exit status and what the benchmark makes of it are the Manager's, and not part of this.

## Invariants

- [ ] An observer's own panic is caught inside the closure given to the interpreter, reported as the observer's, and watching stops for the rest of that run; the run's outcome is then the interpreter's alone. A test plants a panic in the containment oracle on a program of more than ten calls, and finds `Containment` in the printed report and no `Reference` finding.
- [ ] The same holds for the order check, the routed clauses and the always-traps claims, by one function they share.
- [ ] `work.rs` refuses a run that fails, with a test that plants one; `compiler/mente-cli/tests/golden/work.txt` does not change.
- [ ] The fault that makes the interpreter panic is planted by one function, which every test that needs one calls, and what the panic says is stated once.
