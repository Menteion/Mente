---
id: clause-followups
status: deferred
trigger: when pull request 272 (fuzz-findings) has merged
type: chore
affectedFiles: [compiler/mente-sema/src/tier1.rs, compiler/mente-sema/src/names.rs, compiler/mente-sema/src/conditions.rs, compiler/mente-codegen/src/lower.rs, compiler/mente-cli/src/mir_run/coverage.rs, compiler/mente-cli/src/mir_run/generate.rs, compiler/mente-syntax/src/tree.rs, compiler/mente-syntax/src/lib.rs, conformance/**, briefs/clause-followups.md, briefs/archive/clause-followups.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Three follow-ups of the clause and control work, outside its class

## Intent

The reviews of pull requests 272 and 273 found three things outside the class each one closes.
Each is low, and none lets a wrong program through: two fail closed, and one refuses a program it
could accept.

- **A function's measure of no value is refused at its calls (`E0507`).** Tier 1 proves a
  loop's `decreases` that reaches `todo` or `unreachable` on every path: the measure traps where
  it is evaluated (`core-calculus.md` item 9), and the loop never runs on with it. A function's
  own `decreases`, written the same way, is reported `E0507` at each call of the function from
  another function instead ("the measure ... is negative at this call"), since that call's
  measure is read as a value that must not be negative. Its recursive calls are not reported: the
  measure on entry is no value, and the state after it is empty. So `pub fn r(n: u8) -> u8
  decreases todo("m") { if n == 0 { 0 } else { r(n - 1) } }` alone passes `mn check`, and adding
  `pub fn c(n: u8) -> u8 { r(n) }` gives one `E0507` at `c`'s call (`core-calculus.md`
  says "at its calls"). The two clauses then mean different things for one form. Read a measure
  of no value alike in both: one function that says whether a measure gives a value, read by the
  loop's check and the call's. Add a conformance program with a trap in a function's
  `decreases` that is called from another function, with its goldens, and the generator rule
  that reaches it.
- **The clause positions are listed in five places (T1 of the verification of 273).** `names.rs`,
  `conditions.rs`, Tier 1, the lowering and the coverage detector each name where a clause
  stands, and the detector does it with a wildcard (`a_clause_leaves` in `coverage.rs` matches
  `StmtKind::While { invariants, decreases, .. }`), so a clause field added to a loop would be
  missed there without a compile error. Write one `Tree::clauses` (or a helper of `FnSyntax`)
  that names every clause position with no wildcard, and have every one of them read it.
- **`loop_targets` reads a loop kind with `if let` (T2 of the verification of 273).** In
  `tree.rs`, the `Control::Loops` arm of `Tree::loop_targets` takes `StmtKind::While` with an
  `if let` and skips anything else. A future loop kind classified `Loops` would have its children
  skipped. Its jumps would then target nothing, which the checker refuses (`E0208`, `E0237`), so
  this fails closed. A `match` on the kind with no wildcard makes it a compile error instead.

## Invariants

- [ ] A trap in a function's `decreases` and in a loop's is checked alike: the conformance program, whose function with such a measure is called from another function, passes on all three paths with its goldens, and no `E0507` is reported for it (it is reported today, at that call).
- [ ] Every reader of the clause positions reads the one helper, and no match over a statement kind that names a clause has a wildcard (a planted clause field fails to compile in each).
- [ ] `Tree::loop_targets` matches every kind its `Loops` arm can meet with no wildcard.

## Negative Scope

- No change to which leaves a clause may hold: that is `clauses-leave-nothing`, decided and done.
- No change to `Control` or its readers beyond the loop kind's match.
