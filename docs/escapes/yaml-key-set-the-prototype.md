---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/248
area: policy
missed-by: The workflow policy's YAML reader and its test, yaml.test.mjs, which held no case of a key's shape; the reader assigned each key to a plain object, so a key named `__proto__` set the object's prototype instead, and a job of that name, with write-all and a secret sent to curl, vanished from every reading while the whole policy passed (the review of 5c01344f).
guard: node test "every key is a data property of its mapping, whatever its name"
---

Every key is now defined as a data property of its own, so no name of a key reaches an accessor of
the object. The policy check "every workflow's permissions are GitHub's scopes and values exactly,
and no token can post a check run or a commit status" refuses a `__proto__` job with write-all.
