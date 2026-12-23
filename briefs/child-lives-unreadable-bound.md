---
id: child-lives-unreadable-bound
status: deferred
trigger: when a change next edits mente_child_lives or a root half's wait loop
type: chore
affectedFiles: [benchmark/harness/mounts.sh, benchmark/harness/step-root.sh, benchmark/harness/sandbox-root.sh, benchmark/harness/harness.test.ts, .github/scripts/policy/pins.mjs, briefs/child-lives-unreadable-bound.md, briefs/archive/child-lives-unreadable-bound.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Bound the readings of a child that cannot be made

## Intent

`mente_child_lives` (`benchmark/harness/mounts.sh`) answers that a child is there whenever it could
not read whether it is, so that nothing is given back early. If no reading can ever be made again, a
root half's wait loop spins and holds its ledger and grant until the job's time limit. The review of
pull request 283 found no realistic way to reach that state (its finding L5): the loop opens no
descriptor that stays open, and a low limit inherited from the caller fails an earlier step first.

The function is to tell an unreadable answer from a living child, and each loop to bound the
unreadable answers in a row. Past the bound the root half ends non-zero and says that it gave nothing
back, and why.

## Invariants

- [ ] An unreadable answer never leads to a give-back.
- [ ] One readable answer resets the count.
- [ ] A test makes every reading fail and sees the root half end non-zero with its message; the same test with the bound removed sees it loop.

## Negative Scope

- No change to when a child that can be read counts as gone.
