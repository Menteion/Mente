---
id: git-callers-isolated
status: deferred
trigger: when pull request 274, the Commits check's reader, has merged
type: chore
affectedFiles: [.github/scripts/action-pins.mjs, .github/scripts/build-time-code.mjs, .github/scripts/guard-whole.mjs, .github/scripts/watch.mjs, .github/scripts/policy/mutation.test.mjs, .github/scripts/policy/pins.mjs, .github/scripts/policy-run.test.mjs, briefs/git-callers-isolated.md, briefs/archive/git-callers-isolated.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# The gate scripts that run git outside its isolation

## Intent

Pull request 274 holds every gate script that names `node:child_process` to one rule, found in the
tree: it starts git alone, with `GIT_ISOLATION` and `gitEnv(process.env)` from
`lib/git-isolation.mjs`, or it stands in `GIT_ISOLATION_EXEMPT` with its reason. Four git callers
stand there today, each run before any code of the change in its job, so none is a route now:

- `action-pins.mjs`, `git ls-remote` of an action's repository;
- `build-time-code.mjs`, `git ls-files`, which runs `core.fsmonitor` from `.git/config`, beside
  `cargo metadata`;
- `guard-whole.mjs`, `git ls-files` of the Markdown files;
- `watch.mjs`, `git diff` of the change's files.

Each is brought under the rule, its git calls spelled as the Commits check's are, and taken out of
`GIT_ISOLATION_EXEMPT`. `build-time-code.mjs` also starts cargo, which the rule does not allow: it
either stays exempt for its cargo call alone, with the reason, or the rule gains a second shape for
a pinned program, held as git's is.

## Invariants

- [ ] Each of the four starts git only with `GIT_ISOLATION` and `gitEnv(process.env)`, and the policy's rule holds it.
- [ ] A run test plants a graft file, or a `core.fsmonitor` in `.git/config`, under each, beside plain git where it acts.
- [ ] `GIT_ISOLATION_EXEMPT` keeps only scripts that start no git.

## Negative Scope

- No change to what each script reads or decides, only to how it starts git.
- No new exemption: the list only shrinks.
