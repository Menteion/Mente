---
kernel: matmul
arch: x86-64
limit: 4%
---

# matmul executes more instructions on x86-64 once its fill guards are erased

## Measurement

On the Performance run of 5360a3dd (pull request 264, workflow run 48992575546), on an Intel Xeon 6975P-C, `matmul` executed 14.58 G instructions against the base's 14.12 G, 3.3% more. Tier 1's proofs now erase the guards of each `[0; N]` fill, which the lowering emits as `assume`. The kernels' inner loops are the same Cranelift IR as on `main`; with fewer blocks before them, the register allocator chooses otherwise. Its machine code was not examined instruction by instruction; the cause is taken to be the one `prefix` shows, since its MIR differs from the base's only in those fills. On AArch64 it executed the same 14.55 G as the base.

## Removal

A lowering of the stack array's base that the allocator keeps in one register across the loop, or a fix of the allocator upstream; `briefs/kernel-base-register-moves.md` holds the research, and its pull request removes this waiver's need. The waiver itself holds only within pull request 264.
