---
date: 2026-12-08
fixed-by: https://github.com/Menteion/Mente/pull/260
area: harness
missed-by: The reviews of PR 258, which judged by reading alone how a step's root half ends, and the harness, which ended a root half only by its own exit or by a signal it sent itself and never had the runner time out or cancel a step mid-run. GitHub's runner signals only the step's shell when a step times out or is cancelled; sudo, `mente-step` and the sandboxed program under it were never told, so `mente-step`'s stop never ran, the run went on past the step, and what it left in its write grants stayed owned by its run uid (the Fable final pass of PR 260, F2).
guard: policy check "each node step of a job that holds a secret runs, by its exact line, under the runtime its script's imports derive, and the harness runs each line on every change"
---

Each line that enters a root half now stands right after the entry guard, the last line of the
prelude: a background watcher of the step's shell that, once the shell is gone, sends SIGTERM to
the shell's last sudo child, so that `mente-step` runs its stop on every end of the step, a runner's
timeout or cancel included. `mente-step` then takes its write grants back: it kills every process
of the run's uid range, waits a bounded time until none is left and fails closed if any is, and only
then gives the caller every entry of a grant a run uid owns (`find -P -xdev`, `chown -h`, never the
grant's root). The policy check above requires the guard before every root half of every workflow,
the harness's plants included, and its end right after (`rootHalfProblems`, planted with the guard
left out, moved, unended and stray). The harness's step "A run the runner times out mid-run, through
the root half" has the runner time a real root half out under `timeout-minutes`; the step after it
requires that no root half or sandbox process of it is left, that the record it wrote is kept, that
every entry of its grant is the caller's with a symlink to a host file and a hard link of its own
file left as links, and that nothing outside the grant changed, beside a control that ran as a run
uid.
