---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/251
area: policy
missed-by: The policy's static reading of its own modules, whose tokenizer took a division after a keyword used as a property name for a regular expression and so missed the import behind it, and whose list of spawning forms never named node:module, process.getBuiltinModule or a computed member of process; both read text where only the run shows what a module loads.
guard: node test "the policy's runtime refuses each route out of it, each planted beside a control that shows the route real"
---
