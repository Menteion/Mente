---
id: git-callers-isolated
status: deferred
trigger: when pull request 274, the Commits check's reader and the rule of the gate modules' processes, has merged
type: chore
affectedFiles: [.github/scripts/lib/git-isolation.mjs, .github/scripts/commit-on-main.sh, .github/scripts/publish-tag.sh, benchmark/harness/fetch-held-out.sh, .github/scripts/policy/starters.mjs, .github/scripts/policy/mutation.test.mjs, .github/scripts/policy/pins.mjs, .github/scripts/policy-run.test.mjs, tools/push.mjs, tools/quick.mjs, tools/local-limits.mjs, briefs/git-callers-isolated.md, briefs/archive/git-callers-isolated.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# The gate shell files that run git without its isolation

## Intent

Pull request 274 holds every module node can load under `.github/scripts` to one rule
(`policy/starters.mjs`): git and cargo start only in `lib/programs.mjs`, by the absolute path
found in an absolute directory of PATH, with their arguments fixed in `GIT_READS` and their data
checked, and every other module imports only the operations `OPERATIONS` gives it. The four modules
this brief first queued (`action-pins.mjs`, `build-time-code.mjs`, `guard-whole.mjs`,
`watch.mjs`) moved onto it there. Every shell file under `.github/scripts` and `benchmark` stands
in `SHELL_FILES` with its kind, and three still start git themselves, with no isolation, each of
kind "raw": `commit-on-main.sh` and `publish-tag.sh` in `pages-publish.yml`, and
`benchmark/harness/fetch-held-out.sh`, each in a job on main or before any code of the change.

Each gets an isolated function of its own, held as `heldOutCommitProblems` holds
`held-out-commit.sh`'s, and its kind becomes `isolated`.

## Left for the gate shell

Two facts the gate shell (B0 of the gate classes) takes, beside `env -i`, `PATH=/usr/bin:/bin` and
`--disallow-code-generation-from-strings`:

- `NoDefaultCurrentDirectoryInExePath=1` on Windows, so that a start by a bare name outside
  `lib/programs.mjs` (`lib/policy-launch.mjs`, `lib/child-process-sync.mjs`) does not look in the
  working directory first (the verification of 274, V2). `lib/programs.mjs` needs it no more: it
  starts each program by an absolute path.
- Under Git Bash on Windows, `PATH=/usr/bin:/bin` holds no `git.exe`, which lives in `/cmd` and
  `/mingw64/bin`, so `locate` would refuse to start git: the Windows jobs need their own fixed PATH
  (the design review of 274's redesign, F6).

## Outside the rule of the gate modules

- `tools/`, the pre-push hook and the laptop's gates, run from the verified copy of main
  (`briefs/gate-tools-from-main.md`), is outside `policy/starters.mjs`. There `tools/push.mjs`
  (its `git` helper and its ancestry check), `tools/quick.mjs` and `tools/local-limits.mjs` start
  git by its bare name, which Windows looks up in the working directory first, two of them with the
  inherited environment (the final pass on 274, F3). Each starts git by the absolute path found as
  `locate` finds it, with git's isolated environment.

## Invariants

- [ ] No entry of `SHELL_FILES` is of kind `raw`.
- [ ] A run test plants a graft file, or a `core.fsmonitor` in `.git/config`, under each moved shell file, beside plain git where it acts.
- [ ] No module of `tools/` starts git by its bare name.

## Negative Scope

- No change to what each script reads or decides, only to how it starts git.
- No new kind of `SHELL_FILES`: the raw ones only go.
