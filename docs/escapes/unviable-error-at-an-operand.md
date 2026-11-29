---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/239
area: policy
missed-by: The Mutants floor's evidence tests, whose real rustc cases held no replaced binary operator refused at an operand and whose stubs put every error inside the columns the mutant's diff changed, so the rule that an unviable mutant's errors lie inside its change was never tried on an error rustc places beside it.
guard: policy check "the Mutants floor counts what the diff changes, as cargo-mutants marks it"
---

The Mutants run of pull request 234 at 58ac59b, and again at cf4a300, failed its shard on a mutant whose build rightly failed: `budget + GRACE` in `compiler/mente-cli/src/fuzz.rs` replaced by `budget * GRACE`, two `Duration`s, which rustc refuses with E0308 at `GRACE`. The floor counted an unviable mutant only when every compiler error lay inside the columns the mutant's diff changed. Those were the operator and cargo-mutants' marker, so it read the mutant's own error as one outside its change.

Root cause: the floor guessed whether the mutation caused an error from where rustc placed it, in source columns. The guess was needed only to refuse code that fails when its own file's text changes, a constant over `include_str!` of the mutated file. Each of the five rounds of that rule found it admitting a fake or refusing a real mutant: the reviews of 41a54b6, 47f423d, 75e5eeb and da58409, and this run.

Not removable at the root by this fix alone: the floor stops placing errors, and the unviable rule is: the build failed with an error of the compiler. `sourceReads` in `.github/scripts/lib/mutants-floor.mjs` refuses, by its token, file and line, the means it knows by which code of the tree judged reads its own source as it compiles. Its set is not closed: the first review of 8297b48 reached a reader past it four ways, and the design that closes them stands revisited in pull request 239.

Guard: the policy check named above holds a binary operator refused at an operand, from the real run, among the outcomes that count, and the check beside it, "the Mutants floor refuses code that reads its own source as it compiles, by its token, file and line", holds each fake the column rules met as a refusal of the scan.
