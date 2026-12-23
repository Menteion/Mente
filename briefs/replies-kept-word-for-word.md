---
id: replies-kept-word-for-word
status: deferred
trigger: before the next benchmark records are committed
type: chore
affectedFiles: [benchmark/harness/**, .github/text-points.txt, .github/scripts/lib/repository-text.mjs, .github/scripts/policy/**, compiler/mente-cli/tests/gates.rs, briefs/replies-kept-word-for-word.md, briefs/archive/replies-kept-word-for-word.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Settle how a model's reply, kept word for word, enters the tree

## Intent

Every file git tracks holds printable ASCII and the characters `.github/text-points.txt` lists. The harness writes a model's reply into `*.reply.md` as the model gave it, and a person commits it as a record. A reply may hold a character the list does not name. Some cannot be put on the list at all: a superscript six, a check mark and a Greek delta are outside what `test_repository_text_is_english` lets it name. Such a record fails the workflow policy, and enters only altered or with two gates changed. No record in the tree holds such a character today (the review of pull request 290, F2).

When this round is done, the way such a reply enters is decided and built, and a reply that holds such a character is planted in its test. Two ways to weigh:
- **Escapes:** the harness writes each character the list does not name as an escape, in a form that gives the reply back exactly. The gates stay as they are.
- **A class of record:** the replies, by path, get a rule of their own: UTF-8, no CJK, and no mark that shows nothing. This loosens a gate, so it needs Norman.

## Negative Scope

- No character added to the list for one reply alone.
- No record already in the tree rewritten.

## Invariants

- [ ] A reply holding a character the list does not name is committed by the decided way and passes the workflow policy, planted.
- [ ] The reply as the model gave it can be had back from the record, byte for byte.
- [ ] A file outside the replies that holds the same character still fails.
