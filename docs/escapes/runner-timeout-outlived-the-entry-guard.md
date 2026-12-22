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
missing. The whole group's kill has no such control: the step's own command, `sudo -n mente-sandbox`,
runs in that group with the runner's real uid, so the kill ends it too, and the namespace then ends
with its command, whatever the watcher sends. No process of the step has a terminal, so no hangup
takes part.

The third verification of PR 261 found two more ways the same link could fail, and they are closed
in the same pull request (W1). First, the runner's user may send SIGTSTP to its sudo, which relays
it and leaves the root half stopped, with the watcher's one SIGTERM pending. Second, the watcher
itself may die, by the OOM killer or otherwise, and nothing noticed. Now the watcher sends SIGCONT
with the SIGTERM, and writes its own oom_score_adj, -1000, before it forks, or refuses; only inside
a step, whose /proc is read-only and whose own root half's watcher holds -1000, does it go on
without.

The final pass of PR 261 found that the first fix of W1 was itself wrong (A1), the class's second
escape. Past its bound the watcher killed the root half and its children, unshare among them,
"whose end ends the namespace (--kill-child)", as the root half's comment, this record and the pull
request said. It does not: the kernel clears a process's parent-death signal when its user
changes, and the namespace's init dropped to the caller through setpriv, as sandbox-root.sh had
already recorded of the same pattern in PR 257. The instrument that missed it: the watcher's plant
ran its bound on a plain process with a child, never on a namespace under unshare, and lock-sudo's
control took the bound out of its copy, so no run of a real root half reached the bound. The pass
found three more lows of the same class: a root half killed by root or the kernel left its
namespace running (A4), the guard of the watcher's pipe was read from bash's job table, which bash
5.2 forgets (A2), and the bound cut short a take-back that was only slow (A3).

They are closed by kernel links, from one design page reviewed before its code:
- **init stays root's.** The namespace's init runs the reaper as root, and only the reaper's child
  drops to the caller, so the parent-death signal unshare gives init holds for its whole life, and
  no process of the caller's can signal it or attach to it.
- **unshare's own parent-death signal.** A launcher gives unshare SIGKILL as its parent-death
  signal and checks that the root half is still its parent. Whatever ends the root half, root, the
  kernel or its own error, ends unshare, then init, and the kernel ends every other process of the
  namespace with init.
- **init reads the watcher's pipe.** The watcher holds the one writing end of a pipe that init
  reads, before it forks the command and as it reaps; once the watcher is gone, init ends, and the
  namespace with it, and the root half then finds the pipe ended and fails. No guard and no job
  table are left.
- **The bound kills init alone.** Past 30 seconds the watcher looks for init then, by pidfds
  checked against their parents, kills it and closes its pipe, and kills nothing else, so a slow
  take-back runs on.
- **No give-back before init has ended.** The root half names init by its pid and its start time
  and gives nothing back until it is gone or a zombie, which the kernel makes it only once every
  other process of the namespace has ended; never by the namespace's inode, which the kernel hands
  out again at once. An init never seen, or a stat of it that could not be read, counts as not
  ended, and a root half that has not found init within 10 seconds stops its step.

One premise stays trusted: a watcher held stopped, which only root can do, notices nothing until
it is continued.

Each path has a plant with its controls, in lock-sudo.sh before it locks sudo, each a set of root
halves run at once, each started in a session of its own so that no hangup of a terminal decides
it:
- **P1, A1 itself.** Copies whose root half does not act on its signals, their shells killed and
  the bound passed: the namespace ends and the root half gives back, by the kill of init alone too.
  Controls: a bound that does nothing; and, built from this tree's entry, an init that drops to the
  caller and a bound that kills unshare, as before the fix; both leave the run alive.
- **P2, A4.** A root half killed by root: its namespace ends by the kernel's chain alone and by the
  pipe alone. Controls: without unshare's signal, or with init's drop, the run lives on.
- **P3.** unshare killed by root: init ends by its own signal and the root half gives back. Its
  control, an init that drops, lives on, and nothing is given back.
- **P4 and P5.** init, or unshare, held stopped by root, and the shell killed: the namespace ends
  and the root half gives back. Its control, a stop that does not continue unshare, gives nothing
  back.
- **P6.** The watcher killed as root, and a watcher that ends during the root half's set-up: the
  namespace ends, or the command never runs, and the step fails. Its control, an init that does
  not read the pipe, runs on.
- **The stop and the watcher alone.** 13z, with a root half stopped through its sudo and its
  shell then killed, requires the run ended; lock-sudo.sh's copy whose watcher sends no SIGCONT
  leaves it alive. step-check.sh shows the watcher, on the runner's own processes, ending a
  stopped target and, past its bound, killing an init started after the caller was gone, and
  nothing else; each control leaves its target as it was.
- **The cgroups.** lock-sudo.sh's check refuses a runner on which the runner's user could write
  any file of the cgroup the root halves run in, or of a cgroup above it. A plant gives one such
  file to the user (F4).
