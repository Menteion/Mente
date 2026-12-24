---
id: verdicts-left-to-chance
status: deferred
trigger: the pid plant is the next small change to the harness; each other place when its test next fails on a change that has nothing to do with it, or its file is next changed
type: chore
affectedFiles: [benchmark/harness/lock-sudo.sh, benchmark/harness/step-check.sh, tools/push.test.mjs, compiler/mente-cli/src/fuzz.rs, .github/scripts/test-sandbox.sh, .github/scripts/policy/pins.mjs, briefs/verdicts-left-to-chance.md, briefs/archive/verdicts-left-to-chance.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Take the last verdicts known to rest on chance off it

## Intent

A check whose verdict needs a race to go one way says nothing of the change it judges when it fails, and can put any pull request out of the merge queue. [`control-left-to-chance`](../docs/escapes/control-left-to-chance.md) took two controls of the harness off it. The first review of pull request 296 found the places below. They are what was found, not a list of all there are.

When this round is done, each place meets its case by the order of its own steps, or is told apart from a pass where it did not.

**The plant of a reused pid, `benchmark/harness/lock-sudo.sh`.** First, since it is the one seen to fail. In a PID namespace of its own, root writes `ns_last_pid` so that the next process takes the pid of a caller that has ended. The kernel gives that pid to the next fork of any process in the namespace, the root half's own take-back among them. The plant is tried three times, and the check fails when all three lose. In 53 Harness runs, read on 2026-12-24, 10 of 63 tries were lost, which is about 0.4% of runs failing if tries are independent. In the 17 runs of 2026-12-23 it was 6 of 23, about 1.8% of runs. An idea nobody has tried: `clone3` with `set_tid` makes a process with exactly the pid it names, so nothing is left to race for as long as the pid is free, and `ns_last_pid` is left alone.

**13x', `benchmark/harness/step-check.sh`.** The pair of root halves is tried up to 20 times, until the kernel hands the second PID namespace the first one's inode. A run in which it never does fails. Of 54 lines read in stored logs, 53 needed one try and one needed two. How to have the inode for certain is not known.

**Two controls of `tools/push.test.mjs`.**
- "on posix the runner kills the command's group at its time even after the command has exited": the control must time out, so its stand-in must have started a sleeper and exited within the 1.5 s of `TREE_TIMEOUT`. On a slower machine the old runner kills the group and returns, and the control fails. The time could start once the stand-in has exited.
- The stalled `ls-remote`: the control kills git after 3 s, and git must have connected by then. The kill could follow the server's `connection` event.

**Two tests of `compiler/mente-cli/src/fuzz.rs`.**
- `test_a_phase_over_its_budget_is_a_hang`: the phase within its budget must end within 20 ms, so a thread held up that long fails it.
- `test_a_campaign_without_runs_stops_at_its_deadline`: one run must start within 300 ms.

**The early stop, `.github/scripts/test-sandbox.sh`.** This one is silent. The wrapper is stopped 5, 15 and 30 ms after it starts, to show that a command that has not started yet does not run on without it. Nothing checks that any of the three came before the command started, so it can pass and not have met its case.

Of all these, only the pid plant's lost tries and 13x' second try were seen in logs. The others were found by reading, and none of them is known to have failed. [`policy-run-tests-tied-to-the-clock`](policy-run-tests-tied-to-the-clock.md) holds the ones of `policy-run.test.mjs`.

## Invariants

- [ ] The pid plant takes the caller's pid in its one try, shown by many runs on both architectures' runners, beside busy loops too.
- [ ] Each test above gives the same result however long a process or a thread is held up, shown by a delay planted where it fails today.
- [ ] The early stop fails when no signal came before the command had started, planted.

## Negative Scope

- No wider bound and no further try in place of an order.
- No check dropped because its case is hard to place: where it cannot be placed, the check says that it was not met.
