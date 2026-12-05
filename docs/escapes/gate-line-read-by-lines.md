---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/246
area: policy
missed-by: The workflow policy's rule over the step that runs a gate command, which read the step's script by its lines and judged what ran before the command by a denylist of words matched with regular expressions; an `exit 0` in a case's arm, `hash -p`, `exit 256`, which bash ends with 0, a kept status whose `exit "$status"` was commented out or whose `status` was reset, and a gate command in a here-document's body or inside an `if` that started its line, each passed, as did `set -n`, an assignment of `PATH`, `unset -f`, `mapfile -C`, a command named by an expansion and `cd` (the T3 bug hunt of 19bfe68b).
guard: policy check "the policy reads every bash script of every workflow as the tree bash runs, and refuses one it cannot read"
---
