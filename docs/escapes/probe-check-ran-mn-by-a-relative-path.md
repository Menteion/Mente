---
date: 2026-12-08
fixed-by: https://github.com/Menteion/Mente/pull/262
area: harness
missed-by: The Harness job, which ran the probe's secret job under its line against the stub broker but never ran the job after it, probe.yml#check, which reads that job's records with no secret; and the workflow policy, whose harnessRunProblems required the harness to run only the node lines of jobs that hold a secret. PR 260 made `mn check` run in a child directory of the record, sealed, and probe.yml#check passes `--mn target/release/mn`, a relative path, which spawnSync resolves against that directory, so mn never started, and check() parsed its empty output, so the first dispatch after PR 260 died on its first program at an unexpected end of JSON input and no word of why.
guard: policy check "each node step of a job that holds a secret runs, by its exact line, under the runtime its script's imports derive, and the harness runs each line on every change"
---

The probe's `--check` now makes `--mn` a whole path once, at its entry, and check() throws with
mn's status, signal and stderr when mn prints no report. The Harness job copies the stub run's
records as the probe's job does, puts the copy where probe.yml#check downloads it, and runs that
job's step by its exact text; the policy check above requires it of every node step of a job that
needs a secret job and holds none (`consumerRunProblems`, planted with the step taken out and with
its text changed). A harness test runs `probe.ts --check` with a relative `--mn` and with an mn
that prints nothing.
