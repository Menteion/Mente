---
kernel: bsearch
arch: aarch64
limit: 2%
---

# bsearch executes more instructions on AArch64 once its fill guards are erased

## Measurement

On the Performance run of 5360a3dd (pull request 264, workflow run 48992575546), on a Neoverse-N2, `bsearch` executed 1.32 G instructions against the base's 1.30 G, 1.5% more. Tier 1's proofs now erase the guards of each `[0; N]` fill, which the lowering emits as `assume`. The kernels' inner loops are the same Cranelift IR as on `main`; with fewer blocks before them, the register allocator chooses otherwise. Its machine code was not examined instruction by instruction; the cause is taken to be the one `prefix` shows on x86-64, since its MIR differs from the base's only in those fills.

## Removal

A lowering of the stack array's base that the allocator keeps in one register across the loop, or a fix of the allocator upstream; `briefs/kernel-base-register-moves.md` holds the research, and its pull request removes this waiver's need. The waiver itself holds only within pull request 264.
