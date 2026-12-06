---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/253
area: policy
missed-by: The policy's tests of logicalLines, which folded only after a blank and so never held a fold glued to its word, a comment ending in a backslash or an escaped backslash at a line's end; the final pass on 253 found that each is read otherwise by bash than by the policy, with the policy passing.
guard: policy check "every required job runs the commands it exists for, in steps that cannot be skipped"
---

`logicalLines` (`.github/scripts/policy/workflows.mjs`), the one reader of a step's lines for every check of a script, read each backslash-newline as a space, with any blanks around it. Bash deletes a backslash-newline. Where a blank stands before the backslash, the two readings agree; where none does, bash joins two words the policy read apart. The final pass planted `--held-out\` in the held-out check's line, `--sandbox\` in the sandbox proof's and `MENTE_RUNTIME=...json\` in a secret step's environment, each with its value on the next line at the block's indentation. The policy still read each line as equal to its derived line, while bash ran the held-out check with no held-out set, skipped the sandbox proof, and started the runtime under no entry. Bash also reads two more forms otherwise: a comment ending in a backslash, which bash ends there and the policy joined to the next line, hiding it; and an escaped backslash at a line's end, which ends the command for bash and was joined for the policy. `gateLineProblems` let an `exit 0` hidden behind either through before a gate command.

Root cause: two readers of one text, the shell and the policy, and a reader that accepted every form of a fold rather than the one form both read alike.

Removed at the root: `logicalLines` takes a fold by default-deny on its form. A line is joined to the next by one space only where it ends in a lone backslash after a space or a tab, on a line with no `#`. An even run of backslashes and a whole-line comment end their line, as bash ends them. Every other line ending in a backslash is refused, so no check reads it at all. A derived line has no blank inside its quotes, so each fold the reader accepts falls between two words, where bash's deletion and the policy's space agree.

Guard: the policy check named above plants a comment and an escaped backslash ending a line before a gate command, each now refused for the `exit 0` behind it, and a glued fold, a fold behind a `#` and an odd run of backslashes, each refused outright; and it tests the reader on each form. The secrets check "each node step of a job that holds a secret runs, by its exact line, under the runtime its script's imports derive, and the harness runs each line on every change" plants the same forms in the benchmark's line.
