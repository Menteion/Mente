---
date: 2026-12-13
fixed-by: https://github.com/Menteion/Mente/pull/274
area: policy
missed-by: The policy's check that a gate script runs git with GIT_ISOLATION and gitEnv's environment, which read a list of two files written by hand; the Commits check's new reader ran git with gitEnv, which no test held, so with it dropped a graft file in the environment hid a commit from the check and every check passed. Found by the first review of pull request 274, its finding 1.
guard: policy check "every gate script that starts a process starts git alone, isolated by the one definition, or says why not"
---

The policy now finds the gate scripts that name node:child_process in the tree, and each is a git
caller held to the isolation or stands in its list of exemptions with the reason. The Commits run
test plants a graft file in the check's environment and in the repository, and a shallow file,
each beside plain git, which they cut a commit out of.
