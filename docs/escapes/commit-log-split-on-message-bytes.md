---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/247
area: policy
missed-by: The Commits check's reader of git's log, which asked for each commit's id, subject and message separated by the bytes 0x1f and 0x1e and split the output on them, though a message may hold both; a message holding them ended its own record early, hid the rest of its text, CJK text among it, in a record of its own making, and nothing held the records to git's own list of the commits (the T3 bug hunt of 19bfe68b).
guard: policy check "git's log is read as one record of three fields for each commit git lists, or refused"
---
