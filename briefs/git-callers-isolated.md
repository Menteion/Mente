---
id: git-callers-isolated
status: deferred
trigger: when pull request 274, the Commits check's reader and the rule of the gate modules' processes, has merged
type: chore
affectedFiles: [.github/scripts/lib/git-isolation.mjs, .github/scripts/commit-on-main.sh, .github/scripts/publish-tag.sh, benchmark/harness/fetch-held-out.sh, .github/scripts/bench-base.sh, .github/scripts/lint-sh.sh, .github/scripts/policy/starters.mjs, .github/scripts/policy/mutation.test.mjs, .github/scripts/policy/pins.mjs, .github/scripts/policy-run.test.mjs, .github/scripts/policy-judge.mjs, .github/scripts/policy/repo.mjs, .github/scripts/lib/policy-launch.mjs, .github/scripts/mutants-floor.mjs, .github/scripts/lib/git-index.mjs, tools/push.mjs, tools/quick.mjs, tools/local-limits.mjs, briefs/git-callers-isolated.md, briefs/archive/git-callers-isolated.md]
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
in `SHELL_FILES` with its kind, and five still start git themselves, with no isolation, each of
kind "raw": `commit-on-main.sh` and `publish-tag.sh` in `pages-publish.yml`,
`benchmark/harness/fetch-held-out.sh`, and, since B1, `bench-base.sh` and `lint-sh.sh` in `ci.yml`,
each in a job on main or before any code of the change.

Each gets an isolated function of its own, held as `heldOutCommitProblems` holds
`held-out-commit.sh`'s, and its kind becomes `isolated`.

When `bench-base.sh` moves, take out its `*) base="HEAD~1"` arm and the words on a dispatched run
above it: `ci.yml#bench` runs on a pull request, a merge group and a push alone, so an event it does
not know should fail (the first review of 285, N3).

## Left for the gate shell

Two facts the gate shell (B0 of the gate classes) takes, beside its empty environment, the `PATH` of the job's
pinned file and `--disallow-code-generation-from-strings`:

- `NoDefaultCurrentDirectoryInExePath=1` on Windows, so that a start by a bare name outside
  `lib/programs.mjs` (`lib/policy-launch.mjs`, `lib/child-process-sync.mjs`) does not look in the
  working directory first (the verification of 274, V2). `lib/programs.mjs` needs it no more: it
  starts each program by an absolute path.
