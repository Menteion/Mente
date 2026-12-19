---
id: native-time-limit-from-the-call
status: active
type: defect
affectedFiles: [compiler/mente-cli/src/mir_run.rs, compiler/mente-cli/src/mir_run/differential.rs, compiler/mente-threads/src/lib.rs, briefs/native-time-limit-from-the-call.md, briefs/archive/native-time-limit-from-the-call.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
---

# Count a native call's time limit from the call, not from the process's start

## Intent

`native_within` in `compiler/mente-cli/src/mir_run.rs` runs each call of native code in a process of its own and stops it after a limit, so that a code-generation bug that loops cannot hang a comparison of the three paths. The limit counts from the process's start: `run_for` hands the whole process to `mente_threads::output_within`. So the limit covers the operating system starting the process, loading the executable and, on Windows, its scan, as well as the call itself.

`test_native_calls_stop_at_their_time_limit` in `compiler/mente-cli/src/mir_run/differential.rs` calls `spin(1)`, which never ends, and `spin(0)`, which returns at once, each under 300 ms. On the laptop, under the load of `node tools/quick.mjs` (2026-12-13, on the tree of pull request 272), `spin(0)` was stopped too: its process took more than 300 ms to start. The test then passed on two reruns. The comparison on CI is exposed the same way: a call stopped at its limit under load is reported as a finding of native code.

A wall-clock limit cannot be made exact under load. But it can be counted only over what it is meant to bound, the call. When this round is done, the time of a call is measured from the moment native code reaches the call, not from the process's start. The recommended shape: the generated `main` writes one byte to standard error before it makes the call; `output_within`, or a function beside it in `mente-threads`, starts the limit when that byte arrives; and a process that never writes it is bounded by a separate, generous start limit, which is reported apart ("the program did not start within ..."), not as a call that ran too long. The byte is the first of standard error, and it is stripped where standard error is read, before anything compares it: `native_within` in `compiler/mente-cli/src/mir_run.rs` turns standard error into a trap's text (exit code 1) or the text of a crash, and the comparison of the three paths compares that text with the reference interpreter's. So no trap's text, and no report of a finding, carries the byte.

An alternative, a limit counted in steps (a fuel counter that native code decrements at each loop's back edge), bounds the call exactly. But it changes the code under test, which the comparison must not do: rejected unless it is built only into a separate test build. A limit raised, or derived from a measured baseline of a call that returns at once, narrows the window but keeps the start in it: acceptable only as a margin added to the structural fix, not instead of it.

## The Defect, Measured

On 2026-12-13, `node tools/quick.mjs` on the tree of pull request 272's first head, `c3ff4256`, failed `test_native_calls_stop_at_their_time_limit` once:

```text
left:  Ok([Err("the program ran for more than 300 ms"), Err("the program ran for more than 300 ms")])
right: Ok([Err("the program ran for more than 300 ms"), Ok(["0"])])
```

`spin(0)`, which returns at once, was stopped at 300 ms. Two runs of quick on trees that differed only in two escape records passed it. To reproduce, run the test while the laptop is loaded with another build, so that a process takes longer than the limit to start.

## Negative Scope

- No change to native code's behaviour or to the code it is compiled to, beyond the byte the generated `main` writes before the call.
- No change to the limits the comparisons use, beyond counting them from the call.

## Invariants

- [ ] `node tools/quick.mjs` passes before the push.
- [ ] The three paths' comparison reports a stopped call exactly as before when the call itself runs past its limit.

## Acceptance Criteria

- [ ] The limit of `native_within` counts from the moment the call starts, and a test shows a process whose start is delayed (for instance by a sleep before the byte, in a test build of `main`) is not reported as a call that ran too long.
- [ ] A process that never reaches its call is stopped by its own start limit and reported as such.
- [ ] `test_native_calls_stop_at_their_time_limit` still sees `spin(1)` stopped and `spin(0)` finished.
- [ ] A native call that traps gives the same text as before the byte was added, and a test that compares a trap's text with the reference interpreter's passes unchanged.
