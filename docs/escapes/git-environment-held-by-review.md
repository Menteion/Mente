---
date: 2026-12-13
fixed-by: https://github.com/Menteion/Mente/pull/274
area: policy
missed-by: The policy's check that a gate script runs git with GIT_ISOLATION and gitEnv's environment, which read a list of two files written by hand; the Commits check's new reader ran git with gitEnv, which no test held, so with it dropped a graft file in the environment hid a commit from the check and every check passed. Found by the first review of pull request 274, its finding 1. Its first fix found the scripts by the text child_process in .mjs files and trusted its exemptions by name, which seven planted starters passed (the verification of 274, N1).
guard: policy check "every module node can load under .github/scripts starts only the programs its entry names, and git only by lib/git.mjs's fixed reads"
---

The policy now reads every module node can load under .github/scripts with acorn and judges it by
default-deny: static imports alone, of a tracked module or a builtin it is allowed, process by an
allowlist of members and its environment only read or copied, no other name for the globals, no
`this` outside a class, and a spawner only where its entry gives it, starting the programs the entry
names. git starts only in lib/git.mjs, by reads whose arguments are fixed. Every shell file under
.github/scripts and benchmark is classified by kind. The Commits run test plants a graft file in the
check's environment and in the repository, and a shallow file, each beside plain git, which they cut
a commit out of.
