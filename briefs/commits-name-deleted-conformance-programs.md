---
id: commits-name-deleted-conformance-programs
status: deferred
trigger: when the Manager's queue reaches it and Norman approves its change to .github/
type: chore
affectedFiles: [.github/scripts/lib/commits.mjs, .github/scripts/policy/commits.test.mjs, briefs/commits-name-deleted-conformance-programs.md, briefs/archive/commits-name-deleted-conformance-programs.md]
protectedFiles: [CLAUDE.md, spec/**, compiler/**, conformance/**, .github/workflows/**]
---

# Make a pull request that deletes a conformance program name it in its body, and say why

## Intent

Pull request 225's second round took `conformance/grammar/chain_within_the_limit.mn`, a valid program at the nesting limit, out of the suite, and said so only in the message of the commit that did it (c05e5d26). Its review read the deletion there and nowhere else, and the bug the program had found, threads that ran the phases on the system's default stack, stayed in the code until the next round (the escape `program-at-the-limit-left-out-of-the-suite`).

A conformance program is a fact about the language that every execution path is held to. Deleting one takes a check away, and nothing asks the author to say so where a reviewer reads. When this round is done, the Commits check refuses a pull request whose diff deletes a file under `conformance/`, unless its body names each such file and, beside it, why it goes: the program is wrong, it moved (naming where), or its case is held elsewhere (naming the program or test that holds it).

The Manager's queue holds this brief. Its change is to the Commits check, under `.github/`, which needs Norman's approval as code owner.

## Negative Scope

- No rule on a program renamed or moved within `conformance/`, which git shows as a rename: the rule reads deletions only.
- No rule on edits to a conformance program's text or its expectation.
- No change to the conformance suite itself or to how the paths run it.

## Invariants

- [ ] A pull request whose diff deletes a file under `conformance/` and whose body does not name it fails the Commits check, naming the file.
- [ ] A body that names the file but gives no reason beside it fails the same way.
- [ ] A body that names each deleted file with its reason passes, and so does a pull request that deletes none.
- [ ] A rename within `conformance/` is not a deletion.
- [ ] Each case above is a test in `commits.test.mjs`, each seen to fail with the rule taken out.
