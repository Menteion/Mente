---
date: 2026-12-19
fixed-by: https://github.com/Menteion/Mente/pull/274
area: policy
missed-by: The policy's pins test and its repository facts, which read the index's paths but held no rule over their names or kinds, so nothing knew that a case-insensitive file system with 8.3 short names writes two tracked paths into one file. A tracked github~1/scripts/build-time-code.mjs, or a case twin, lands on a Windows checkout in the file of a pinned gate module, and a link in the index is followed by fs and node to a file the policy never read. Found by the review of the S1 design of pull request 274, its R3-2 and S1.
guard: policy check "the policy reads the commit checked out from .git, in each form git keeps it"
---

The collector now reads git's index with its modes (lib/git-index.mjs), and readFacts in
policy/repo.mjs throws, so that no policy test runs, unless every entry is a regular file at
stage 0 and every path is one file on every checkout: ASCII over `[A-Za-z0-9_./-]`, no empty
segment, none ending in `.` and none a device name, and no two of every path and directory prefix
equal under case folding unless byte-equal (indexProblems). `~` is outside the set, so no tracked
path is the short name of another. The policy check plants a link, a submodule, a conflict, a
case twin, a directory in two cases, a file beside a directory of the same name in another case,
an 8.3 alias, a device name and paths outside the set, each beside a control that passes, and the
run test collects a link in a scratch repository and sees policy/repo.mjs refuse to load.
