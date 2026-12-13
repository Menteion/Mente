---
id: process-lock-followups
status: deferred
trigger: when the process lock of step 3b-2 (pull request 270) has merged
type: chore
affectedFiles: [.github/scripts/policy-preload.mjs, .github/scripts/lib/policy-runtime.mjs, .github/scripts/policy-run.test.mjs, .github/unfrozen.txt, benchmark/harness/permission.json, .github/scripts/policy/pins.mjs, briefs/process-lock-followups.md, briefs/archive/process-lock-followups.md]
protectedFiles: [spec/**, CLAUDE.md]
---

# Four follow-ups of the process lock, outside its class

## Intent

The final review of step 3b-2 (head 32c4dcea) found three things that lie outside the class pull
request 270 closes, and its verification of 15d67cce a fourth, in the inventory. Each is low, and
each leaves the lock as strong as it is, but it rests on a fact that holds by today's layout rather
than by construction.

- **Freeze `StatsBase.prototype`.** The freeze reaches `fs.Stats.prototype`, but not the parent
  that holds the methods step-fs.ts's link checks call (`isSymbolicLink`, `isDirectory`). The
  design review measured the whole chain frozen with this one exception. Either freeze it by name,
  or follow `[[Prototype]]` from every prototype the freeze reaches. The second is the one that
  closes the class. A plant: a module of fsFiles writes `isSymbolicLink` on the parent, refused in
  each step and taken bare.
- **The child-environment equality test.** The design review of F2 suggested a run test in which a
  stand-in child of each named form prints its environment. That environment must equal the
  form's names plus `NODE_OPTIONS`, exactly. Pull request 270 holds the values by refusing a
  caller's environment, not by comparing what a child sees.
- **URL frozen only where a step lists `url`.** `globalThis.URL` is frozen by the walk from the
  `url` builtin. Every step lists it today, and the inventory would fail for one that did not, so
  nothing is open now. Freezing `URL` and `URLSearchParams` from the globalThis lock, whatever the
  step lists, makes it hold by construction.
- **The inventory's mechanical classes judge an object by the path it was first met on.** The run
  test's walk is breadth-first and queues an object's members before its prototype, so a function
  that is another function's `[[Prototype]]` can be first reached as a member: `globalThis.Blob`
  (of `File`), `globalThis.PerformanceEntry` (of `PerformanceMark`, `PerformanceMeasure` and
  `PerformanceResourceTiming`) and the stream module's `Transform` (of `PassThrough`). Such a
  function falls into the class of a function with no member of its own and stays out of
  `.github/unfrozen.txt`, though a static name written on it is read by its heirs. The fix is in the
  walk, not another suffix test: it records, for each object, whether it is the `[[Prototype]]` of a
  walked object, and no mechanical class holds one that is. The plant is a static name written on
  `Blob`, reaching `File`, refused under each step; its control is the same name taken bare. Until
  then the comment on the classes says "first reached through `<proto>`".

## Invariants

- [ ] Each of the four has a plant beside a control that shows the route real, under each step it concerns.
- [ ] The inventory (`.github/unfrozen.txt`) is regenerated on the runner wherever it changes, and the run tests pass on Linux and Windows.
- [ ] No member is added to `PROCESS_KEPT`, and no entry to the inventory, to make a plant pass.

## Negative Scope

- No change to the named forms of `runProcess` or to `sandbox.sh`: that is pull request 270's class, closed there.
- No new builtin in `RUNTIME_BUILTINS`, and no step granted more than it has.
