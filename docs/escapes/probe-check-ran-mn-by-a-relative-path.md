---
date: 2026-12-08
fixed-by: https://github.com/Menteion/Mente/pull/262
area: harness
missed-by: The Harness job, which ran the probe's secret job under its line against the stub broker but never ran the job after it, probe.yml#check, which reads that job's records with no secret; and the workflow policy, whose harnessRunProblems required the harness to run only the node lines of jobs that hold a secret. PR 260 made `mn check` run in a child directory of the record, sealed, and probe.yml#check passes `--mn target/release/mn`, a relative path, which spawn looks up in that directory, so mn never started, and check() parsed its empty output, so the first dispatch after PR 260 died on its first program at an unexpected end of JSON input and no word of why.
guard: policy check "each node step of a job that holds a secret runs, by its exact line, under the runtime its script's imports derive, and the harness runs each line on every change"
---

A program path is now a bare name, which PATH finds, or a whole path: `runProcess`, the harness's
one way to start a process, and `sandboxed` refuse a relative path with a separator by name
(`programPathProblem`) instead of resolving it, and `runProcess` rejects a program that never
started. Both workflows pass mn by `$GITHUB_WORKSPACE`, and the scripts' default is the
repository's own `target/release/mn`. mn's report is read in one place, `mnReport`, which names
mn's status, signal and stderr when its output is no report; the probe, the preliminary run and the
build of a program all read it there.

The Harness job copies the stub run's records as the probe's job does, puts the copy where
probe.yml#check downloads it, and runs that job's step as that whole step. The policy check above
reads every step of every job after a secret job, default-deny (`consumerRunProblems`): an allowed
action, a setup step pinned whole, or a step the harness runs whole, after it copies the records
from the upload's path to the download's path; each way of breaking that is planted. Harness tests
run `probe.ts --check` with a relative `--mn`, refused by name, with a whole one, and with an mn that
prints nothing.
