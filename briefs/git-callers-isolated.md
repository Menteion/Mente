---
id: git-callers-isolated
status: deferred
trigger: when pull request 274, the Commits check's reader and the rule of the gate modules' processes, has merged
type: chore
affectedFiles: [.github/scripts/action-pins.mjs, .github/scripts/build-time-code.mjs, .github/scripts/guard-whole.mjs, .github/scripts/watch.mjs, .github/scripts/lib/git.mjs, .github/scripts/lib/git-isolation.mjs, .github/scripts/commit-on-main.sh, .github/scripts/publish-tag.sh, benchmark/harness/fetch-held-out.sh, .github/scripts/policy/starters.mjs, .github/scripts/policy/mutation.test.mjs, .github/scripts/policy/pins.mjs, .github/scripts/policy-run.test.mjs, briefs/git-callers-isolated.md, briefs/archive/git-callers-isolated.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# The gate code that runs git outside lib/git.mjs

## Intent

Pull request 274 holds every module node can load under `.github/scripts` to one rule
(`policy/starters.mjs`): a module starts a process only where its entry in `STARTERS` gives it the
spawner's import, and only the programs the entry names; git only through `lib/git.mjs`, whose reads
have their arguments fixed in `GIT_READS` and their data checked. Every shell file under
`.github/scripts` and `benchmark` stands in `SHELL_FILES` with its kind. Four modules and three shell
files still start git themselves, with no isolation, each an entry of kind "raw":

- `action-pins.mjs`, `git ls-remote` of an action's repository over https;
- `build-time-code.mjs`, `git ls-files`, which runs `core.fsmonitor` from `.git/config`, beside
  `cargo metadata`;
- `guard-whole.mjs`, `git ls-files` of the Markdown files. In the Documentation job it runs from the
  change's own `package.json` scripts (`npm run verify:docs`), so its isolation guards nothing there;
  it moves so that the rule holds one way to start git, not for that job;
- `watch.mjs`, `git diff --name-only` of the change's files;
- `commit-on-main.sh` and `publish-tag.sh` in `pages-publish.yml`, and
  `benchmark/harness/fetch-held-out.sh`, each in a job on main or before any code of the change.

Each module's git moves onto a read of `lib/git.mjs` with its arguments fixed: `lsFiles` exists;
`diffNames(cwd, base, head)` and `lsRemote(repository, tag)` are new, the second with
`-c protocol.https.allow=always` and a repository and tag checked against what `action-pins.mjs`
reads. Its entry in `STARTERS` then drops git; `build-time-code.mjs` keeps cargo alone. Each shell
file gets an isolated function of its own, held as `heldOutCommitProblems` holds
`held-out-commit.sh`'s, and its kind becomes `isolated`.

## Invariants

- [ ] No entry of `STARTERS` but `lib/git.mjs` names git among its programs.
- [ ] Each new read of `GIT_READS` is held literally by the policy, its data checked, and sets no key `GIT_ISOLATION` sets.
- [ ] No entry of `SHELL_FILES` is of kind `raw`.
- [ ] A run test plants a graft file, or a `core.fsmonitor` in `.git/config`, under each moved caller, beside plain git where it acts.

## Negative Scope

- No change to what each script reads or decides, only to how it starts git.
- No new entry in `STARTERS` and no new kind: the raw ones only go.
