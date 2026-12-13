---
id: operator-check-one-definition
status: archived
type: refactor
affectedFiles: [compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/wide.rs, compiler/mente-sema/src/types.rs, compiler/mente-codegen/src/lower.rs, compiler/mente-cli/tests/lints.rs, briefs/operator-check-one-definition.md, briefs/archive/operator-check-one-definition.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
integrity: sha256-ac700ce3b99f8921b9204a46c94a6bd6d29d62a3dd7e8478fc96b7b241a6e78a
---

<!-- spec-brief:banner -->
> **Archived 2026-12-13.**
> Recorded at commit `24e7641`.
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
- [x] A test in `compiler/mente-cli/tests/lints.rs` fails on a file of the compiler, `types.rs` aside, that compares a type's width with 128 over `operand_type` or the operands' types, and names the method to call. Planted: the copy in `wide.rs` restored fails it.
- [x] The lint reads the crates that must read the one definition, `mente-sema` and `mente-codegen`, and the form each copy took, a type picked by its width being 128; the reference interpreter, which derives its own by the independence rule, and the program generator, an instrument with its own classes, are outside it, and its doc says so.
