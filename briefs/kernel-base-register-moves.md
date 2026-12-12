---
id: kernel-base-register-moves
status: deferred
trigger: once the pull request that names each check by its identity has merged, with its Kernel-Slower waivers
type: chore
affectedFiles: [compiler/mente-codegen/src/lower.rs, compiler/mente-codegen/src/native.rs, perf/README.md, briefs/kernel-base-register-moves.md, briefs/archive/kernel-base-register-moves.md]
protectedFiles: [spec/**, CLAUDE.md, .github/**]
---

# Find why a stack array's base moves between two registers each round

## Intent

The pull request that names each check by its identity let Tier 1's proofs erase the guards of a `[0; N]` fill, which the lowering then emits as `assume`. The inner loops' Cranelift IR stayed as it was on `main`, instruction for instruction, yet the tight-loop kernels executed more instructions: on x86-64, `prefix` 8.3%, `matmul` 3.3% and `bsearch` 1.6% more, and on AArch64 `bsearch` 1.5% more. In `prefix`'s machine code on x86-64, the base address of the stack array `sums` lives in `%r10` and is moved `movq %r10,%r13` and back `movq %r13,%r10` in every round of the inner loop, two instructions of about twenty-two. Fewer blocks before the loop changed the register allocator's choices; emitting `stack_addr` again at each use did not help, since Cranelift's value numbering merges the copies back. The waivers that pull request carries hold only within it; this research finds whether the lowering can give the allocator a loop that keeps the base in one register, so that a later change does not need such a waiver for the same cause.

When this round is done, one of these is true, and `perf/README.md` says which, with the measurements:

- The lowering emits the stack array's base in a way that keeps it in one register across the loop, and the four kernels execute no more instructions than before the guards were erased, on both architectures.
- The cause lies in Cranelift's register allocator alone, with no form of the lowering's output that avoids it; the round then writes the smallest reproduction, in Cranelift IR, for an issue upstream, and names it.

## Negative Scope

- No change to Tier 1, to which checks are erased, or to the MIR.
- No upgrade of Cranelift in this round; an upgrade that fixes it is weighed as its own change, under the dependency rule.
- No change to the instruction gate or its tolerances.

## Invariants

- [ ] No file of `.github/` changes.
- [ ] Every kernel's checksum is unchanged on both architectures.
- [ ] `node tools/quick.mjs` passes before the push.
- [ ] The kernels are measured only on GitHub's runners, through the workflow "Performance"; the machine code may be read locally.

## Acceptance Criteria

- [ ] The machine code of `prefix`'s inner loop on x86-64, before and after, is in the pull request.
- [ ] The workflow "Performance" passes with no `Kernel-Slower` trailer, or the pull request names the upstream issue and why no lowering avoids the move.
- [ ] A test of `compiler/mente-codegen` holds the form of the lowering this round settles on, if it changes one.
