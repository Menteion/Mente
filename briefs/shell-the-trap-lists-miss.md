---
id: shell-the-trap-lists-miss
status: deferred
trigger: when a change next adds a line to TRAP_TEXT, or a shell file named otherwise than .sh, .yml or .yaml
type: chore
affectedFiles: [.github/scripts/policy/sandbox.test.mjs, .github/scripts/policy/pins.mjs, briefs/shell-the-trap-lists-miss.md, briefs/archive/shell-the-trap-lists-miss.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Hold what the lists of trap lines leave to review

## Intent

The policy lists each line it reads as shell that holds the word `trap`, a comment's too
(`sandbox.test.mjs`): `TRAP_LINES` those the handler rule reads, `TRAP_TEXT` those that set nothing
it has to read. The verifications of pull request 283 left three gaps that review alone holds:

- nothing checks that a line of `TRAP_TEXT` sets no handler of a signal (its T1);
- `isShell` reads a first line such as `#!/bin/bash` only where the file's name has no extension, so
  a new `x.bash` would not be read (its T2). No such file is tracked;
- the lists know a word by what stands beside it, and a character of `IFS` can join it to its neighbour
  (T1 of the last verification): with `-` in `IFS`, `${none:-command-trap-h-TERM}` sets the handler,
  and with `#` in it, a line `#. file` below `${none:-command` sources a file. No honest edit writes
  this. A pattern for it would be one more spelling, so none is asked for here: what would close it is
  reading a value of `IFS` other than the default as a word of the lists.

## Invariants

- [ ] A line of `TRAP_TEXT` that would set a handler of a signal other than EXIT in the shell that runs it is refused, unless it is an assignment of a text.
- [ ] Every tracked file whose first line names a shell is read, whatever its name.
- [ ] Each has a plant that fails without it.

## Negative Scope

- No change to the grammar of `handler-region.mjs`.
