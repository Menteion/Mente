---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/245
area: policy
missed-by: The workflow policy's JavaScript tokenizer, which guessed every `/` from the one token before it and marked as unreadable only a literal or a comment that did not close; a regular expression after `if (x)`, a block's `}` or `export default`, and a division after `a++` or after a keyword used as a member's name, each made a token that closed and swallowed a real `import()`, and only the secret jobs' rule refused unreadable tokens at all, so the policy's own closure, its spawn rule and the jobs' path closure read on (the T3 bug hunt of 19bfe68b).
guard: policy check "every slash of a module is read as its tokens decide, or the module is refused as unreadable"
---
