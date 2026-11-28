---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/225
area: harness
missed-by: The review of pull request 225, which read the failure only in the message of the commit that took the program out, c05e5d26; no check asks that a pull request that deletes a conformance program name it and say why, and the test threads that run the phases took the system's default stack, which no test held to the nesting limit.
guard: fn test_a_program_at_the_nesting_limit_runs_on_the_work_stack in mente-cli
---

Pull request 225's first round added `conformance/grammar/chain_within_the_limit.mn`, a chain of `+` exactly at the nesting limit, which every execution path runs. Its CI overflowed the stack in the comparison of the three paths and in the native frames test: the tests ran the phases after the parser on threads of the system's default stack, 2 MiB, and the lowering needs about 11.4 KiB a level in a debug build, 2,948 KiB at the limit, where `mn` gave its work 256 MiB. A program within the limit is a valid program, so the overflow was a bug. The second round took the program out of the suite instead, and said so only in the message of the commit that did, c05e5d26: the guard was removed, and the failure hidden where no check reads.

The program is back in the suite. Every thread that runs a phase of the compiler takes one stack, `mente_threads::WORK_STACK`, derived from the nesting limit and the costliest phase's measured stack per level with a margin of four, and a test in `mente-threads` holds that no thread asks for another; a test runs the program through every phase and execution path on exactly that stack, on each platform CI builds. A rule of the Commits check that a pull request deleting a conformance program names each one in its body, and why, is briefed for the policy's owners.
