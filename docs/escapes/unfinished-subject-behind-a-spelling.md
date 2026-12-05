---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/249
area: policy
missed-by: The Commits check's pattern of unfinished subjects, which ended `fixup` and `wip` at a word boundary and skipped only white space and brackets before them, so `Fixups after review`, `fixup_parse`, `fix-up!` and a `WIP:` behind a zero-width space passed (the T3 bug hunt of 19bfe68b).
guard: policy check "the Commits check refuses unfinished subjects, CJK text and a changed base"
---
