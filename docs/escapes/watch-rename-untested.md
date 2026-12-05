---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/249
area: policy
missed-by: The run test of the watch, which committed only edits in place, so a watch that listed a moved file by its new path alone, and left an instrument unrun for a file moved out of its watched paths, passed it (the T3 bug hunt of 19bfe68b).
guard: policy check "the watch CLI decides on a real history, through any path, and fails rather than say nothing"
---
