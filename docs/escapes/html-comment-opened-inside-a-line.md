---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/249
area: policy
missed-by: The Commits check's reading of a pull request's body, which took an HTML comment to hide text only from the start of a line, though CommonMark continues one opened inside a line across its paragraph; a body whose first line ended in an open comment hid a label GitHub does not show and counted it (the T3 bug hunt of 19bfe68b).
guard: policy check "every pull request declares the root cause of what it fixes and whether the fix removes it, or that it is no fix, in one canonical form"
---
