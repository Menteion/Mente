---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/248
area: policy
missed-by: The workflow policy's YAML reader and its test, yaml.test.mjs, which accepted a quoted key with any text but an escape; GitHub evaluates a key that holds an expression, so an `env` key of smt.yml's z3 job spelled as an expression that formats NODE_OPTIONS set it on the runner, while the reader saw a string no rule names and the whole policy passed (the final review of 849d3db2).
guard: node test "a quoted key and a quote in a flow sequence are refused, so that no key or item reads two ways"
---

No workflow quotes a key, so the reader now accepts plain keys alone, over the characters the
workflows' keys use: default-deny, and no key can hold an expression.
