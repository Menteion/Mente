---
kernel: prefix
arch: x86-64
limit: 9%
---

# The base of prefix's stack array moves between two registers each round on x86-64

## Measurement

On the Performance run of 5360a3dd (pull request 264, workflow run 48992575546), on an Intel Xeon 6975P-C, `prefix` executed 16.00 G instructions against the base's 14.77 G, 8.3% more, at an IPC of 5.81 against 5.55. Tier 1's proofs now erase the guards of each `[0; N]` fill, which the lowering emits as `assume`. The kernels' inner loops are the same Cranelift IR as on `main`; with fewer blocks before them, the register allocator chooses otherwise. In the machine code of the inner loop, the base address of the stack array `sums` lives in `%r10` and is moved `movq %r10,%r13` and back `movq %r13,%r10` in every round: two instructions of about twenty-two. On AArch64, `prefix` executed the same 20.30 G as the base.

## Removal

A lowering of the stack array's base that the allocator keeps in one register across the loop, or a fix of the allocator upstream; `briefs/kernel-base-register-moves.md` holds the research, and its pull request removes this waiver's need. The waiver itself holds only within pull request 264.
