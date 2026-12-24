---
id: every-fix-keeps-the-value
status: active
type: defect
awaits: [docs/design-review.md#self-verifying-fixes, docs/design-review.md#every-fix-keeps-the-value]
affectedFiles: [compiler/mente-sema/src/**, compiler/mente-sema/tests/**, compiler/mente-syntax/src/body.rs, compiler/mente-syntax/src/tree.rs, compiler/mente-syntax/src/diagnostics.rs, compiler/mente-syntax/src/lib.rs, compiler/mente-syntax/src/producer.rs, compiler/mente-interp/tests/**, compiler/mente-cli/src/catalogue.rs, compiler/mente-cli/src/fuzz.rs, compiler/mente-cli/src/main.rs, compiler/mente-cli/src/mir_run.rs, compiler/mente-cli/src/mir_run/**, compiler/mente-cli/tests/lints.rs, compiler/mente-cli/tests/golden/**, conformance/**, spec/diagnostics.md, spec/core-calculus.md, spec/ghost-contracts-and-totality.md, spec/philosophy.md, docs/design-brief.md, docs/design-review.md, docs/escapes/**, briefs/every-fix-keeps-the-value.md, briefs/archive/every-fix-keeps-the-value.md]
protectedFiles: [CLAUDE.md, .github/**]
---

# Compare what a fix leaves with what its program meant

## Reproduction

Measured at 12e9267b, the head of pull request 282 when this brief was written, with `node tools/mn.mjs check --json`, each fix's edits applied, and `node tools/mn.mjs run --call` on the interpreter. Every fix here is a `suggestion`, so none is applied unread. In the programs, `take(n: i64)` has `requires n > 0` and gives `n`; `small` takes an `n: i64[0..=9]` and gives `n`; `bump(mut b)` sets `b` to 7 and gives 5.

- **Tier 1's `guard`, for `E0504` and `E0502`** (`emit` and `guard_edit` in `compiler/mente-sema/src/tier1.rs`) goes before the whole statement, whether or not the statement reaches the check.
  - `val r: bool = c and take(b) > 1`: `f(false, 0)` means `false`, since `take` is never called. With `guard b > 0 else { todo(...) }` before the statement it traps, and the fixed program passes `mn check`. `c and small(b) > 1` does the same for `E0502`.
  - `var b: i64 = y`, then `val r: i64 = bump(mut b) + take(b)`: `f(0)` means 12, since `take` reads the 7. The guard reads `b` before `bump` writes it, and `E0504` stays, so this fix does not repair its program either.
- **`E0218`'s "remove"** (`compiler/mente-sema/src/names.rs`) deletes the whole statement, the initializer included. With `var b: i64 = y`, `val unused = bump(mut b)` and then `b`, `f(1)` means 7. Once the statement is gone, and `E0219` has made `b` a `val` as it then asks, it gives 1.
- **`E0227`'s "pass the arguments by position, in the order of the parameters"** (`construct` in `compiler/mente-sema/src/check.rs`) deletes the names and keeps the written order. With `sub(a, b)` giving `a - b`, `sub(b: 1, a: 5)` means 4 and becomes `sub(1, 5)`, which passes `mn check` and gives -4.
- **`E0126`'s "remove the cast"** (`cast` in `compiler/mente-syntax/src/body.rs`) deletes from the end of the value's span, which leaves out its closing parenthesis. `(a + b) as i64` becomes `(a + b`, which is `E0111`; `a as i64` becomes `a`, as it should.
- **`E0222`'s binding ahead of an expression body** (`fix` in `compiler/mente-sema/src/wide/hoist.rs`) finds the `=` before the body with `rfind('=')` over the text. Where a comment that holds an `=`, such as `// the cube = 3`, stands between the two, the edit starts inside the comment, and what it leaves is `E0111`. The place is to come from the tree or the tokens, never from a search of the text.

## Intent

Item 4 of [`diagnostics.md`](../spec/diagnostics.md) promises that a `machine-applicable` fix keeps what the code means, and asks of a `suggestion` only that it repair its module. [`self-verifying-fixes`](../docs/design-review.md#self-verifying-fixes) has the compiler check a machine-applicable fix again, which shows that the module then checks, not that it means the same. So a fix that checks clean and changes what the program does passes every test, and the class is a fix whose effect on the program's values nobody compares. When this round is done, that comparison is made for every fix any check offers.

One `Implemented` claim of item 4 was false when this brief was written: "Every suggestion a check offers is tested to repair its module". `E0126`'s fix for `(a + b) as i64` and the guard for `bump(mut b) + take(b)` leave a module that does not check. The test behind the claim, `test_suggested_fixes_repair_the_module` in `compiler/mente-sema/src/lib.rs`, applies the fixes of a list written by hand, of layouts, bit fields and one signature, and nothing holds that list to the codes that offer a suggestion.

The instrument is `compiler/mente-interp/tests/wide_fixes/main.rs`, which does it for `E0222`: it applies each fix offered, runs the program it leaves, and compares the result with a value worked out by hand from the text. It is widened to every code, the `machine-applicable` fixes first, since item 4 already promises those.

The round started with a design page, reviewed before any code, which settled the two questions below.

The design's first candidate makes the comparison in the compiler, for every code at once: apply the edit in memory, check the result with the checker itself, and offer the fix only where every literal's type, every operation's `Check` and every type an operation works in are what they were, but for the change the fix is meant to make. It is `self-verifying-fixes` asked of meaning. The walk of `hoist.rs` repeats the checker's typing rules, so each rule it lacks is a wrong fix, as the review of pull request 282 found twice; the candidate could delete `follow`, `goes_through`, `goes_from` and `met`. The page also says what the candidate cannot see, such as the order of evaluation, and what holds that.

Where the walk stays, `follow` gets one way out that says yes, so that no third one can forget to ask whether a literal below loses its type; it has two today, and each asks. The first `needs_a_literals_type` question of `keeps_types` then goes: every yes of `follow` already asks it of an expression that holds the operand, so no program tells whether it stands.

- **What a suggestion must keep, or must say it changes.** Item 4 then states the answer.
- **What the test compares with** when the first program is refused and so never ran. A value worked out by hand is one answer. Another is the same program with only the refused rule taken out, such as `take` without its `requires`, which gave the 12 above.

The design page is approved and its decisions are in [`every-fix-keeps-the-value`](../docs/design-review.md#every-fix-keeps-the-value) (Norman, 2026-12-22). The work is three pull requests:

1. **The producers.** The order of evaluation and the effects of an expression are each defined once, and every wrong fix known is mended or withheld, with its test and its record. No gate yet.
2. **The gate.** Every fix is applied and checked again before it is shown, and states which of the page's seven differences it makes. `E0508`'s suffix becomes a suggestion, and is asked of the checker as the suffix of `E0233` is, by `compiler/mente-sema/src/asked.rs`: it states a type its literal's neighbours then take. `E0218`'s message about the check a removed value loses is written once the function is typed, from the narrowing the checker records, and no longer from the declared type alone.
3. **The comparison.** The gate compares the two trees by that difference, and the walk of `hoist.rs` goes, with `needs_a_literals_type` and what is like it; `asked.rs`, which types the function again for four codes, is where it starts.
   One case is to be weighed there. `unreachable` in the place of `b / 0` in `b / 0 + 1` types the `1` again, though no run reaches it, and the fix is withheld for it. An exemption for what is never reached has a hole where a function has two operations that always trap. In

   ```text
   ~(if c { b / 0 } else { _ = d / 0
     5 })
   ```

   with a `u8` `b`, both fixes taken leave the `5` never reached, so both would be offered. An author who takes the first alone, and changes `d / 0` to `d / e` by hand, reaches the `5`, now an `i64`, and 250 becomes -6. "Never reached" would also be a new fact to define: `ends` says whether an expression ends once it starts, not whether it starts.

   Two things are left for its instrument, both from the last review of the first pull request. No generated program of `kept_values` turns on a shift: with `<<` planted among the exact operators of `asked.rs`, only the row written by hand fails. And a `match` with an `E0230` and an `E0232` offers both fixes, each of which withholds the other once it is taken; an author who works both in by hand from the one old output can still change a value, so the comparison is to ask of the two together, or the message of each is to say that they do not go together.

The guard's place follows from the first answer: where the check is reached only under a condition, or after an effect, the guard is offered where it holds, or not at all.

Found on the way, for a change of its own, since this round changes no program the checker accepts: `mn check` passes `pub trait g {}` beside `pub fn g(b: u8) -> u8 = b`, and `pub trait P {}` beside `pub struct P { a: u8 }`. Item 13 of [`core-calculus.md`](../spec/core-calculus.md) has a module declare a name once, and names functions, structs and enums; it says nothing of a trait, so whether a trait is one more is to be written there first, and then `E0228` reports it.

## Negative Scope

- No change to which programs the checker accepts: only the fixes, their messages and their applicability.
- What `E0222`'s fixes promise, in item 4 of `core-calculus.md`, stays as it is; how the checker holds to it may change.
- `E0504`'s guard that repeats a clause that traps stays with the brief `checked-negation-followups`.

## Invariants

- [ ] No fix becomes `machine-applicable` in this round.
- [ ] The tests of `wide_fixes` still pass, with their shapes and values as they are.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] The design page has answered both questions and passed its review before the first change of code, and item 4 states what a suggestion keeps.
- [ ] A code that offers a fix and has no program in the instrument fails it, so that a new fix cannot come without its comparison.
- [ ] Each case above is a program of the instrument, seen to fail before its fix is mended, and each fix then keeps the value, says what it changes, or is not offered.
- [ ] Each case above has its record in `docs/escapes/`, with the instrument as its guard. The records of `E0126` and of the guard name `test_suggested_fixes_repair_the_module` as what missed them, and what it lacked.
- [ ] No fix's edit is placed by a search of the source's text.
- [ ] Item 4's claim that every suggestion is tested to repair its module is true, with the instrument as its evidence, or is reworded where the design page finds that it asks too much.
