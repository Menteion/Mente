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

The third verification of PR 261 found two more ways the same link could fail, and they are closed
in the same pull request (W1). First, the runner's user may send SIGTSTP to its sudo, which relays
it and leaves the root half stopped, with the watcher's one SIGTERM pending. Second, the watcher
itself may die, by the OOM killer or otherwise, and nothing noticed. Now the watcher sends SIGCONT
with the SIGTERM. If the root half has not ended 30 seconds later, the watcher stops it, kills each
of its children by a pidfd (unshare among them, whose end ends the namespace) and then kills it.
The watcher writes its own oom_score_adj, -1000, before it forks, or refuses; only inside a step,
whose /proc is read-only and whose own root half's watcher holds -1000, does it go on without. The
root half also
holds the reading end of a pipe whose one writing end the watcher holds, and stops its step and
fails once that pipe is closed. Each has a plant with a control:
- **The stop.** 13z, with a root half stopped through its sudo and its shell then killed, requires
  the run ended; lock-sudo.sh's copy whose watcher sends no SIGCONT leaves it alive.
- **The watcher alone.** step-check.sh shows the watcher, on the runner's own processes, ending a
  stopped target and, past its bound, a target deaf to SIGTERM with its child. Each control is a
  copy without that part, which leaves its target as it was.
- **The watcher's loss.** lock-sudo.sh kills a real root half's watcher as root and requires the
  step stopped and given back; its copy that does not wait for the guard leaves the run alive.
- **The cgroups.** lock-sudo.sh's check refuses a runner on which the runner's user could write
  any file of the cgroup the root halves run in, or of a cgroup above it. A plant gives one such
  file to the user (F4).
