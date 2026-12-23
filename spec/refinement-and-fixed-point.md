---
title: First-Class Refinement Intervals, Dependent Slice Indexing, and Fixed-Point Algebra
version: 0.1.0
date: 2026-11-04
---

# First-Class Refinement Intervals, Dependent Slice Indexing, and Fixed-Point Algebra

**Governs:** `compiler/mente-syntax`, `compiler/mente-sema`, `compiler/mente-mir`

## 1. Specification

The type checker of `mente-sema` checks the rules below that carry an `Implemented` claim, and Tier 1 proves the refinements it states (`ghost-contracts-and-totality.md`); every other rule is `Specified`.

1. `Specified` **Bounded interval types**:
   - Any scalar primitive (`i8`..`i128`, `u8`..`u128`, `usize`, `f32`, `f64`) MAY be refined by a compile-time half-open `[min..max]` or closed `[min..=max]` interval:
     - `u32[0..1024]` (values `0 <= v < 1024`)
     - `u16[1..=65535]` (non-zero port number)
     - `f64[0.0..=1.0]` (normalized probability, implicitly forbidding `NaN` and `+-Inf`)
   - **Entering and leaving a refinement**: `T[a..b]` is a subtype of `T`, so a refined value is accepted wherever `T` is, and widening needs no conversion. A value enters a refinement only when its interval is known to lie inside it: a literal in range, the result of arithmetic on refined operands (`u8[0..10] + u8[0..10]` has the interval `[0, 18]`), or a value narrowed by a `guard` or `if` condition. Anything else is a compile-time error carrying Tier 1's counterexample and a `guard` prescription, or the reason no `guard` can state it (`ghost-contracts-and-totality.md`).
   - **Bounds that name other bindings**: a bound may name another binding (`usize[0..items.len]`, `usize[0..CAP]`) only when that binding cannot change during the refined value's scope: a read-only parameter, a `val`, or a compile-time parameter. A bound over a `var` or a `mut` parameter is an error, since a push or a reassignment would silently invalidate every value refined by it. The refined binding itself may be a `var` (`var lo: usize[0..=items.len]`).
   - `Implemented`: a refinement's literal bound lies within `i128..=u128`, where Tier 1, the lowering and native code keep its bounds exactly; since no literal lies above `u128`, only a negative one can lie beyond, and one below `i128` is an error (`E0235`), in the signature or the body of a function with a body, a field of a struct without `@layout`, or an enum's payload. A function without a body, a trait method's signature and a `@layout` struct's field are not type-checked yet, their refinements' names no more than their bounds. As a lower bound it bounds nothing the type does not, so the fix, machine-applicable, writes the type's least value in its place; as an upper bound it leaves the refinement no value, and no fix is offered. The ends of `i128` and `u128` are bounds like any other.
     <!-- @assert-count target="compiler/mente-sema/src/check.rs" symbol="fn test_a_literal_bound_below_i128_is_e0235" min="1" reason="A literal bound below i128 is E0235 everywhere a refinement is written, and its fix checks" -->
2. `Specified` **Arrays and slices**:
   - `[N]T` is an array of `N` values stored inline, `N` a compile-time value. `[]T` is a slice: a view of a contiguous run of `T` with a `.len`, following the provenance rules of `regions-and-pools.md`. `List<T>` owns a growable buffer. There is no `Slice<T>` spelling.
   - A refinement suffix binds to the scalar it follows: `[]u8[0..10]` is a slice of `u8[0..10]` values. A slice's length is never refined in its type; it is constrained by a contract (`requires buf.len >= 1`) or through the indices refined by it (`usize[0..buf.len]`).
3. `Specified` **Dependent slice index bounds-check elimination**:
   - Slice indices may depend on the target slice's length (`i: usize[0..items.len]`).
   - When an index's interval lies inside `[0, slice_len)`, the compiler MUST omit runtime bounds-check instructions (`CMP` + `JA panic`) on `items[i]`.
   - `Implemented`: `ValueLattice::proves_in_bounds(slice_len)` in `mente-mir` holds exactly when an interval lies inside `[0, slice_len)`. Nothing computes the intervals it is given or emits code that could omit a check.
     <!-- @assert-count target="compiler/mente-mir/src/lib.rs" symbol="fn test_lattice_proves_index_in_bounds" min="1" reason="proves_in_bounds holds only for intervals inside [0, len)" -->
