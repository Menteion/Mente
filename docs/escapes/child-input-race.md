---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/234
area: local checks
missed-by: No test forced the write of a child's input to outlast a child that ends before reading it, as a command refusing its arguments does; the pressure test's input fitted every pipe, so whether its write met a closed pipe was left to the scheduler, and it broke CI on x86-64 Linux and AArch64 on two pull requests.
guard: fn test_a_child_that_ends_before_reading_its_input_gives_its_answer in mente-threads
---
