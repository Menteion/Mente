---
id: policy-run-tests-tied-to-the-clock
status: deferred
trigger: when policy-run.test.mjs next fails on an unchanged tree, or a change next touches its test of test-sandbox.sh
type: chore
affectedFiles: [.github/scripts/policy-run.test.mjs, .github/scripts/test-sandbox.sh, .github/scripts/policy/pins.mjs, briefs/policy-run-tests-tied-to-the-clock.md, briefs/archive/policy-run-tests-tied-to-the-clock.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Run tests that pass on a slow machine too

## Intent

`policy-run.test.mjs` failed once on the laptop on a tree that passed before and after it, and no log
was kept. The review of pull request 289 (its F10) found two places that could do it:

- the test of `test-sandbox.sh ran` writes a start time 100 seconds ago, starts bash, and expects the
  sandbox's share of the time since, which the script reads from the real clock. Shown: with
  `sleep 5` planted at the start of the script the test fails, and with `sleep 3` it passes, so a
  start of bash some 4 seconds late fails it;
- by reading alone: the removals of the tests' directories (`fs.rmSync`) name no `maxRetries`, and on
  Windows a scanner that still holds a file makes one throw.

## Invariants

- [ ] The test of the share gives the same result however late bash starts: it gives the script its time, or judges the share from the seconds the script prints.
- [ ] A directory that is briefly held on Windows fails no test.

## Negative Scope

- No wider bound, and no second try of a failed test.
