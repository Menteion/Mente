---
id: recovery-after-a-failed-head
status: active
type: defect
affectedFiles: [compiler/mente-syntax/src/body.rs, conformance/grammar/**, briefs/recovery-after-a-failed-head.md, briefs/archive/recovery-after-a-failed-head.md]
protectedFiles: [CLAUDE.md, .github/**]
---

# Recover from a failed head of a `while` or an `if` by one policy

## The Defect, Measured

Measured by the review of pull request 272, at its head `55ca6f8d`:

```text
while {
  x
  let y = 1
  val z = x as u16
}
```

This reports `E0110`, then `E0126` on line 6. `let y = 1` is neither reported nor parsed.

The program is refused either way, so only the quality of the diagnostics suffers. In a smaller
program the dumped tree holds `(while <error> {x})`, so the block's second statement is gone from
the tree. The behaviour is older than pull request 272.

## Root Cause

After a failed head, `recovering` runs on from the head into the block's first statement. The
block's own loop then calls `skip_statement` after that statement. `skip_statement`
(`compiler/mente-syntax/src/body.rs`) does not stop at a newline on its first token, so it swallows
the next statement whole.

`if` and `while` also recover differently from the same failure:
- `Parser::if_expr` pushes an empty block and skips the block;
- `while` reads the block.

So the scope of recovery depends on where the failure stands, not on the construct.

## Intent

One recovery policy for a head that fails, the same for `if` and `while`. Either:
- the block's `{` is the point that ends recovery, so that the block's statements are parsed and
  reported as any others are; or
- the block is skipped whole, as `if` does today.

The first says more of the program, and is recommended.

`test_an_idiom_met_while_recovering_is_not_reported` then covers the heads of both constructs. A
conformance program under `conformance/grammar/` holds the program above, with every diagnostic it
should report, in order.

## Negative Scope

- No change to what is reported for a head that does not fail.
- No change to `Parser::note`'s silence while the parser recovers, nor to the first dropped note
  it holds (`Reported::hold`).

## Invariants

- [ ] The program above reports `E0110` and then `E0118` for `let y = 1`, with the rest as the policy reads it, in a conformance program.
- [ ] A failed head of an `if` and of a `while` recover by the same policy, which a test of both holds.
- [ ] `test_an_idiom_met_while_recovering_is_not_reported` covers the heads of both constructs.
