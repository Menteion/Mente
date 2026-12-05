---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/247
area: policy
missed-by: The refusal in `limits.sh` of a variable that changes what the tests run, which read `env`'s output line by line against a list of names and an allowlist of whole lines; a value of two lines, `RUSTFLAGS` set to `-D warnings` and then `-C overflow-checks=off`, passed, its first line the allowed one and its second naming no variable, and every variable of the tools' families the list did not name, the loader's among them, passed as well (the T3 bug hunt of 19bfe68b).
guard: policy check "limits.sh refuses an alias, a runner or a compiler from outside the repository"
---
