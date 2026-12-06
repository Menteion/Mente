---
date: 2026-12-06
fixed-by: https://github.com/Menteion/Mente/pull/253
area: policy
missed-by: The run test of the runtime, whose plants of the options that load code each used a spelling the preload's list names, so that the list, a denylist, was never shown short; the final pass on 251 and 252 started a secret step with --experimental_loader and with --experimental-default-config-file, and the preload let both through.
guard: node test "the policy's runtime refuses each route out of it, each planted beside a control that shows the route real"
---

The preload judged a secret step's node options by a list of the options that load code, each in the spelling the list named. Node takes other spellings of the same options (an underscore for a hyphen, a default config file whose `import` loads a module), so a step started with `--experimental_loader` or with `--experimental-default-config-file` passed it, and the run test never showed the list short, since each of its plants used a spelling the list held.

Root cause: a check of an input space by a denylist of spellings. Node's options are not a closed set the policy can name, and every new option or spelling widens what passes.

Removed at the root: the preload requires `process.execArgv` to equal, in order, the options `stepOptions` builds from the step's configuration, the same builder that derives the step's line in the workflow (`nodeWords`). An option added, dropped, doubled or moved fails at its first position, whatever its spelling. The code-loading list stays only as a reading aid for the policy's own test processes. What no check inside the process can judge, a module loaded before the preload (`-r`, a loader, a config file's import), which can rewrite `execArgv` first, is kept out by each step's exact line under `env -i`: the check "each node step of a job that holds a secret runs, by its exact line, under the runtime its script's imports derive, and the harness runs each line on every change" of `secrets-and-broker.test.mjs` holds every line equal to its derived one.

Guard: the run test named above starts a step with each such option, in node's own spelling, beside the exact line as its control, and requires each refusal to name the option and its position; it also pins the limit, a module required before the preload that hides itself passing the check inside the process.