4. `Specified` **First-class fixed-point and decimal primitives**:
   - Mente provides built-in binary and decimal fixed-point types: `q16.16` (signed 32-bit, 16 integer + 16 fractional bits), `q1.15` (signed 16-bit DSP), `q0.8` (unsigned 8-bit normalized weight), parameterized `fix<I, F>`, and financial decimal `dec<Scale>`.
   - Fixed-point arithmetic is deterministic and bit-identical across x86-64, AArch64, RISC-V, and GPU/NPU targets, avoiding IEEE-754 non-associativity and FMA rounding drift.
   - `Implemented`: the `@layout` prover knows the byte sizes of `q16.16`, `q1.15` and `q0.8`.
     <!-- @assert-count target="compiler/mente-sema/src/lib.rs" symbol="fn test_fixed_point_fields_have_their_byte_sizes" min="1" reason="Fixed-point fields have 4, 2 and 1 bytes" -->
   - `Implemented`: the MIR interpreter's `AddSatQ16` and `SubSatQ16` opcodes saturate at the bounds of `q16.16`.
     <!-- @assert-count target="compiler/mente-mir/src/lib.rs" symbol="fn test_saturating_q16_ops_clamp" min="1" reason="AddSatQ16 and SubSatQ16 add exactly and clamp at the bounds" -->
5. `Specified` **Overflow and division semantics**:
   - Integer and fixed-point arithmetic traps on overflow in every build, debug and release alike, and `/` and `%` trap on a zero divisor; a check Tier 1 proves unnecessary is never emitted. A trap ends the program (under `mn test`, the test); it is not an error value, so code that must recover checks first with `guard`.
   - **Exact intermediate results** ([`overflow-check-cost`](../docs/design-review.md#overflow-check-cost), rule 1): within an expression, intermediate results are computed exactly and checked once, where the value is narrowed to its type: a binding, a store, an argument, a return, a shift or a bit operation. So `(lo + hi) / 2` never traps when its result fits. An operation whose range, computed from the static types alone, may not fit in 128 bits is itself a narrowing point, checked against its operands' type, and `i128` arithmetic is checked at every operator. The rule never changes a value a program would otherwise produce; it only turns some traps into the mathematically correct result, which is also the arithmetic Tier 1 reasons about.
   - **Imprecise trap regions** (rule 2): within a region with no externally visible effect, the remaining checks may be merged and deferred to the region's end, so that a loop, or a vector loop, checks once. A region ends before every effect operation, every FFI call, and every write another task can see (`Shared<T>`, atomics, `Channel.send`). A trap names its region rather than its operation, and replaying the input on the reference interpreter finds the operation.
   - Wrapping and saturation are never implicit: saturating arithmetic is written with `sat<T>` or the operators `+|`, `-|`, and modular arithmetic with `wrap<T>` or `+%`, `-%`. The lexer has no tokens for these operators yet.
   - Floating-point arithmetic follows IEEE-754 and does not trap. A refined float (`f64[0.0..=1.0]`) excludes `NaN` and the infinities, so a result entering it follows the refinement rules in item 1.
   - Code that may not branch (`@branchless`, `@kernel`) must have every such check proven away, since a trap is a branch, and a deferred check is still one.

## 2. Decision rationale and rejected alternatives

| Alternative considered | Reason for rejection |
| :--- | :--- |
| **Library wrapper structs (`NonZeroU32`, `Bounded<T, MIN, MAX>`)** | Library wrappers do not compose across arithmetic expressions (`a + b` cannot automatically infer `[MIN_A + MIN_B .. MAX_A + MAX_B]`) and require constant `.get()` / `TryFrom` unwrapping boilerplate. |
| **Unchecked indexing (`unsafe { get_unchecked(i) }` in Rust / `operator[]` in C++)** | Forces engineers to choose between runtime branch overhead on every inner-loop load or memory-unsafe UB. Dependent interval indexing (`usize[0..items.len]`) achieves C `operator[]` speed with mathematical safety. |
| **Wrapping silently on overflow in release builds (Rust's default) or undefined behaviour (signed overflow in C)** | Makes a release build compute something other than the build that was tested, and turns the bug a checked build would have caught into a wrong answer. Because Tier 1 removes every check it can prove, trapping costs only where the range is genuinely unknown. |
| **Bounds over mutable bindings (`usize[0..items.len]` with `var items`)** | A `push` or reassignment would change the bound under every value refined by it, so each mutation would have to re-check or invalidate them. Restricting bounds to bindings that cannot change keeps a refinement true for its whole scope. |
| **IEEE-754 floating-point only (`f32`/`f64`)** | Floating-point addition is non-associative and varies across CPU micro-architectures and compiler flags, breaking deterministic replay, lockstep physics, and quantized engine scoring. |

## 3. Verification assertions

<!-- @assert-count target="compiler/mente-mir/src/lib.rs" symbol="pub const fn proves_in_bounds" min="1" reason="ValueLattice statically proves slice index bounds in mente-mir" -->
<!-- @assert-count target="compiler/mente-mir/src/lib.rs" symbol="AddSatQ16" min="1" reason="MIR includes native saturating q16.16 fixed-point opcode" -->
<!-- @assert-count target="examples/01_refinement_and_units.mn" symbol="usize[0..items.len]" min="2" reason="Example 01 demonstrates dependent slice index refinement" -->
<!-- @assert-count target="examples/02_mechanical_sympathy_simd.mn" symbol="sat<q16.16>" min="1" reason="Example 02 demonstrates saturating q16.16 fixed-point arithmetic" -->
