---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/291
area: harness
missed-by: 'No test planted a panic of the reference interpreter under its readers. mn fuzz knew one only by the words "stopped unexpectedly" inside a stop for refused arguments, and passed over it with any other words; the independent encoding''s test (smt_independent.rs) skipped every run that ended in neither a value nor a trap, a panicked one included; and the comparison of the paths, which told stops apart by their printed text, blamed a panicked run on the lowering. A sweep of the readers found it.'
guard: fn test_a_panic_of_the_reference_interpreter_is_reported in mente-cli
---
