---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/251
area: policy
missed-by: The run test of the policy's runtime, which planted a throw after a file's first test only against a floor on the count of tests and never a forged report, so that a judge reading the TAP the tests' own process wrote, and its exit, passed a run in which a file stopped early within the floor, wrote its own summary or reset its exit code.
guard: 'node test "the launcher''s verdict counts only what ran: a throw, a forged report, a failing hook, a short file and an extra one each fail it"'
---
