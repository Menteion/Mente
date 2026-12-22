---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/272
area: Tier 1
missed-by: The test that compares the names the encoding and Tier 1 give each check, which read the corpus alone, and no program of the corpus had an operand of no type on the left of a shift or a bit operator; the first conformance program that does met it on CI.
guard: fn test_a_check_is_named_by_its_site_as_by_its_obligation in mente-cli
---

A shift or a bit operation whose left operand never gives a value has no type to work in:

```text
pub fn shifted(c: bool, x: u8) -> u8 = (if c { return x } else { return 1 }) << 1
```

Tier 1 records the narrowing of such a dead operation with no type in its name. The independent
encoding named the same check `into i64`: it asked for the type the literals of the whole operation
take, those of the other operand among them, and named a bit operation's narrowings by the `i64` it
falls back to. A check with no site is compared with its base by its name, so a name of two forms
could read as one check lost and another gained. The check is on no path, so no proof and no
program was wrong.

The encoding now holds one fact, the type the operation works in or none, asked of the operands as
Tier 1 asks it. Each narrowing of the operation takes its name from that fact, and `i64` only
stands in for it in the arithmetic of a path nothing takes.

The guard now also reads the sweep of an operand of no type in every place of every operator
(`coverage::operand_programs`), whose places come from the grammar's own lists.
