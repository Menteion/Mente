---
date: 2026-12-08
fixed-by: https://github.com/Menteion/Mente/pull/260
area: harness
missed-by: The Harness job's run of the probe under its line, which ran it only as `--plan`, so it returned before its first call of benchmark/harness/step-fs.ts; and the workflow policy, which judged a step's read grants and its write grants apart. The probe's line wrote its `--out` and read none of it, while step-fs reads where it writes (adoptRoot's lstat and realpath, a create's lstat), so every dispatch of the probe would have died at adoptRoot with ERR_ACCESS_DENIED (the verification of PR 260, V1).
guard: policy check "each node step of a job that holds a secret runs, by its exact line, under the runtime its script's imports derive, and the harness runs each line on every change"
---

The probe's line now reads `$RUNNER_TEMP/runs/probe/*`. The policy check above requires every
write grant of every step to lie under one of its read grants (`readCoverProblems`, planted with the
probe's old line), and requires the Harness job to run the probe's own line past its plan, against
the stub broker, as it already ran bench's and prelim's, so that a grant a real run needs fails CI.
