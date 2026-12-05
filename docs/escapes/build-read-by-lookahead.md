---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/250
area: policy
missed-by: The sandbox policy's reading of a step's lines, which took a line for a build when `--no-run` or `--list` stood anywhere in it, the value of libtest's `--skip` after `--` included, and read a line that started as a build no further, so `cargo test -- --skip --no-run`, a `cargo run` after a build's `&&` and `cargo mutants --exclude-re=--list` each ran code of the change where the policy saw none (the T3 bug hunt of 19bfe68b).
guard: policy check "on Linux the testing jobs prove the tests' sandbox first, and every step that runs code of the change ran it there"
---
