---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/249
area: policy
missed-by: The policy's reader of doc comments, which took a fence at any indentation, though CommonMark takes one only up to three spaces in, so an indented block whose first line looked like a fence of text was read as no doctest, where rustdoc lists and compiles it (the T3 bug hunt of 19bfe68b).
guard: policy check "no library's doc comments hold an example rustdoc would compile"
---
