---
id: nightly-findings-annotated
status: deferred
trigger: when pull request 264 or 265 has merged, so that a slot for it is free
type: chore
affectedFiles: [compiler/mente-cli/src/annotate.rs, compiler/mente-cli/src/fuzz.rs, compiler/mente-cli/src/main.rs, compiler/mente-cli/src/mir_run/differential.rs, briefs/nightly-findings-annotated.md, briefs/archive/nightly-findings-annotated.md, docs/escapes/claim-of-an-empty-array-unread.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
---

# Name each finding of a nightly in its alarm

## Intent

The nightlies "Generated programs" and "Fuzz" were red from 2026-11-30, and the alarm's issue was commented each night, but each comment carried only the job's exit code, so nobody read what failed for eleven days (`docs/escapes/claim-of-an-empty-array-unread.md`). When this round is done, each finding of a nightly run is a line the run's page and the alarm's issue show: the generated-program comparison and `mn fuzz` each write, under GitHub Actions, one `::error::` annotation for each of their first ten findings, with its seed, its function and the line it panicked or differed at, escaped so that no program text can form a workflow command.

## Negative Scope

- No change to which nightlies run, or when.
- No change to the alarm's issue, its opening or its closing.

## Invariants

- [ ] No file of `.github/` changes: the alarm already links the run, whose page shows the annotations.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] `compiler/mente-cli/src/annotate.rs` writes the annotations, and a test holds its escaping and its limit of ten.
- [ ] The ignored generated-program comparison and `mn fuzz` call it on their findings.
- [ ] The escape record `claim-of-an-empty-array-unread` names this round's pull request.
