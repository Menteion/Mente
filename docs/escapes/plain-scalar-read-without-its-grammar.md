---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/248
area: policy
missed-by: The workflow policy's YAML reader, which returned as a plain string whatever text it could not read as a key, so a step whose key `run` had a space before its colon was one string where GitHub reads a step that runs its command, a key and a value in a flow sequence was one string, and an indicator at a scalar's start was part of its text; and which joined a folded scalar's more indented lines with spaces, so a comment line above a more indented `cargo t` was one comment line where the runner runs two, while it refused as indentation a tab that was a block scalar's text (the T3 bug hunt of 19bfe68b).
guard: node test "block and plain scalars are read by YAML's grammar, or refused"
---
