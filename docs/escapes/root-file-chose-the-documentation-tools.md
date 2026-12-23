---
date: 2026-12-23
fixed-by: https://github.com/Menteion/Mente/pull/285
area: policy
missed-by: 'The check that CODEOWNERS gives the gate files to their owner: it asks an owner for a list of inputs someone wrote down, and nothing asked which files a program looks up by itself. npm reads npm-shrinkwrap.json in the root before package-lock.json. That file had no owner and nothing refused it, so a change that touched no owned file chose which packages npm ci installs in the Documentation job, and every line after it was that change''s own. The class had been closed name by name before, for rust-toolchain, .clippy.toml, .cargo/config and .npmrc, and each time only the name found was refused. The reviews of PR 285 took the reason of npm ci in NO_CHANGE_CODE, "the owner holds the lock", as given; its final pass ran the attack. main held it from 6de95d26, which gave the gate files their owner, to the merge of PR 285.'
guard: node test "each entry of the repository's root is the owner's, or stands in a closed list with its reason"
---

With stand-in packages named in a planted `npm-shrinkwrap.json`, `npm run verify:docs` passed over a
false claim it refuses with the locked tools, and the stand-ins rewrote two gate scripts.

The root is now closed by default: every entry of it, a file or a directory, is a gate file its owner
holds or stands in `ROOT_LISTED` (`.github/scripts/policy/pins.mjs`) with its reason, and any other
name fails the policy, which runs before `npm ci`. The `.gitignore`, which `spec-graph` reads, got its
owner, and one below the root is refused.

The list does not reach a file a program looks up below the root, in a directory with no owner. Known
there: a `.gitattributes`, a `.gitignore`, cargo's, clippy's and rustfmt's configuration, each refused
by its name; a `package.json` above the harness, which can only make `check:benchmark` or the harness's tests
fail; and a
`node_modules` beside a gate module, which node searches for a package's bare name, and no gate module
imports one. That no other program looks up another file there is held by review only.
