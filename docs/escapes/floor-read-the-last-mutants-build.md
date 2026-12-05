---
date: 2026-12-05
fixed-by: https://github.com/Menteion/Mente/pull/244
area: policy
missed-by: The Mutants floor's dep-info check in .github/scripts/policy/mutation.test.mjs, which tried depInfoReads only on hand-made dep-info, held no rule on where in the job the floor reads it, and whose shell run of the shard's steps planted the dep-info by hand before the step that mutates, so a reading after the mutants' rebuild was never met.
guard: policy check "the Mutants floor judges the tree in its own step, between the baseline and the mutants"
---

A blind trial review on 2026-12-05, confirmed with plants on main 19bfe68b the next day, found that the floor judged the tree's reads after `cargo mutants --in-place`, in the same step of `.github/workflows/mutants.yml` and `mutants-full.yml`. With `--in-place` each mutant builds into the checkout's `target/debug`, and cargo-mutants reverts the source but does not rebuild, so every dep-info file the floor read was the last mutant's build, not the build without a mutant. A crate that reads `option_env!("INSTA_UPDATE")` in a body the last mutant replaces leaves `env-dep:INSTA_UPDATE` in the baseline's dep-info and none in the last mutant's: the floor found nothing, and a test over that variable, which cargo-mutants sets for the mutants' builds alone, failed under every mutant, so every mutant counted as caught.

Root cause: a judge read a shared artefact after other writers had run. The floor named the build it meant to read ("the build of the tree judged") but nothing held it to the moment that build stood alone.

Removed at the root: the tree is judged in a step of its own, `mutants-floor.mjs tree`, right after the build without a mutant and right before the mutants' run, and `evidence` reads only the run's outcomes and logs. The guard holds the three steps adjacent in every job that mutates, so no step can stand between the build and its judging, or between the judging and the mutation. As a second layer, the floor's reading of the tokens refuses `env!` and `option_env!` unless they name one of `COMPILE_TIME_VARIABLES` by one plain literal, which refuses the reviewer's plant whatever the order; the check "the Mutants floor refuses what rustc read as the tree built that it did not judge, by rustc's dep-info" now holds rustc's own dep-info for the plant, from the build without a mutant and from the last mutant's, and pins the four variables.
