---
id: generator-mixed-sides-claim
status: deferred
trigger: once pull request 264, which adds the generator's rule of a compound with a right side of mixed types, has merged
type: chore
affectedFiles: [compiler/mente-cli/src/mir_run/generate.rs, briefs/generator-mixed-sides-claim.md, briefs/archive/generator-mixed-sides-claim.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
---

# Make the generator's mixed-side rule leave every other statement as it was, or say what it changes

## Intent

Pull request 264 added a rule to the program generator, `Gen::mixed_side` in `compiler/mente-cli/src/mir_run/generate.rs`, which gives a compound assignment a right side of mixed types. It draws from its own stream, the field `mixed_sides`, whose doc says that so "every other program and statement is written as it was before the rule". Its verification found that this is not exact:

- `mixed_side` runs before `divisor(v, false)`, and the side it gives changes what `divisor` draws from `rng`, so the statements after it can be written otherwise;
- with a signed value the rule can lead to a statement being dropped.

The doc of `live_compound` claims something narrower, "only a body that holds it", which is closer to true. When this round is done, either the rule leaves the main stream as it was, for instance by deciding the side after the divisor or by drawing the divisor's values from the main stream first, and a test holds it, or the field's doc states what the rule changes and the claim is gone.

## Negative Scope

- No change to which constructs generated programs reach, or to the coverage table's rows.

## Invariants

- [ ] `test_generated_programs_reach_every_construct_of_the_grammar` passes.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] If the claim is kept: a test generates programs over a range of seeds with the rule's chance at zero and at its value, and finds every statement outside the rule's own written alike.
- [ ] If it is not: the field's doc says which statements the rule may change, and no doc in `generate.rs` claims more.
