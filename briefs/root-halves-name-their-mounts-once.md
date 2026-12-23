---
id: root-halves-name-their-mounts-once
status: deferred
trigger: when a change next touches what sandbox-root.sh or step-root.sh runs
type: chore
affectedFiles: [benchmark/harness/sandbox-root.sh, benchmark/harness/step-root.sh, benchmark/harness/harness.test.ts, benchmark/harness/build.ts, .github/scripts/policy/sandbox.test.mjs, .github/scripts/policy/pins.mjs, briefs/root-halves-name-their-mounts-once.md, briefs/archive/root-halves-name-their-mounts-once.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Let bash hold the path a root half sources

## Intent

Each root half checks the SHA-256 of the file `$MOUNTS` names and then sources it. The harness test
holds each assignment written `MOUNTS=` or `MOUNTS+=`, and no other form: `read -r MOUNTS`,
`printf -v MOUNTS` or `for MOUNTS in` between the check and the source would pass it (F8 of the
review of pull request 289). The scripts' pins and review hold those today. One more spelling in the
test would be a denylist. `readonly MOUNTS=...` in both halves makes bash itself refuse every later
assignment, whatever its form. It changes what runs as root, so it waits for a change that already
has that code tried on the runner.

## Invariants

- [ ] In both root halves `MOUNTS` is read-only from its first assignment on.
- [ ] A plant that gives it another value after the check, by a form the harness test does not read, ends the half before it sources anything.

## Negative Scope

- No new spelling in the harness test.
