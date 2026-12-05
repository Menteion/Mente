---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/248
area: policy
missed-by: The workflow policy's YAML reader and its test, yaml.test.mjs, which held no flow item with a quote inside a plain scalar; the reader's split of a flow sequence took every quote for the opening of a quoted scalar, where YAML opens one only at an item's start, so `[a's, x86-64 Linux]` was one item to the reader and two to GitHub, and an advisory job whose matrix leg GitHub names as a required check passed the whole policy (the final review of 849d3db2).
guard: node test "a quoted key and a quote in a flow sequence are refused, so that no key or item reads two ways"
---

No workflow quotes in a flow sequence, so the reader now refuses a quote anywhere inside one and
splits the rest at every comma: no item reads two ways.
