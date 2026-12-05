---
date: 2026-11-29
fixed-by: https://github.com/Menteion/Mente/pull/243
area: policy
missed-by: The Documentation job ran spec-guard and took its exit status as the verdict, and nothing read its report for what it left unrun; a line of draft status in a document turned off every directive the document held, CLAUDE.md's evidence among them, and the check still passed.
guard: node test "the installed spec-guard, as the repository configures it, runs a document of draft status, and without ignoreStatus the check fails"
---

The re-evaluation of 2026-11-29 found that spec-guard runs no directive of a document whose status reads draft, proposed, rejected, deprecated, superseded or archived, and passes. A line `**Status:** draft` in `CLAUDE.md` would have silenced every directive that holds its invariants, with the Documentation job green.

Root cause: the gate trusted a tool's exit status where the tool passes over what it does not run. A status line is one route among several by which spec-guard passes a directive over without a word: an unclosed fence, a code span, a misspelled opener, a document outside its script's globs, and a flag its report leaves out, such as `ignore-case`.

Not removable at the root: in full. The guard reads every Markdown file git lists, and holds by review only a rule written in a file of another kind; directive text spelled otherwise, such as a character reference or an escape inside its name, or a look-alike of its `@`; the value of `comments` in `.spec-guard.json`, which the report shows applied and not what it says; and its own files, which a pull request that changes them runs in its own checks, held by code-owner review and the policy's pins.

Guard: both tools' configurations set `"ignoreStatus": true`, so a status line silences nothing, and `npm run spec-guard:whole`, in `verify:docs`, reads the result instead of listing the routes (`.github/scripts/guard-whole.mjs`). Every comment of every Markdown file git lists must be a directive spec-guard ran, at the place its report gives, written in its kind's one form with only its kind's attributes and no backslash in a value, and run with the symbol, reason, targets, files and bounds its text says, a `@spec-item` with its id, or a mark a tool reads, of the guard's exact list of texts; directive text with an attribute anywhere else fails, its `@` written plain or as a character reference, and so does the hidden comment of a link reference definition to `#` or to nothing; a Markdown file the guard cannot read, or whose name is not UTF-8, fails; and spec-guard's report must be a closed schema, every key and value the pinned release writes. Its tests plant each route and run the installed spec-guard, and the Documentation job and the quick checks run them ([`spec-guard-status-cannot-disable`](../design-review.md#spec-guard-status-cannot-disable)).
