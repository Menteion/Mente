---
id: range-type-under-identity
status: deferred
trigger: once pull request 264, which names each check by its identity, has merged
type: chore
affectedFiles: [compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/tier1/smt.rs, compiler/mente-codegen/src/lower.rs, compiler/mente-cli/src/identity.rs, compiler/mente-cli/src/smt_independent.rs, briefs/range-type-under-identity.md, briefs/archive/range-type-under-identity.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
---

# Erase a narrowing only where Tier 1 proved it into the type the lowering checks

## Intent

Before pull request 264 the lowering found Tier 1's proof of a check by its kind, span and tag, and the tag of a narrowing named its type (`Tag::Into`): a proof of a narrowing into one type could never erase a narrowing into another. Pull request 264 keys a check by its identity alone, `CheckId`, the node that performs it and its role ([`check-identity`](../docs/design-review.md#check-identity)). That holds that one node lands once, so two narrowings never share an identity. It does not hold that Tier 1 and the lowering derive the same target type for that one landing, which each does by itself. The final pass on pull request 264 compared the derivations role by role and found them equal wherever Tier 1 records an obligation, so nothing is wrongly erased today; but the second job the type did in the key has no guard now, and a drift in either derivation would erase a check of another type than the one proved.

When this round is done, an `Obligation` of a narrowing carries the type it narrows into as a type, not only in the text of its `detail` ("into `u8`"), and `Lower::proven` in `compiler/mente-codegen/src/lower.rs`, for a narrowing, takes the type it is about to check and keeps the check unless the obligation's type is that type. The lookup then denies by default on the type as on the identity.

## Negative Scope

- No change to the identity of a check, or to which obligations Tier 1 records.
- No change to the golden files: the types agree today.

## Invariants

- [ ] `test_each_check_has_its_own_identity_and_its_one_obligation` and its generated twin pass.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] A test plants an obligation of a narrowing into one type, proven, under the identity of a narrowing the lowering makes into another, and sees the check kept; without the comparison it is erased.
- [ ] `name_of` in `smt_independent.rs` and Tier 1's query headers read the obligation's type, not its `detail` text, where they name a narrowing's type.
