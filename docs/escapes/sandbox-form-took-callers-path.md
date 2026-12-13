---
date: 2026-12-13
fixed-by: https://github.com/Menteion/Mente/pull/270
area: harness
missed-by: 'Plant 2b of the harness''s tests (benchmark/harness/harness.test.ts) and the statement it held, "unconfined forms pass PATH=/usr/bin:/bin", which left the sandbox form''s own shell out, its environment and its first argument alike: under the runtime runProcess gave the sandbox form the PATH its caller chose, and sandbox.sh looked realpath and sudo up on it, outside the sandbox; and the form took any word that named SANDBOX once resolved against the step''s directory, which bash read from the child''s, so a relative word ran a script the step wrote. Plant 2b changed every word of each form but the sandbox''s, whose cases came only from sandboxed(), which passes the resolved path. The reviews of PR 261 judged the names of a child''s environment, not its values.'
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

The same plant missed the form's first argument, the script bash runs. The form judged it with
`samePath`, resolving a relative word against the step's directory, and bash then read the word
from the child's directory, so `../<the workspace's name>/benchmark/harness/sandbox.sh` named SANDBOX
to the judge and a file under the step's write grant to bash. The form now takes SANDBOX itself as
its script, compared word for word with no resolution, and `sandboxed()` gives that constant for
the benchmark's own sandbox; plant 2b refuses each spelling that names SANDBOX only once resolved,
and the run test plants the relative word under each step that loads build.ts, refused there,
beside controls that show the word names SANDBOX from the step's directory and, on Linux, that bash
runs the planted file from the child's. Found by the final review of step 3b-2, its finding N1.
