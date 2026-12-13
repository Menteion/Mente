---
date: 2026-12-13
fixed-by: https://github.com/Menteion/Mente/pull/PRNUM
area: harness
missed-by: 'Plant 2b of the policy''s run test and the statement it held, "unconfined forms pass PATH=/usr/bin:/bin", which left the sandbox form''s own shell out: under the runtime runProcess gave the sandbox form the PATH its caller chose, and sandbox.sh looked realpath and sudo up on it, outside the sandbox. The reviews of PR 261 judged the names of a child''s environment, not its values.'
guard: node test "the policy's runtime refuses each route out of it, each planted beside a control that shows the route real"
---

Under the runtime `runProcess` (`benchmark/harness/build.ts`) builds every form's environment
itself, the fixed system PATH for each and the canary run's two variables alone from its caller,
and refuses a call that hands it any other environment before it starts anything; and
`benchmark/harness/sandbox.sh` names `/usr/bin/realpath` and `/usr/bin/sudo`, as the harness names
bash, so that no program it starts outside the sandbox is looked up on a PATH. The run test plants
the route under each step that loads build.ts, a call of the sandbox form with a PATH of its own,
refused there and taken bare; and, on Linux, sandbox.sh started with a planted PATH, which runs
neither planted program, beside a control, the same script with the bare names back, which runs
both. Found by the design review of step 3b-2, its finding F2.
