---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/239
area: policy
missed-by: The Mutants floor's evidence tests, whose real rustc cases held no replaced binary operator refused at an operand and whose stubs put every error inside the columns the mutant's diff changed, so the rule that an unviable mutant's errors lie inside its change was never tried on an error rustc places beside it.
guard: policy check "the Mutants floor counts what the diff changes, as cargo-mutants marks it"
---

The Mutants run of pull request 234 at 58ac59b, and again at cf4a300, failed its shard on a mutant whose build rightly failed: `budget + GRACE` in `compiler/mente-cli/src/fuzz.rs` replaced by `budget * GRACE`, two `Duration`s, which rustc refuses with E0308 at `GRACE`. The floor counted an unviable mutant only when every compiler error lay inside the columns the mutant's diff changed. Those were the operator and cargo-mutants' marker, so it read the mutant's own error as one outside its change.

Root cause: the floor guessed whether the mutation caused an error from where rustc placed it, in source columns. The guess was needed only to refuse code that fails when its own file's text changes, a constant over `include_str!` of the mutated file. Each of the five rounds of that rule found it admitting a fake or refusing a real mutant: the reviews of 41a54b6, 47f423d, 75e5eeb and da58409, and this run.

Not removable at the root: in full, by any rule of the floor. The floor stops placing errors. An unviable mutant counts when its build failed with an error whose code is another than a constant's evaluation, E0080, the way every reader of a source, a position or the environment fails as it compiles (`evidence` in `.github/scripts/lib/mutants-floor.mjs`). The floor also refuses what rustc read that it did not judge, from the baseline's dep-info: files of any name and variables (`depInfoReads`). And it refuses, by their tokens, the readers dep-info cannot show, a caller's tokens at every position that names a macro, an import or an attribute, and a shebang or a frontmatter (`treeReads`). Held by review only: a value a constant computes from its own source, position or environment that reaches a type and fails there; a macro arm that matches the mutated tokens and expands to a type error; and the lexer's agreement with a rustc release that adds syntax.

Guard: the policy check named above holds a binary operator refused at an operand, from the real run, among the outcomes that count, and a constant's evaluation alone among those that do not. The checks beside it, "the Mutants floor refuses code that reads its own source as it compiles, by its token, file and line" and "the Mutants floor refuses what rustc read as the tree built that it did not judge, by rustc's dep-info", hold each fake the column rules met and each the first review of 8297b48 built.
