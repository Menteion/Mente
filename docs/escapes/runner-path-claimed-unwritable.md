---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/281
area: policy
missed-by: 'The design review of the gate classes, and the reviews of PR 274 after it, which accepted a claim about the runner that nothing on a runner checked: starters.mjs stated that the gate shell''s PATH=/usr/bin:/bin "names directories no job''s user writes", so that env -i and that PATH would close a program planted on a directory of PATH (C4 of 274''s review). On GitHub''s hosted runners the job''s user has sudo without a password and may write /usr/local/bin itself; the first check of the claim on a runner, the writability check of gate-env.mjs in PR 281, failed there. The fix''s first head corrected two places and left a third, a comment of policy/mutation.test.mjs that said that PATH closes the route on Linux, which the review of PR 281 found. main held the claim from 1c17658b to the merge of PR 281.'
guard: node test "starters.mjs holds a program planted on PATH by the sandbox, and a hosted Linux runner's user has sudo"
---

The claim stood in three places: the header of starters.mjs, the register entry
`gate-shell-every-gate-job`, and the comment of `policy/mutation.test.mjs` above the plant that
holds the residual. starters.mjs now states the route, the comment points there, and the register
entry says the same and links this record: no directory is out of reach of code that runs outside
the sandbox, so a program planted on PATH is held only where the change's code runs inside the
sandbox, which B1 to B3 rest it on; the gate shell's empty environment and pinned PATH stop only a
`$GITHUB_PATH` entry. gate-env.mjs no longer checks the PATH's directories, a check no hosted
runner can pass. The run test checks on a hosted Linux runner the fact the statement rests on, that
the runner's user has sudo, beside the statement itself, so that a change on either side fails it;
in CI on Linux it fails, and does not pass unrun, where the runner is not a hosted one. It also
refuses the withdrawn wordings in every file under `.github/scripts`; the same claim in other
words is held by review only.

The class, a claim about the runner taken without a check on one, is weighed for a structural
guard: the claims about runners are written in prose across the gate files, and no reading tells
one from another statement, so each new one is held by review, which now asks for its check on a
runner.
