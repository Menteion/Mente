---
id: smt-drop-approval-record
status: deferred
trigger: once the Kernel-Slower waiver's record has merged, so that both waivers take one form
type: chore
affectedFiles: [compiler/mente-cli/src/smt_independent.rs, compiler/mente-cli/src/records.rs, .github/workflows/smt.yml, .github/CODEOWNERS, .github/scripts/lib/gate-files.mjs, .github/scripts/policy/pins.mjs, docs/design-review.md, briefs/smt-drop-approval-record.md, briefs/archive/smt-drop-approval-record.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Hold each Smt-Drop trailer to a record its owner approves

## Intent

An `Smt-Drop: <file> <function> <obligation>: <reason>` trailer of a commit between the base and the run lets the SMT cross-check pass an obligation Tier 1 no longer proves (`compiler/mente-cli/src/smt_independent.rs`, `Waiver::read`; the job "Tier 1 against Z3" in `.github/workflows/smt.yml`). Nothing holds who approves it: code-owner review fires for code-owned paths, not for commit messages, so a pull request that touches only `compiler/` can carry a trailer that drops a proven obligation from the cross-check, and no review of the code owner's is asked. The Kernel-Slower waiver had the same gap and closed it by construction: a trailer stands only with a record its change adds in a code-owned directory, `perf/waivers/<key>.md` (`perf/README.md`, "The instruction gate's waivers"). When this round is done, an `Smt-Drop` trailer stands only with a record its change adds in a code-owned directory of its own, named by a key, naming the file, the function and the obligation exactly as the trailer does, with why the obligation is no longer proven and what would prove it again; a trailer with no such record, a misshapen record, and a record no trailer names each fail the job.

## Negative Scope

- No change to the trailer's form, or to which obligations the cross-check compares.
- No change to the Kernel-Slower waiver.

## Invariants

- [ ] A record the base already holds waives nothing again, as for Kernel-Slower.
- [ ] `node tools/quick.mjs` passes before the push.

## Acceptance Criteria

- [ ] The records' directory is a kind of `compiler/mente-cli/src/records.rs`, the code owner's in `.github/CODEOWNERS`, and in the policy's gate files.
- [ ] A test plants a trailer with no record and sees the cross-check fail, and one plants a record no trailer names.
- [ ] The job reads only the records the change adds, against the base's checkout it already has.
- [ ] The register entry `smt-independent-encoding`, or one of its own, says how a drop is approved.
