---
id: fix-gate-followups
status: deferred
trigger: when every fix is compared with what its program meant (briefs/every-fix-keeps-the-value.md, its third pull request)
type: chore
affectedFiles: [compiler/mente-sema/src/gate.rs, compiler/mente-sema/src/gate/**, compiler/mente-sema/src/asked.rs, compiler/mente-sema/src/asked/**, compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/tier1/**, compiler/mente-interp/tests/kept_values/**, spec/diagnostics.md, docs/language-card.md, benchmark/control/odin.md, briefs/fix-gate-followups.md, briefs/archive/fix-gate-followups.md]
protectedFiles: [CLAUDE.md, .github/**]
---

# Follow-ups of the gate every fix goes through

## Intent

The first review of the gate (`compiler/mente-sema/src/gate.rs`; `spec/diagnostics.md`, item 4) found these beside the ones its pull request mends. Each is low: no wrong fix is shown as machine-applicable, and applying what is shown brings the program to the end in more steps than it needs, or in a step the next check corrects.

- **The next error of the same code slides into the first one's place.** `g(a).unwrap().unwrap()` and `a as u8 as u16` each hold two errors of one code. The first fix deletes text, so the second error, moved by the edit, stands where the first one stood, and the gate reads it as the first one still there. The first fix is not shown, and its message says that the program would still be refused there; the second is shown, and the next check shows the first. `ruling` asks only whether an error of the fix's own code stands at its place. Ask first whether that error is another one reported before the edits, moved to where the edits put it.
- **The guards of an expression body, or of a value of a `match` arm, never stand together.** Each guard's edit carries the braces that make the expression a block, so two different ones write the same braces, `stand` (`compiler/mente-sema/src/asked/guards.rs`) refuses the pair, and each different guard costs a proof of its own. `= g(a) & g(b) & g(c) & g(d) & g(e) & g(h)`, with a `requires` on `g`, shows guards for the first four calls, and the same value in a block shows all six. The message says that the others are not checked, and one guard applied makes the body a block. Mend it at the root: one edit for the braces and one line for each guard, so that the braces are written once for all of them.
- **Guards that together leave no run count what follows them as proven.** A guard that always traps, such as the one offered for `g(9)` with `requires a < 5`, or two that contradict each other, `a < 3` and `a > 5`, leave nothing that reaches the code after them. Tier 1 then reports no obligation there, and the gate takes a later guard to discharge its own: `val z: u8[0..5] = ps[0].n` is offered `guard ps[0].n < 5`, which alone leaves its `E0502`. The spec names this as a known limit. Mend it at the root: Tier 1 says that nothing reaches a place, and the gate counts no such obligation as proven, but proves it again behind the guards that leave it a run.
- **The declarations of a module share one limit.** The gate reads an item again for a fixed number of its fixes (`MOST`), and all the declarations of a module are one item, since they are checked together. A module of many `@layout` structs that each lack one attribute gets a fix for the first of them, and "mend the others first" for the rest. A limit for each declaration keeps the cost bounded by the text's length, if a reading of one declaration costs no more than that declaration.
- **A function whose header has an error with a fix has the whole file split again.** `by_item` (`compiler/mente-sema/src/gate.rs`) splits the text it is given into items. `declarations` calls it with the whole file, through `contracts`, once for each function whose header has such an error (`E0311`). So the time grows with the square of those functions: 97, 298 and 1,100 ms in debug at 200, 400 and 800 functions, of which the split's share is not measured. The session does not have it, since it passes the item's own text (`incremental.rs`). Mend it as the parser's errors are: `lib.rs` hands them to the gate in one call, each function's apart, so that the module is split once and nothing else is shared. The errors of two headers in one item must not share the limit `MOST` or the errors known before a fix, which `test_the_fixes_of_a_function_are_asked_without_those_of_another` holds of the parser's errors. The cost is held by a row of `compiler/mente-sema/src/gate/growth.rs`.

One more is of the language card, whose sentence on `guard` changed with the gate:

- **The card has no room for another word.** It stands at the floor of the size rule that `test_the_control_document_is_the_size_of_the_language_card` holds between it and `benchmark/control/odin.md`. The next sentence the card gains needs the control document to grow with it, by content that helps the control agent, never by padding.

## Negative Scope

- No change to what a fix writes, nor to which fixes a check proposes.
- No change to the limits' purpose. The gate reads an item for at most `MOST` sets of edits and once for all the machine-applicable ones together, and starts no proof of guards once those before it took twice the steps of the first proof, or `FLOOR` where that is more. Beside the readings and the proofs, what it does for an item grows with the square of the item's errors, since each fix asks of each error left, and never with the cube (`compiler/mente-sema/src/gate/growth.rs`).

## Invariants

- [ ] Each shape above is a row of the gate's tests, or a mistake planted by `compiler/mente-interp/tests/kept_values/planted.rs`, seen to fail before its mend.
- [ ] `spec/diagnostics.md` item 4 drops the known limit with the mend of the third.
- [ ] The CI job "Tier-1 latency" stays within its target.
