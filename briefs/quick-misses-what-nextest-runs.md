---
id: quick-misses-what-nextest-runs
status: deferred
trigger: when pull request 272 (fuzz-findings) has merged
type: chore
affectedFiles: [tools/quick.mjs, tools/quick.test.mjs, tools/quick-checks.json, .github/scripts/policy/**, docs/escapes/**, briefs/quick-misses-what-nextest-runs.md, briefs/archive/quick-misses-what-nextest-runs.md]
protectedFiles: [CLAUDE.md, .config/nextest.toml]
---

# Make the quick checks see what nextest and the corpus tests refuse

## Intent

`node tools/quick.mjs` passed the tree of pull request 272 at 77fd6679, and CI refused it for two tests.

- **A test that uses every core outside the group `all-cores`.** `mente_threads::parallel` refuses one only under nextest, which sets `NEXTEST` and `NEXTEST_TEST_GROUP`. quick ran the new test, among the program generator's checks, with `cargo test`, where any test may use every core. It failed on each Rust job and ended the Mutants plan, so no mutant was run.
- **A test that reads the corpus and that no check of quick runs.** `smt_independent::` in mente-cli compares the names the independent encoding and Tier 1 give each check of every conformance program. `tools/quick-checks.json` calls for it on no change, so a new conformance program that broke it reached CI.

When this round is done, quick refuses both before the push. For the first, the refusal of `mente_threads` must hold in quick's runs too: for example, its tests run with nextest's variables set, and the tests that `.config/nextest.toml` names in the group run apart, with the group's name. For the second, the checks for the programs also run each unit test that reads the corpus, or those cheap enough, with the ones left to CI named and measured.

Until then, one rule covers a third way the same round missed a failure, a crate left out of the command: a round's quick run names, with `-p`, every crate whose tests the change adds to or touches, and each crate whose tests read what the change moves, mente-cli above all, since it holds the comparisons of the paths, the lints and the golden files. When this round is done, quick holds the first half of the rule: it reads the crates off the changed files and refuses a run that leaves one out.

## Negative Scope

- No change to which tests may use every core, and none to what CI runs.
- quick stays a check of minutes: measure what each added test costs, and leave out what is too slow.

## Invariants

- [ ] The list of tests in the group stays in one place, `.config/nextest.toml`, as the policy checks it.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] A test that calls `mente_threads::parallel` outside the group, planted, fails quick.
- [ ] The conformance program of 272 with the encoding's old naming, planted, fails quick.
- [ ] A run whose `-p` list leaves out a crate with a changed test file or test module, planted, is refused, and the refusal names the crate.
- [ ] A test holds that each unit test that reads the corpus is run by a check of quick or named among those left to CI, so that a new one is not missed.
