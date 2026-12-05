---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/250
area: policy
missed-by: The rule that every ignored test a required job runs has a time limit of its own, which found such a test by a pattern of `--ignored` alone, so `--include-ignored`, libtest's other option that runs them, ran ignored tests with no limit and passed (the T3 bug hunt of 19bfe68b).
guard: policy check "every ignored test a required job runs has a time limit of its own"
---
