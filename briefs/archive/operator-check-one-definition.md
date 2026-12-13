---
id: operator-check-one-definition
status: archived
type: refactor
affectedFiles: [compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/wide.rs, compiler/mente-sema/src/types.rs, compiler/mente-sema/src/literals.rs, compiler/mente-sema/src/always_traps.rs, compiler/mente-sema/src/frames.rs, compiler/mente-sema/src/structs.rs, compiler/mente-codegen/src/lower.rs, compiler/mente-interp/src/int.rs, compiler/mente-interp/src/eval.rs, compiler/mente-cli/src/fuzz.rs, compiler/mente-cli/src/mir_run/coverage.rs, compiler/mente-cli/src/mir_run/generate.rs, compiler/mente-cli/tests/lints.rs, briefs/operator-check-one-definition.md, briefs/archive/operator-check-one-definition.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
integrity: sha256-e3f055f7eedcbc2c1f6817803af97048e22e406410ac76bde90dc157b6dc9626
---

<!-- spec-brief:banner -->
> **Archived 2026-12-13.**
> Recorded at commit `02afb5b`.
> The body below describes the tree before execution and is not maintained.
<!-- /spec-brief:banner -->

# Read the operator's 128-bit check from its one definition everywhere

## Intent

Pull request 264 made `Int::checked_at_operator` in `compiler/mente-sema/src/types.rs` the one definition of the 128-bit type an operation is checked against at its operator (`core-calculus.md`, item 4): a fact of its operands' types, not of its own type. Tier 1's `match` scrutinee, the lowering's operator checks and the coverage table read it. Two readers still spell it by hand, `[..].find(|t| t.bits == 128)` over the operands' types:

- `binary` in `compiler/mente-sema/src/tier1.rs`, where the `Result` obligation of a 128-bit operation is recorded. A drift there records an obligation the lowering does not look up, or the reverse; both keep the check, so it fails safe.
- `operation` in `compiler/mente-sema/src/wide.rs`, the static range of an operation. A drift there gives the operation another machine type: a wrong value with no check, which no guard names.

The final pass on pull request 264 found both equal to the definition today. When this round is done, both call `Int::checked_at_operator`, and a guard keeps a new hand-written copy from appearing.

## Negative Scope

- No change to which operations are checked at their operator, or to any golden file.
- No change to `Int`'s other readers (`operand_type`, `type_of_its_own`, `holder`), which answer other questions.

## Invariants

- [x] The golden files are unchanged: the two copies equal the definition today.
- [x] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [x] `tier1.rs` and `wide.rs` read `Int::checked_at_operator`.
- [x] A copy cannot come back, closed by type where it can be: the width of the checker's `IntTy` is private to `types.rs`, and a reader outside it asks the method named for its question, so a copy written from the width does not build, in any crate. Planted: the copies of `wide.rs` and of Tier 1, the latter as `128 == t.bits` over `|&t|`, fail to build.
- [x] Where a reader stays outside the type, the lowering, which gives MIR its machine types and their public width, `test_every_reading_of_a_width_is_listed_with_its_question` in `compiler/mente-cli/tests/lints.rs` default-denies every reading of a width in `mente-sema` and `mente-codegen`, in any spelling of a field, a width method by call or by path, or an integer type's `BITS`, listed by file, function and count with its question. Planted: a copy over `shift_amounts` in Tier 1, a helper `is_wide` in `types.rs`, and copies in the lowering through MIR's width and through `u128::BITS`, each fail it. Held by review only, as its doc says: a copy that reads no width, such as one comparing a type's largest value. The reference interpreter derives a width from a type's range by itself, by the independence rule.
- [x] Every match from a `Ty` to its integer types reads `Ty::as_int`, or `Ty::operand_type` beside it.
