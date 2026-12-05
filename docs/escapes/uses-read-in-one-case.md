---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/248
area: policy
missed-by: The workflow policy's rules over `uses:`, which each name an action in lower case, and its pin check, which accepted any case; GitHub's owners and repositories are case-insensitive, so a step that uses the checkout spelled with capitals and keeps its credentials was the checkout to GitHub and no checkout to every rule, and passed the whole policy (the final review of 849d3db2).
guard: policy check "every action is pinned to a full commit SHA"
---

The pin check now holds every `uses:` to one spelling, in lower case, by an allowlist, so no rule
reads a second.
