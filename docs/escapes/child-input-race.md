---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/234
area: local checks
missed-by: The pressure test's runner wrote the child's input and failed on a broken pipe, so a command that refuses its arguments before it reads its input raced the write, and the test passed or failed by timing; it broke CI on x86-64 Linux and AArch64 on two pull requests, and no test ran a child that closes its input first.
guard: fn test_only_the_child_helper_feeds_a_childs_input in mente-cli
---
