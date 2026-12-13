---
date: 2026-12-13
fixed-by: https://github.com/Menteion/Mente/pull/PENDING
area: policy
missed-by: The Commits check's reader of git's log, which asked git for each commit's id, subject and message separated by the bytes 0x1f and 0x1e and split the output on them, though a message may hold both, and which read what git's log shows rather than what was pushed; a message holding the separators ended its own record early and hid the rest of its text, CJK text among it, in a record of its own making whose id nothing checked, and a replacement object, a subject of two lines or a message in another encoding was judged as git's log rewrites it (the T3 bug hunt of 19bfe68b, and the gate-classes design, page C, L1 and C-6).
guard: policy check "each commit is read from its object as stored, for exactly the ids git lists, or refused"
---

The Commits check reads git's list of the commits, then each commit object as it is stored, with
`cat-file --batch`, isolated as the gate scripts run git and with no replacement object. The
objects are held to the list, and a message git's tools would show otherwise than its bytes is
refused by name. The run test plants each route beside git's own reading of it.
