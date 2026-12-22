---
id: operator-questions-of-given-operands
status: deferred
trigger: when pull request 282 (checked-negation-operand) has merged
type: chore
affectedFiles: [compiler/mente-codegen/src/lower.rs, docs/escapes/operator-typed-before-its-operand.md, briefs/operator-questions-of-given-operands.md, briefs/archive/operator-questions-of-given-operands.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Ask an operand's type and range only of an operand that gave a value

## Intent

`operand::Given` in the lowering is an operand that gave a value, and the functions that choose the type an operator works in, `Lower::worked_in` and `Lower::binary`, take nothing else. The questions they are made of, `int_of`, `taken`, `checked_at_operator` and an operand's `interval`, still take a bare `ExprId`. The review of pull request 272 planted three arms that ask one of them before they lower their operands (unary `-`, `*` and `^`). All three compiled, and each refused a program the checker accepts. The sweep of an operand of no type under every operator and the generator's test caught them; the type did not.

When this round is done, `int_of`, `taken` and `checked_at_operator` take `&Given`, and an operand's range is asked of a `&Given` by a function of its own. `interval(ExprId)` stays for an expression's own range. An arm that asks an operand's question too early then does not compile.

## Negative Scope

- No change to the MIR of any program, and none to which programs the lowering takes.

## Invariants

- [ ] Every golden file is unchanged.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] Each of the review's three plants no longer compiles.
- [ ] The doc comment of `Given` and the escape record say what the type then holds.