- Under Git Bash on Windows, a `PATH` of `/usr/bin:/bin` holds no `git.exe`, which lives in `/cmd` and
  `/mingw64/bin`, so `locate` would refuse to start git: the Windows jobs need their own fixed PATH
  (the design review of 274's redesign, F6).

For the page of B1, the next set of jobs under the gate shell, whose design is reviewed before its
code (the verification of 281 and its two final passes):

- Prove on a runner that the sandbox keeps the change's code from writing the runner's
  `$GITHUB_ENV` file, before any text says that the sandbox holds that route. The next step's outer
  bash loads what the file sets, a variable of the dynamic loader included, before the shell empties it.
- Make the key sets of `policy/gate-shell.mjs` per job, as `.github/tool-env/step-env.txt` is, so that a key B1
  adds for one job is not allowed on another.
- Require `HOME`, `CARGO_HOME` and `RUSTUP_HOME` in a pinned file to be absolute, in both readers:
  with `HOME=.` git reads a `.gitconfig` of the checkout. An absolute entry inside the checkout, such
  as `/proc/self/cwd/tools` or one with `..`, passes both readers too: give `PATH` a closed list of
  directories per platform (F3 of the first final pass).
- Require `CI=true` in the pinned file of a job whose lines read `CI`: without it
  `benchmark/harness/sandbox-check.ts` skips where in CI it must throw (F3).
- State where a listed action may stand among a job's steps, and refuse a name pinned on one platform
  of a job and not on another, or say why it may differ (F4).
- Let the rules that know only `bash` as a Linux job's shell read `GATE_SHELL` from
  `policy/gate-shell.mjs`: the `timeout` rule of `policy/required-checks.test.mjs`,
  `policy/sandbox.test.mjs` and `policy/test-runs.test.mjs`. Today they refuse such a job (H2 of the
  second final pass).
- Take the passed values off the command line of `gate-shell.sh`'s env, where `/proc` shows a mapped
  token to any user, by a second stage that reads them from a file descriptor (F2).
- In a job of `LEFT_OUTSIDE` (`policy/sandbox.mjs`), refuse a gate line after the first line that
  runs the change's code, or declare each with its reason: that code can write `$GITHUB_ENV`, which
  the next step's outer bash loads.
- Weigh a guard at run time for the class of reflection `policy/starters.mjs` states:
  `--frozen-intrinsics` stops the getter on `Object.prototype` and not the one on the prototype
  `process` shares with every stream, for which the secret steps have the preload's allowlist over
  `process`'s members, and `--permission` suits only a node that starts no program.

A tracked `.npmrc` at the repository's root is refused by the policy's closed list of the root
(`ROOT_LISTED`) and by `test_the_documentation_job_runs_the_workflow_policy` of
`compiler/mente-cli/tests/gates.rs`: both stay.

## Outside the rule of the gate modules

- `tools/`, the pre-push hook and the laptop's gates, run from the verified copy of main
  (`briefs/gate-tools-from-main.md`), is outside `policy/starters.mjs`. There `tools/push.mjs`
  (its `git` helper and its ancestry check), `tools/quick.mjs` and `tools/local-limits.mjs` start
  git by its bare name, which Windows looks up in the working directory first, two of them with the
  inherited environment (the final pass on 274, F3). Each starts git by the absolute path found as
  `locate` finds it, with git's isolated environment.

## Left by the S1 design of 274

The S1 design of pull request 274 (its review's rounds 2 to 4) left three items here. Its R3-T1,
R4-T1 and R4-T2 need none: the index rule lives in readFacts, which every policy test reads
through, refuses device names, and A2 takes one spelling of each specifier.

- R2-T1: `launch` and node:test's `run` can be handed on as values by a held module that may
  import them; the pins and review hold this today. Make every grant callee-only, as the operations
  of `lib/programs.mjs` already are.
- R3-T2: grant node:fs's write members by entry, as `PROCESS_MEMBERS` grants `process`, so that only
  the modules that write may write; and ask whether the Windows runners' volume makes 8.3 names
  (`fsutil 8dot3name query` in a step). The index rule refuses the alias either way, so the second
  answers only the escape record
  [`gate-file-aliased-by-a-case-twin-or-short-name`](../docs/escapes/gate-file-aliased-by-a-case-twin-or-short-name.md).
- R4-L1: `policy-judge.mjs` reads the facts' `tracked` directly to build the set of files its hooks
  admit. It is safe: every test it runs throws first at the import of `policy/repo.mjs`, and its
  hooks admit a file by its real path. Give the facts one reader by routing it through readFacts,
  or state there why it need not.

The verification of 274's code (at d749d534) left four lows, each a test or a text to tighten:

- L1: plant `import.meta[url]`, with `url` a variable holding "resolve", among the A3 plants of
  `policy/mutation.test.mjs`, so that the `!p.computed` guard of the import.meta rule in
  `policy/starters.mjs` is held by a test.
- L2: `.github/scripts/mutants-floor.mjs` reads `git ls-files -s -z` through `lib/git-index.mjs`'s
  parser, so that the index's text has one reader.
- L3: the header of `policy/starters.mjs` says "held by the pins test's classes" (pinned, a file of
  the policy held by its list and owner, or vendored) where it says "pins", and states the residual
  write onto a directory of PATH once.
- L4: `policy/mutation.test.mjs` plants a write of a `.mjs` file under the scripts beside its write
  onto a directory of PATH, or widens that assert's message to the whole row of the residual.

## Invariants

- [ ] No entry of `SHELL_FILES` is of kind `raw`.
- [ ] A run test plants a graft file, or a `core.fsmonitor` in `.git/config`, under each moved shell file, beside plain git where it acts.
- [ ] No module of `tools/` starts git by its bare name.
- [ ] Every grant of an operation, `launch` and `run` included, is callee-only (R2-T1).
- [ ] `policy-judge.mjs` reads the facts only through readFacts, or says why not (R4-L1).
- [ ] The lows L1 to L4 of 274's verification are each a test or a fixed text.

## Negative Scope

- No change to what each script reads or decides, only to how it starts git.
- No new kind of `SHELL_FILES`: the raw ones only go.
