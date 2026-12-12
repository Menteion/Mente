---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/261
area: harness
missed-by: The Harness job's step "A run the runner times out mid-run, through the root half", which had the runner time a real root half out and so tested only the way the runner happened to end the step's processes that time. Its entry guard was a background subshell of the runner's user that, once the step's shell was gone, sent SIGTERM to the shell's last sudo child, which relayed it to the root half; the guard is a process the runner ends with the shell, and nothing else of the runner's user reaches a root half. In the merge queue's group of PR 265 (run 48994819765) the step timed out and, 120 seconds later, two root halves and seven processes of a sandbox's namespace were still running, after three merge groups and 26 runs of pull requests that had passed. No plant ended the shell and its guard with sudo left alive and told nothing, so the fixture held the case by chance.
guard: policy check "each rule of a step's root half, its ledgers of run uids and its caller, refuses its plant, and with that rule alone taken out the plant passes (V3)"
---

Nothing of the runner's user now stands between a step's shell and its root half's end (B of V3's
guard, PR 261). Each root half takes `--caller "$$"`, the shell its line runs in, checks that the
shell is its ancestor, of the user sudo names, and still the process it read, and starts a watcher
of its own, as root, holding a pidfd of the shell and one of the root half. Once the shell is gone,
however it ended, the watcher sends the root half SIGTERM through its pidfd. The runner's user can
signal neither. The root half then ends its namespace, which kills every process in it, the
sandbox's root halves and their runs included, and its take-back kills and gives back what its
ledger names. The entry guard is gone.

The policy check above holds the root half to taking its caller first and to the watcher's open,
check and signal, each planted. step-check.sh's 13z holds the timing deterministically: the shell
of one or two root halves killed with SIGKILL right after the last run starts, sudo left alive and
told nothing, so that the watcher is the one route by which a root half ends; the shell killed at
once, before its root half has read its caller; and the shell's whole process group killed with
every sudo of it. Each requires the runs ended, the grants given back, and no ledger and no root
half left. lock-sudo.sh's control, before it locks sudo, runs the first under a copy whose watcher
sends nothing and requires the run left alive, so that 13z is seen to fail where the watcher is
missing. The whole group's kill has no such control: sudo dies with it, and the hangup of sudo's
terminal ends the root half as well.
