---
date: 2026-12-05
fixed-by: https://github.com/Menteion/Mente/pull/244
area: policy
missed-by: The Mutants floor's evidence check in .github/scripts/policy/mutation.test.mjs, whose hand-made logs had no quoted diff, and whose real cargo-mutants 27.1.0 run and rustc 1.97.1 cases put no tool-shaped text in the diff each log quotes, so a reading of the whole log by its patterns was never met with a compiler message or a nextest line written in the change's own source.
guard: policy check "the Mutants floor counts what the diff changes, as cargo-mutants marks it"
---

A blind trial review on 2026-12-05, confirmed with plants on main 19bfe68b the next day, found that the floor took rustc's JSON diagnostics, nextest's failed tests and nextest's line naming the sandbox from any line of a mutant's log. Each log starts with the mutation's diff, which quotes the lines around the mutated one, and the change writes those lines. A comment beside the mutated line that spells an E0308 diagnostic as JSON made the four mutants of the e2e fixture, which fail only by a constant's evaluation, count as unviable; a multi-line string that holds nextest's runner line and a `FAIL [` line made a caught mutant's evidence pass with no such line from nextest.

Root cause: a field was read from a mixed log by its pattern, not from the part of the log its tool wrote.

Removed at the root: the floor reads each log by the grammar cargo-mutants writes it in at the pinned revision (`ScenarioOutput::message` and `Process`), rebuilt from the outcome: the mutant's name, the quoted diff, skipped by its length as the outcome's diff file holds it, and each phase's command and end. rustc's diagnostics are read from the Build phase's own output alone and nextest's lines from the Test phase's alone, so nothing inside the quoted diff is read, whatever it spells; a log not as cargo-mutants writes one shows nothing. The guard holds both plants, the comment on the real run's fixture and the string on a caught mutant, among the outcomes that do not count, and each way a log can part from the grammar. Held by review only: text the change controls that cargo prints as it is into a phase's own output.
