---
id: root-half-without-a-handler
status: deferred
trigger: when a record of docs/escapes names a third bug of a signal's handler in a root half's bash
type: refactor
affectedFiles: [benchmark/harness/step-root.sh, benchmark/harness/sandbox-root.sh, benchmark/harness/mounts.sh, benchmark/harness/step-check.sh, benchmark/harness/lock-sudo.sh, benchmark/harness/harness.test.ts, .github/scripts/policy/sandbox.test.mjs, .github/scripts/policy/pins.mjs, briefs/root-half-without-a-handler.md, briefs/archive/root-half-without-a-handler.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Root halves that set no signal handler in bash

## Intent

`step-root.sh` and `sandbox-root.sh` each set a handler on the signals that stop them, and wait for
their namespace in a loop under it. Two bugs of bash 5.2 reached them that way
([`child-exit-lost-to-a-trapped-signal`](../docs/escapes/child-exit-lost-to-a-trapped-signal.md) and
[`give-back-cut-by-a-trapped-signal`](../docs/escapes/give-back-cut-by-a-trapped-signal.md)). Pull
request 283 fixed both and holds the text under a handler by a rule of the policy. The rule holds the
two bugs it knows of. A root half with no handler in bash has neither, nor the next one of the kind:
a small perl parent takes the signals, ends the namespace and reaps it, and bash runs before it and
after it, never under a handler.

It was not done in pull request 283 because it puts a new process between sudo, the root half and
unshare. Four things settled together in pull request 261 would have to be shown again: whom the
watcher watches, the chain of parent-death signals, the pipe init holds, and the process group that
sudo relays a signal to.

One stop is outside what the halves promise today. sudo relays no SIGALRM: when it gets one itself, it
sends the half SIGHUP and SIGTERM, and SIGKILL two seconds later. A half that is still giving back
then is killed, and leaves what it holds: `step-root.sh` its ledger and its grant, `sandbox-root.sh`
the working directory in the run uid's name. Nothing in the repository sends sudo that signal.

## Invariants

- [ ] A root half's ledger, grant and run uids are given back after every way it can be stopped that gives them back today, a SIGKILL of each process of its chain among them.
- [ ] Nothing of the step runs once its grant is taken back.
- [ ] Every case of `step-check.sh` and every control of `lock-sudo.sh` stays, and passes on the runner.
- [ ] The storm of signals of the harness test passes, with the old form as its control.

## Negative Scope

- No change to what a step or a sandboxed run may do.
- The policy's rule stays for any script that still sets a handler; it goes only with the last one.
