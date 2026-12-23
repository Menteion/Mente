//! Every fix `E0222` offers keeps the program's value (`core-calculus.md`, item 4): each is
//! applied to the program it is offered for, and the program it leaves is run beside the value
//! the first one means.
//!
//! The first program cannot run, since `E0222` refuses it, so each call states its outcome here,
//! worked out by hand from the text by the exact arithmetic of item 4, the literals' types of item
//! 5 and the order of evaluation of items 7 and 10. No part of the compiler gives it, so no fault
//! of the checker, of the interpreter or of the fix can agree with itself.

// A test's own file: a broken program or call should end the test.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};

use mente_interp::{parse_call, with_calls, Limits, Stop, TrapKind};
use mente_sema::{check_program, CheckedModule};
use mente_syntax::diagnostics::{apply_fix, Diagnostic};

mod generated;

/// What each call gives in the program as written: a value as the interpreter prints it, or
/// `trap[kind]`; followed by [`AT_THE_OPERATOR`] where a fix may trap there instead.
type Calls = &'static [(&'static str, &'static str)];

/// Marks a call whose value a fix may turn into a trap at an operation the new name's type now
/// checks, of a result outside that type: `a - b` below 0 once `a` is a `u128`, or
/// `-(w) * w` below the least `i128` once `-(w)` is one. The program refused computes that result
/// exactly.
const AT_THE_OPERATOR: &str = " or a trap at the operator";

/// A function `E0222` refuses: the program that holds it, or `file.mn function` for one of the
/// conformance programs; the messages of every fix offered for it, in order; and its calls.
struct Shape {
    of: &'static str,
    fixes: &'static [&'static str],
    calls: Calls,
}

/// The functions of the conformance programs that `E0222` refuses.
const CONFORMANCE: &[Shape] = &[
    Shape {
        of: "arrays_that_meet_beyond_128_bits.mn w4",
        fixes: &["bind `[y; 2]` to `wide: [2]i128` in its arm"],
        calls: &[
            ("w4(5, 0)", "[-1, -1]"),
            ("w4(5, 1)", "[5, 5]"),
            (
                "w4(340282366920938463463374607431768211455, 1)",
                "trap[narrowing]",
            ),
        ],
    },
    Shape {
        of: "arrays_that_meet_beyond_128_bits.mn repeat",
        fixes: &["bind `[y; 2]` to `wide: [2]i128` first"],
        calls: &[
            (
                "repeat(true, -3, 340282366920938463463374607431768211455)",
                "[-3, -3]",
            ),
            ("repeat(false, -3, 5)", "[5, 5]"),
            (
                "repeat(false, 0, 340282366920938463463374607431768211455)",
                "trap[narrowing]",
            ),
        ],
    },
    Shape {
        of: "arrays_that_meet_beyond_128_bits.mn named",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "arrays_that_meet_beyond_128_bits.mn literals_alone",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "arrays_that_meet_beyond_128_bits.mn unreachable_tail",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "array_literal_beyond_128_bits.mn pair",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[
            ("pair(-3, 5)", "[-3, 5]"),
            (
                "pair(0, 340282366920938463463374607431768211455)",
                "trap[narrowing]",
            ),
        ],
    },
    Shape {
        of: "array_literal_beyond_128_bits_beside_no_value.mn flat",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[("flat(1, 2)", "trap[todo]")],
    },
    Shape {
        of: "array_literal_beyond_128_bits_beside_no_value.mn nested",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[("nested(1, 2)", "trap[todo]")],
    },
    Shape {
        of: "array_literal_beyond_128_bits_beside_no_value.mn between",
        fixes: &[],
        calls: &[("between(1, 2, true)", "[0, 0, 0]")],
    },
    Shape {
        of: "array_literal_of_array_literals_beyond_128_bits.mn pairs",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[("pairs(-3, 5)", "[[-3], [5]]")],
    },
    Shape {
        of: "compound_assignment_by_a_right_side_no_type_holds.mn no_holder",
        fixes: &["bind `v + 3_u128` to `sum: u128` first"],
        calls: &[
            ("no_holder(-3)", "1"),
            ("no_holder(127)", "131"),
            ("no_holder(-4)", "trap[narrowing]"),
        ],
    },
    Shape {
        of: "if_beyond_128_bits.mn pick",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[
            (
                "pick(true, -5, 340282366920938463463374607431768211455)",
                "-5",
            ),
            ("pick(false, -5, 7)", "7"),
            (
                "pick(false, 0, 340282366920938463463374607431768211455)",
                "trap[narrowing]",
            ),
        ],
    },
    Shape {
        of: "intermediate_beyond_128_bits.mn cube",
        fixes: &["bind `a * a` to `product: u128` first"],
        calls: &[
            ("cube(3)", "27"),
            ("cube(18446744073709551615)", "trap[narrowing]"),
        ],
    },
    Shape {
        of: "intermediate_beyond_128_bits_beside_a_typed_literal.mn beside_a_complement",
        fixes: &[],
        calls: &[("beside_a_complement(1, 0)", "18446744073709551612")],
    },
    Shape {
        of: "intermediate_beyond_128_bits_beside_a_typed_literal.mn under_a_mask",
        fixes: &[],
        calls: &[("under_a_mask(3)", "26")],
    },
    Shape {
        of: "intermediate_beyond_128_bits_beside_a_typed_literal.mn beside_a_plain_literal",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("beside_a_plain_literal(3)", "30")],
    },
    Shape {
        of: "negated_literal_past_i128.mn f",
        fixes: &[],
        calls: &[("f()", "trap[narrowing]")],
    },
    Shape {
        of: "literal_typed_by_every_operand_not_its_neighbour.mn widened",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "match_arms_beyond_128_bits.mn wide",
        fixes: &["bind `b` to `wide2: i128` in its arm"],
        calls: &[
            (
                "wide(true, -5, 340282366920938463463374607431768211455)",
                "-5",
            ),
            ("wide(false, -5, 7)", "7"),
        ],
    },
    Shape {
        of: "negation_of_an_operand_no_type_holds.mn of_a_literal_mix",
        fixes: &["bind `v + 3_u128` to `sum: i128` first"],
        calls: &[
            ("of_a_literal_mix(-3)", "0"),
            ("of_a_literal_mix(127)", "-130"),
            ("of_a_literal_mix(-4)", "trap[narrowing]"),
        ],
    },
    Shape {
        of: "negation_of_an_operand_no_type_holds.mn of_a_pair",
        fixes: &["bind `w` to `wide: i128` first"],
        calls: &[("of_a_pair(3, 4)", "-7"), ("of_a_pair(-2, 5)", "-3")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand.mn k",
        fixes: &[
            "bind `a` to `wide: u128` first",
            "bind `b` to `wide2: i128` first",
        ],
        calls: &[
            ("k(3, 4)", "7"),
            ("k(-7, 5)", "-2"),
            (
                "k(-1, 340282366920938463463374607431768211455)",
                "trap[narrowing]",
            ),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand.mn k_swapped",
        fixes: &[
            "bind `b` to `wide: i128` first",
            "bind `a` to `wide2: u128` first",
        ],
        calls: &[("k_swapped(3, 4)", "7"), ("k_swapped(-7, 5)", "-2")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_each_operator.mn sub",
        fixes: &[
            "bind `a` to `wide: u128` first",
            "bind `b` to `wide2: i128` first",
        ],
        calls: &[
            ("sub(7, 5)", "2"),
            ("sub(5, 7)", "-2 or a trap at the operator"),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_each_operator.mn mul",
        fixes: &[
            "bind `b` to `wide: i128` first",
            "bind `a` to `wide2: u128` first",
        ],
        calls: &[("mul(3, 4)", "12"), ("mul(-3, 4)", "-12")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_each_operator.mn div",
        fixes: &[
            "bind `a` to `wide: u128` first",
            "bind `b` to `wide2: i128` first",
        ],
        calls: &[
            ("div(7, 2)", "3"),
            ("div(-7, 2)", "-3"),
            ("div(1, 0)", "trap[division-by-zero]"),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_each_operator.mn rem",
        fixes: &[
            "bind `b` to `wide: i128` first",
            "bind `a` to `wide2: u128` first",
        ],
        calls: &[
            ("rem(5, 17)", "2"),
            ("rem(-5, 17)", "2"),
            ("rem(0, 1)", "trap[division-by-zero]"),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_in_a_compound_assignment.mn into_i128",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[
            ("into_i128(-5, 7)", "2"),
            (
                "into_i128(0, 340282366920938463463374607431768211455)",
                "trap[narrowing]",
            ),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_in_a_compound_assignment.mn into_u128",
        fixes: &["bind `a` to `wide: u128` first"],
        calls: &[("into_u128(3, 4)", "7"), ("into_u128(-3, 4)", "1")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_taken_as_such.mn mix_beside_u128",
        fixes: &[
            "bind `x + v` to `sum: u128` first",
            "bind `b` to `wide: i128` first",
        ],
        calls: &[
            ("mix_beside_u128(5, -2, 7)", "10"),
            ("mix_beside_u128(0, -2, 7)", "5"),
            ("mix_beside_u128(0, -5, 2)", "trap[narrowing]"),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_taken_as_such.mn suffixed_second",
        fixes: &[
            "bind `a` to `wide: u128` first",
            "bind `3_u128` to `wide2: i128` first",
        ],
        calls: &[("suffixed_second(4)", "7"), ("suffixed_second(-1)", "2")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_taken_as_such.mn suffixed_first",
        fixes: &[
            "bind `3_u128` to `wide: i128` first",
            "bind `a` to `wide2: u128` first",
        ],
        calls: &[("suffixed_first(4)", "7"), ("suffixed_first(-1)", "2")],
    },
    Shape {
        of: "operands_beyond_128_bits.mn shift",
        fixes: &["bind `a + 170141183460469231731687303715884105727` to `sum: u128` first"],
        calls: &[
            ("shift(0, -1)", "170141183460469231731687303715884105726"),
            ("shift(255, 127)", "170141183460469231731687303715884106109"),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_written_beside_its_read.mn written_before",
        fixes: &["bind `bump(mut b)` to `wide: u128` first"],
        calls: &[("written_before(5)", "201")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_written_beside_its_read.mn written_after",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[("written_after(5)", "6")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_written_beside_its_read.mn written_in_the_right_side",
        fixes: &[],
        calls: &[("written_in_the_right_side(5)", "6")],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_written_beside_its_read.mn guarded",
        fixes: &[],
        calls: &[
            ("guarded(1, 2)", "true"),
            (
                "guarded(-1, 340282366920938463463374607431768211455)",
                "false",
            ),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_written_beside_its_read.mn skipped",
        fixes: &[],
        calls: &[
            ("skipped(1, 2)", "true"),
            (
                "skipped(-1, 340282366920938463463374607431768211455)",
                "true",
            ),
        ],
    },
    Shape {
        of: "one_i128_and_one_u128_operand_written_beside_its_read.mn always",
        fixes: &[
            "bind `a` to `wide: u128` first",
            "bind `b` to `wide2: i128` first",
        ],
        calls: &[("always(1, 2)", "true"), ("always(9, 2)", "false")],
    },
];

/// Shapes of a statement around the operand a fix binds.
const SHAPES: &[Shape] = &[
    // No operand is an `i128` or a `u128`, and the fix's type checks the product all the same.
    Shape {
        of: "pub fn f(w: u64) -> u64 = (-(w) * w + 4) % 1",
        fixes: &["bind `-(w)` to `wide: i128` first"],
        calls: &[
            ("f(0)", "0"),
            ("f(3)", "0"),
            ("f(16626992526074802640)", "0 or a trap at the operator"),
            ("f(18446744073709551615)", "0 or a trap at the operator"),
        ],
    },
    Shape {
        of: "pub fn f(b0: u64) -> u128 {
  var b: u64 = b0
  b * b * b + bump64(mut b)
}",
        fixes: &["bind `b * b` to `product: u128` first"],
        calls: &[("f(5)", "126")],
    },
    Shape {
        of: "pub fn f(b0: u64) -> u128 {
  var b: u64 = b0
  bump64(mut b) + b * b * b
}",
        fixes: &[],
        calls: &[("f(5)", "8000001")],
    },
    Shape {
        of: "pub fn f(b0: u64) -> u128 {
  var b: u64 = b0
  b * bump64(mut b) * b
}",
        fixes: &["bind `b * bump64(mut b)` to `product: u128` first"],
        calls: &[("f(5)", "1000")],
    },
    Shape {
        of: "pub fn f(b0: u64, y: u64) -> u128 {
  var b: u64 = b0
  y * b * bump64(mut b)
}",
        fixes: &["bind `y * b` to `product: u128` first"],
        calls: &[("f(5, 2)", "10")],
    },
    Shape {
        of: "pub fn f(b0: u128) -> i128 {
  var b: u128 = b0
  (if b > 9 { 5 } else { 6 }) * (bump(mut b) + b)
}",
        fixes: &[],
        calls: &[("f(5)", "1206")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> u128 = x / y + x * x * x",
        fixes: &[],
        calls: &[("f(18446744073709551615, 0)", "trap[division-by-zero]"), ("f(4, 2)", "66")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u8) -> u128 = add(todo(\"a\"), x * x * x)",
        fixes: &[],
        calls: &[("f(1, 2)", "trap[todo]")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> bool = y < 5 and x * x * x > 3",
        fixes: &[],
        calls: &[("f(18446744073709551615, 9)", "false"), ("f(2, 1)", "true")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> bool = y < 5 or x * x * x > 3",
        fixes: &[],
        calls: &[("f(18446744073709551615, 1)", "true"), ("f(1, 9)", "false")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> bool = x * x * x > 3 and y < 5",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2, 1)", "true"), ("f(1, 1)", "false"), ("f(2, 9)", "false")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u8 {
  guard x * x * x < 1000 else {
    return 0
  }
  1
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(5)", "1"), ("f(20)", "0")],
    },
    Shape {
        of: "pub fn f(a: i128, b: u128) -> u8 {
  guard b < 5 and a * b < 10 else {
    return 0
  }
  1
}",
        fixes: &[],
        calls: &[("f(2, 340282366920938463463374607431768211455)", "0"), ("f(2, 3)", "1")],
    },
    Shape {
        of: "pub fn f(x: u64) -> bool = not (x * x * x > 3)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(1)", "true"), ("f(2)", "false")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> bool = y != 0 and x / y * x * x > 3",
        fixes: &[],
        calls: &[("f(2, 0)", "false"), ("f(2, 1)", "true")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> bool = y == 0 or x / y * x * x > 3",
        fixes: &[],
        calls: &[("f(2, 0)", "true"), ("f(1, 1)", "false")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  var t: u128 = 1
  t += x * x * x
  t
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "9")],
    },
    Shape {
        of: "pub fn f(t0: i128, x: u64) -> i128 {
  var t: i128 = t0
  t -= x * x * x
  t
}",
        // The binding would leave `t - product * x`, an `i128` and a `u128`, whose own fix may
        // check it against a `u128`: a trap here.
        fixes: &[],
        calls: &[("f(1, 2)", "-7")],
    },
    // So would this one, and lose a trap the first check has.
    Shape {
        of: "pub fn f(i: i64, b: u128) -> i128 = b + i * i * i",
        fixes: &[],
        calls: &[("f(-3, 1)", "trap[narrowing]"), ("f(-3, 28)", "1")],
    },
    // And so would binding the second `b` here, which is not offered.
    Shape {
        of: "pub fn f(a: i128, b: u128) -> i128 = b + (a + b)",
        fixes: &["bind `a` to `wide: u128` first"],
        calls: &[("f(1, 2)", "5"), ("f(-1, 0)", "trap[narrowing]")],
    },
    // The type of the whole `if` or `match` stays, and that of the branch the literals stand in
    // does not.
    Shape {
        of: "pub fn f(c: bool, x: u64, w: u128) -> u128 = if c { x * x * x + (~0 >> 60) } else { w + x }",
        fixes: &[],
        calls: &[("f(true, 1, 0)", "16"), ("f(false, 1, 2)", "3")],
    },
    Shape {
        of: "pub fn f(k: u8, x: u64, w: u128) -> bool {
  val t: u128 = match k {
    0 => w + x
    1 => x * x * x + (~0 >> 60)
    _ => 0
  }
  t > 20
}",
        fixes: &[],
        calls: &[("f(1, 1, 0)", "false"), ("f(1, 2, 0)", "true")],
    },
    Shape {
        of: "pub fn f(k: u8, x: u64, y: u64, w: u128) -> u128 = if k == 0 { w + x } else if k == 1 { x * y * x } else { ~0 >> 3 }",
        fixes: &[],
        calls: &[("f(2, 0, 0, 0)", "2305843009213693951"), ("f(1, 2, 3, 0)", "12")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  var t: [2]u128 = [1, 2]
  var i: usize = 0
  t[next(mut i)] += x * x * x + i
  t[0]
}",
        fixes: &[],
        calls: &[("f(2)", "10")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  var t: [2]u128 = [1, 2]
  var i: usize = 0
  t[next(mut i)] = x * x * i
  t[0]
}",
        fixes: &[],
        calls: &[("f(3)", "9")],
    },
    Shape {
        of: "pub fn f(x: u64, i: usize[0..=1]) -> u128 {
  var t: [2]u128 = [1, 2]
  t[i] = x * x * x
  t[1]
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(3, 1)", "27"), ("f(3, 0)", "2")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64 {
  var t: u64 = 1
  t <<= x * x * x
  t
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(1)", "2"), ("f(2)", "256")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> u128 = x * x * (y + (~0 >> 60))",
        fixes: &[],
        calls: &[("f(1, 0)", "15")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> u128 = x * x * (y + ~3)",
        fixes: &[],
        calls: &[("f(1, 0)", "18446744073709551612")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64 = (x * x * x) >> 1",
        fixes: &[],
        calls: &[("f(3)", "13"), ("f(3000000)", "trap[narrowing]")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64 = ~(x * x * x)",
        fixes: &[],
        calls: &[("f(1)", "18446744073709551614")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64 = (x * x * x) & ~1",
        fixes: &[],
        calls: &[("f(3)", "26")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64 = 1 << (x * x * x)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(1)", "2"), ("f(2)", "256")],
    },
    Shape {
        of: "pub fn f(x: u64) -> bool = x * x * x > (~0 >> 60)",
        fixes: &[],
        calls: &[("f(2)", "false"), ("f(3)", "true")],
    },
    Shape {
        of: "pub fn f(x: i64) -> bool = x * x * x > -1",
        fixes: &["bind `x * x` to `product: i128` first"],
        calls: &[("f(-2)", "false"), ("f(2)", "true")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64 {
  val t = x * x * x
  ~t
}",
        fixes: &[],
        calls: &[("f(1)", "18446744073709551614")],
    },
    Shape {
        of: "pub fn f(x: u64) -> bool = [x * x * x][0] > 5",
        fixes: &[],
        calls: &[("f(2)", "true"), ("f(3000000)", "trap[narrowing]")],
    },
    Shape {
        of: "pub fn f(x: u64, c: bool) -> u64 = ~(if c { x * x * x } else { 0 })",
        fixes: &[],
        calls: &[("f(1, true)", "18446744073709551614")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> u128 = x * x * (y + (1 << 63))",
        fixes: &[],
        calls: &[("f(1, 0)", "9223372036854775808")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u8 = match x * x * x {
  8 => 1
  _ => 0
}",
        fixes: &[],
        calls: &[("f(2)", "1"), ("f(1)", "0")],
    },
    Shape {
        of: "pub fn f(t0: u64, x: u64) -> u64 {
  var t: u64 = t0
  t &= x * x * x
  t
}",
        fixes: &[],
        calls: &[("f(255, 3)", "27")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> i128 = x * x * x - y",
        fixes: &[],
        calls: &[("f(1, 5)", "-4")],
    },
    Shape {
        of: "pub fn f(x: u64) -> i128 = -(x * x * x)",
        fixes: &[],
        calls: &[("f(2)", "-8")],
    },
    Shape {
        of: "pub fn f(x: i64, y: u64) -> i128 = x * x * x - y",
        fixes: &["bind `x * x` to `product: i128` first"],
        calls: &[("f(1, 5)", "-4"), ("f(-3, 1)", "-28")],
    },
    Shape {
        of: "pub fn f() -> i128 = -(170141183460469231731687303715884105729)",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "pub fn f() -> u128 = -(-170141183460469231731687303715884105728)",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "pub fn f(t0: i64, x: u64) -> i64 {
  var t: i64 = t0
  t -= x * x * x
  t
}",
        fixes: &[],
        calls: &[("f(1, 2)", "-7")],
    },
    Shape {
        of: "pub fn f(a: i128[-10..=-1], b: u128) -> i128 = a + b",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[("f(-3, 4)", "1")],
    },
    // An index is read as a value, so what it is bound to reaches nothing around it.
    Shape {
        of: "pub fn f(x: u64) -> i64 {
  val xs: [9]i64 = [10, 11, 12, 13, 14, 15, 16, 17, 18]
  guard x <= 2 else { return 0 }
  xs[x * x * x]
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(0)", "10"), ("f(1)", "11"), ("f(2)", "18"), ("f(3)", "0")],
    },
    // A type is offered that holds one value of the operand's range: its lowest, then its highest.
    Shape {
        of: "pub fn f(a: i128, b: u128[170141183460469231731687303715884105727..=340282366920938463463374607431768211455]) -> i128 = a + b",
        fixes: &[
            "bind `a` to `wide: u128` first",
            "bind `b` to `wide2: i128` first",
        ],
        calls: &[
            (
                "f(0, 170141183460469231731687303715884105727)",
                "170141183460469231731687303715884105727",
            ),
            (
                "f(-1, 170141183460469231731687303715884105727)",
                "170141183460469231731687303715884105726",
            ),
            (
                "f(-1, 170141183460469231731687303715884105728)",
                "170141183460469231731687303715884105727",
            ),
        ],
    },
    Shape {
        of: "pub fn f(a: i128[-10..=0], b: u128) -> u128 = a + b",
        fixes: &[
            "bind `a` to `wide: u128` first",
            "bind `b` to `wide2: i128` first",
        ],
        calls: &[
            ("f(0, 7)", "7"),
            ("f(-3, 4)", "1"),
            (
                "f(0, 340282366920938463463374607431768211455)",
                "340282366920938463463374607431768211455",
            ),
        ],
    },
    Shape {
        of: "pub fn f(a: i128, b: u128[340282366920938463463374607431768211455..=340282366920938463463374607431768211455]) -> u128 = a + b",
        fixes: &["bind `a` to `wide: u128` first"],
        calls: &[("f(-1, 340282366920938463463374607431768211455)", "340282366920938463463374607431768211454")],
    },
    Shape {
        of: "pub fn f(x: u64, v: i8[0..=5], y: u64) -> u128 = x * x * x + v + y",
        fixes: &[],
        calls: &[("f(2, 1, 1)", "10"), ("f(6000000000000, 1, 1)", "trap[narrowing]")],
    },
    Shape {
        of: "pub fn f(a: i128, b: u128) -> [3]i128 = [a, b, 340282366920938463463374607431768211455]",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "pub fn f(k: u8, a: i128, b: u128) -> i128 = match k {
  0 => a
  1 => b
  _ => 340282366920938463463374607431768211455
}",
        fixes: &[],
        calls: &[("f(0, -1, 2)", "-1")],
    },
    Shape {
        of: "pub fn f(a: i128, b: u128) -> bool = -1 < a + b",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[("f(-2, 1)", "false"), ("f(1, 1)", "true")],
    },
    Shape {
        of: "pub fn f(c: bool, x: u64) -> u128 = if c { x * x * x } else { 0 }",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(true, 2)", "8"), ("f(false, 18446744073709551615)", "0")],
    },
    Shape {
        of: "pub fn f(c: bool, x: u64) -> u8 = if c { 1 } else if x * x * x > 5 { 2 } else { 3 }",
        fixes: &[],
        calls: &[("f(true, 18446744073709551615)", "1"), ("f(false, 2)", "2")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u8 = if x * x * x > 5 { 1 } else { 0 }",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "1"), ("f(1)", "0")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u8 = match x * x * x > 5 {
  true => 1
  false => 0
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "1"), ("f(1)", "0")],
    },
    Shape {
        of: "pub fn f(k: u8, x: u64) -> u128 = match k {
  0 => x * x * x
  _ => 1
}",
        fixes: &["bind `x * x` to `product: u128` in its arm"],
        calls: &[("f(0, 2)", "8"), ("f(1, 18446744073709551615)", "1")],
    },
    Shape {
        of: "pub fn f(k: u8, x: u64) -> u128 {
  match k {
    0 => {
      val y: u64 = x
      y * y * y
    }
    _ => (x * x * x)
  }
}",
        fixes: &["bind `y * y` to `product: u128` first", "bind `x * x` to `product2: u128` in its arm"],
        calls: &[("f(0, 2)", "8"), ("f(1, 3)", "27")],
    },
    Shape {
        of: "pub fn f(c: bool, a: i128, b: u128) -> i128 = 1 + (if c { a } else { b })",
        fixes: &["bind `b` to `wide: i128` first"],
        calls: &[("f(true, -5, 340282366920938463463374607431768211455)", "-4"), ("f(false, -5, 7)", "8")],
    },
    Shape {
        of: "pub fn f(x0: u64) -> u128 {
  var x: u64 = x0
  add(bump64(mut x), x * x * x)
}",
        fixes: &[],
        calls: &[("f(5)", "8000001")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u128) -> u128 = add(y, x * x * x)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2, 1)", "9")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  val p = P(a: x * x * x, b: 1)
  p.a
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64, y: i8) -> u128 {
  val p = P(a: y, b: x * x * x)
  p.b
}",
        fixes: &[],
        calls: &[("f(2, 1)", "8"), ("f(18446744073709551615, -1)", "trap[narrowing]")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> [2]u64 = [y, x * x * x]",
        fixes: &[],
        calls: &[("f(2, 1)", "[1, 8]")],
    },
    Shape {
        of: "pub fn f(x: u64, y: i8) -> [2]i128 = [y, x * x * x]",
        fixes: &[],
        calls: &[("f(2, -1)", "[-1, 8]")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  val a: [2]u128 = [x * x * x; 2]
  a[1]
}",
        fixes: &[],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64 {
  var i: u64 = 0
  while i * i * i < x {
    i += 1
  }
  i
}",
        fixes: &[],
        calls: &[("f(9)", "3")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  var t: u128 = 0
  var i: u64 = 0
  while i < x {
    t = i * i * i
    i += 1
  }
  t
}",
        fixes: &["bind `i * i` to `product: u128` first"],
        calls: &[("f(3)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u64
  requires x * x * x < 1000
{
  x
}",
        fixes: &[],
        calls: &[],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> u64 = [x / y, 1][x * x * x % 2]",
        fixes: &[],
        calls: &[("f(2, 1)", "2"), ("f(1, 0)", "trap[division-by-zero]")],
    },
    Shape {
        of: "pub fn f(x: u64, y: i8) -> bool {
  match E.V(a: y, b: x * x * x) {
    E.V(a: a, b: b) => b > a
    E.W => false
  }
}",
        fixes: &[],
        calls: &[("f(2, 1)", "true")],
    },
    Shape {
        of: "pub fn f(x: u64, y: i8) -> bool {
  match E.V(a: x * x * x, b: y) {
    E.V(a: a, b: b) => b > a
    E.W => false
  }
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2, 1)", "false"), ("f(1, 5)", "true")],
    },
    Shape {
        of: "pub fn f(x: u64) -> [2]u64 = [x + x, low(x * x * x)]",
        fixes: &[],
        calls: &[("f(2)", "[4, 1]")],
    },
    Shape {
        of: "pub fn f(x: u64) -> [2]u64 = [x, low(x * x * x)]",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "[2, 1]")],
    },
    Shape {
        of: "pub fn f(x: u64, y: i8) -> bool = [y, x * x * x][1] > 5",
        fixes: &[],
        calls: &[("f(2, -1)", "true")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = third([x, 1], x * x * x)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = third([x + x, 1], x * x * x)",
        fixes: &[],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = third([x; 2], x * x * x)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = third([x + x; 2], x * x * x)",
        fixes: &[],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64, y: i8[0..=5], z: u128) -> bool = [y, z, x * x * x][2] > 5",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2, 1, 1)", "true")],
    },
    Shape {
        of: "pub fn f(x: u64, y: i8[0..=5], z: u128) -> [3]u128 = [y, z, x * x * x]",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2, 1, 3)", "[1, 3, 8]")],
    },
    Shape {
        of: "pub fn f(x: u64, b: i128) -> u128 = add(-b, x * x * x)",
        fixes: &[],
        calls: &[("f(2, -1)", "9")],
    },
    Shape {
        of: "pub fn f(x: u64, b: i64) -> u128 = add(-b, x * x * x)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2, -1)", "9")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = add(~(x + x), x * x * x)",
        fixes: &[],
        calls: &[("f(1)", "18446744073709551614")],
    },
    Shape {
        of: "pub fn f(x: u64, b: u128) -> u128 = add(b + b, x * x * x)",
        fixes: &[],
        calls: &[("f(2, 1)", "10")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = add(x + x, x * x * x)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "12")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> u128 = add(x * x * x, y * y * y)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(1, 2)", "9")],
    },
    Shape {
        of: "pub fn f(k0: u8) -> u128 {
  var k: u8 = k0
  small(mut k) + (k + 170141183460469231731687303715884105727)
}",
        fixes: &[],
        calls: &[("f(5)", "170141183460469231731687303715884105926")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  val y: u64 = x
  (y * y * y)
}",
        fixes: &["bind `y * y` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64, y: u64) -> u128 = (x + y) * x * y * 2",
        fixes: &["bind `x + y` to `sum: u128` first"],
        calls: &[("f(2, 3)", "60")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = x * (x * x)",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  val y: u64 = x
  (y * y) * y
}",
        fixes: &["bind `y * y` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: i64) -> i128 {
  val y: i64 = x
  -(y * y) * y
}",
        fixes: &["bind `-(y * y)` to `wide: i128` first"],
        calls: &[("f(2)", "-8"), ("f(-3)", "27")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = (x
  * x
  * x)",
        fixes: &["bind `x\n  * x` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = (x *
  x) * x",
        fixes: &["bind `x *\n  x` to `product: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 {
  val product: u64 = x
  return product * x * x
}",
        fixes: &["bind `product * x` to `product2: u128` first"],
        calls: &[("f(2)", "8")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u8 {
  _ = x * x * x
  1
}",
        fixes: &["bind `x * x` to `product: u128` first"],
        calls: &[("f(2)", "1")],
    },
    Shape {
        of: "pub fn f(x: u64) -> u128 = x * x * x + x * x * x",
        fixes: &[],
        calls: &[("f(2)", "16")],
    },
    // `+ 1` is checked against `i128`, and a binding of `u128` would move its check there: the
    // same operator, checked, and a trap turned into a value.
    Shape {
        of: "pub fn f(x: u64, j: i64[0..=9223372036854775807]) -> u128 = j * j * x + 1",
        fixes: &[],
        calls: &[
            ("f(3, 2)", "13"),
            ("f(3, 9223372036854775807)", "trap[narrowing]"),
        ],
    },
];

/// What the programs of [`SHAPES`] may name: calls that write their argument, calls that do not,
/// a struct and an enum.
const HELPERS: &str = "module shapes
fn bump(mut x: u128) -> i128 {
  x = 200
  1
}
fn bump64(mut x: u64) -> u64 {
  x = 200
  1
}
fn next(mut i: usize) -> usize[0..=1] {
  i = 1
  0
}
fn small(mut x: u8) -> i8 {
  x = 200
  -1
}
fn add(a: u128, b: u128) -> u128 = a + b
fn low(a: u128) -> u64 = 1
fn third(xs: [2]u64, b: u128) -> u128 = b
struct P {
  a: u128
  b: u128
}
enum E {
  V(a: u128, b: u128)
  W
}
";

/// How many fixes in a row a program that has the errors `found` may need before it checks: past
/// it, they repair nothing.
fn most_fixes(found: &[Diagnostic]) -> usize {
    MOST_PER_ERROR * found.len()
}

/// How many fixes in a row one refused operation may need, with those around it that its own
/// error hides.
const MOST_PER_ERROR: usize = 6;

/// The names the fixes so far declared, each with the type it states.
type Bound = Vec<(String, String)>;

/// How a program is checked: [`check_program`], or without Tier 1.
type Check = fn(&str) -> Result<CheckedModule, Vec<Diagnostic>>;

fn diagnostics(src: &str) -> Vec<Diagnostic> {
    check_program(src).err().unwrap_or_default()
}

/// What is wrong with the outcome of each of `calls` in `src`, which `module` is, as [`wrong`]
/// says it.
fn compare<'c>(
    title: &str,
    (module, src): (&CheckedModule, &str),
    bound: &Bound,
    calls: &[(&'c str, &str)],
    problems: &mut Vec<String>,
) {
    // The call that runs, so that one the interpreter stops in is named.
    let mut at = "";
    let wrong = with_calls(module, Limits::default(), |run| {
        let of = |&(call_text, want): &(&'c str, &str)| {
            at = call_text;
            wrong(run, src, bound, call_text, want)
        };
        calls.iter().filter_map(of).collect::<Vec<String>>()
    })
    .unwrap_or_else(|failure| vec![format!("{at}: {failure}")]);
    problems.extend(wrong.iter().map(|why| format!("{title}: {why}, in\n{src}")));
}

/// The name and the type a fix declares, from its message: ``bind `e` to `name: type` ...``.
fn declared(message: &str) -> (String, String) {
    let (_, rest) = message.rsplit_once("` to `").expect("a binding's message");
    let (binding, _) = rest.split_once('`').expect("a closed name");
    let (name, ty) = binding.split_once(": ").expect("a name and its type");
    (name.to_string(), ty.to_string())
}

/// Whether the integer type at the bottom of `ty`, `i128` or `u128`, holds no `value`.
fn outside(value: &str, ty: &str) -> bool {
    match ty.rsplit(']').next() {
        Some("i128") => value.parse::<i128>().is_err(),
        Some("u128") => value.parse::<u128>().is_err(),
        other => panic!("a binding of type {other:?}"),
    }
}

/// Whether `text`, from a statement's start, is of that statement alone: a line's end or a `}`
/// outside its brackets ends it.
fn one_statement(text: &str) -> bool {
    let mut depth = 0;
    text.chars().all(|c| {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            '\n' if depth == 0 => return false,
            _ => {}
        }
        depth >= 0
    })
}

/// Runs `call_text` by `run`, the calls of the program `src` every fix has been applied to, and
/// says what is wrong with its outcome beside `want`, if anything. The outcome is accepted where it
/// is `want`; where it is a narrowing trap inside a statement `val name: type = ...` that a fix declared, of a value
/// that `type` does not hold; and, where `want` says so, where it is one of an operation over
/// the name, of a value outside the type. Every other trap, and every other value, is wrong.
fn wrong(
    run: &mut mente_interp::Calls<'_>,
    src: &str,
    bound: &Bound,
    call_text: &str,
    want: &str,
) -> Option<String> {
    let (value, at_the_operator) = match want.strip_suffix(AT_THE_OPERATOR) {
        Some(value) => (value, true),
        None => (want, false),
    };
    let (name, args) = parse_call(call_text).expect("a call");
    let got = match run.observed(&name, args, &mut |_, _, _| {}) {
        Ok(Ok((v, _))) => v.to_string(),
        Ok(Err(Stop::Trap(t))) => {
            if let TrapKind::Narrowing {
                value: Some(v),
                into,
            } = &t.kind
            {
                let before = &src[..t.span.start];
                let stated = before.rfind("val ").map(|at| (&src[at..], &before[at..]));
                let accepted = bound.iter().any(|(name, ty)| {
                    let head = format!("val {name}: {ty} = ");
                    let here = stated
                        .is_some_and(|(s, to)| s.starts_with(&head) && one_statement(to))
                        || at_the_operator && src[t.span.start..t.span.end].contains(name.as_str());
                    here && ty.ends_with(into) && outside(&v.to_string(), ty)
                });
                if accepted {
                    return None;
                }
            }
            format!("trap[{}]", t.kind.name())
        }
        Ok(Err(stop)) => format!("{stop}"),
        Err(failure) => return Some(format!("`{call_text}`: {failure}")),
    };
    (got != value).then(|| format!("`{call_text}` gives {got}, and not {value}"))
}

/// Applies every fix of each diagnostic of `src`, and of what each leaves, until a program
/// passes `check`, and runs each such program; `bound` holds what the fixes so far declared. A program a
/// fix leaves either checks or has `E0222` alone, with fixes of its own or none, and no chain is
/// longer than `most`: the first that is ends the search, since every other would run as far, and
/// there are as many as the fixes to the power of its length. Gives how many programs it ran, and
/// none where it ended so.
fn follow(
    check: Check,
    title: &str,
    (src, most): (&str, usize),
    bound: &Bound,
    calls: &[(&str, &str)],
    problems: &mut Vec<String>,
) -> Option<usize> {
    let found = match check(src) {
        Ok(module) => {
            compare(title, (&module, src), bound, calls, problems);
            return Some(1);
        }
        Err(found) => found,
    };
    if let Some(d) = found.iter().find(|d| d.code != "E0222") {
        problems.push(format!("{title}: {}: {}, in\n{src}", d.code, d.message));
        return Some(0);
    }
    if bound.len() > most {
        problems.push(format!("{title}: fixes without an end, in\n{src}"));
        return None;
    }
    let mut ran = 0;
    for fix in found.iter().flat_map(|d| &d.fixes) {
        let next = apply_fix(src, fix).expect("edits that apply");
        let mut bound = bound.clone();
        bound.push(declared(&fix.message));
        ran += follow(check, title, (&next, most), &bound, calls, problems)?;
    }
    Some(ran)
}

/// Holds `src`, whose function `E0222` refuses, to `shape`: the fixes it offers are those
/// `shape` states, and each program they lead to gives what its calls state.
fn hold(shape: &Shape, src: &str, problems: &mut Vec<String>) {
    let found = diagnostics(src);
    let fixes: Vec<&str> = found
        .iter()
        .flat_map(|d| &d.fixes)
        .map(|f| f.message.as_str())
        .collect();
    if found.is_empty() {
        problems.push(format!("{}: no E0222", shape.of));
    }
    if fixes != shape.fixes {
        problems.push(format!("{}: offers {fixes:#?}", shape.of));
    }
    if !fixes.is_empty() && shape.calls.is_empty() {
        problems.push(format!("{}: a fix that no call runs", shape.of));
    }
    follow(
        check_program,
        shape.of,
        (src, most_fixes(&found)),
        &Vec::new(),
        shape.calls,
        problems,
    );
}

/// Every conformance program, by its file's name.
fn programs() -> Vec<(String, String)> {
    fn read(dir: &Path, programs: &mut Vec<(String, String)>) {
        for entry in fs::read_dir(dir).expect("a directory of programs") {
            let path = entry.expect("an entry").path();
            if path.is_dir() {
                read(&path, programs);
            } else if path.extension().is_some_and(|e| e == "mn") {
                let name = path.file_name().expect("a name").to_string_lossy();
                let src = fs::read_to_string(&path).expect("a program");
                programs.push((name.to_string(), src));
            }
        }
    }
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../conformance");
    let mut programs = Vec::new();
    read(&root, &mut programs);
    programs
}

/// The program `src` with each of its public functions alone, by its name: the others aside,
/// everything stands as it stood, so that one function's errors do not hide another's fixes.
fn alone(src: &str) -> Vec<(String, String)> {
    let starts = |line: &str| !line.is_empty() && !line.starts_with([' ', '}']);
    let mut chunks: Vec<(Option<String>, String)> = Vec::new();
    for line in src.lines() {
        if starts(line) || chunks.is_empty() {
            let name = line
                .strip_prefix("pub fn ")
                .and_then(|rest| rest.split_once('('))
                .map(|(name, _)| name.to_string());
            chunks.push((name, String::new()));
        }
        if let Some((_, text)) = chunks.last_mut() {
            text.push_str(line);
            text.push('\n');
        }
    }
    let names: Vec<String> = chunks.iter().filter_map(|(name, _)| name.clone()).collect();
    names
        .into_iter()
        .map(|name| {
            let kept = chunks
                .iter()
                .filter(|(n, _)| n.as_ref().is_none_or(|n| *n == name))
                .map(|(_, text)| text.as_str())
                .collect();
            (name, kept)
        })
        .collect()
}

/// A fix that repairs nothing fails the instrument at once: every chain of two such fixes is as
/// long as the last, and there are as many as two to the power of its length.
#[test]
fn test_the_first_chain_of_fixes_without_an_end_is_the_only_one_tried() {
    const REFUSED: &str = "module m\npub fn f(a: i128, b: u128) -> i128 = a + b\n";
    fn nothing_repairs(_: &str) -> Result<CheckedModule, Vec<Diagnostic>> {
        Err(diagnostics(REFUSED))
    }
    let most = most_fixes(&diagnostics(REFUSED));
    let mut problems = Vec::new();
    let start = (REFUSED, most);
    let ran = follow(nothing_repairs, "f", start, &Vec::new(), &[], &mut problems);
    assert_eq!((ran, problems.len()), (None, 1), "{problems:#?}");
    assert!(problems[0].starts_with("f: fixes without an end, in\n"));
}

/// Every function of the conformance programs that `E0222` refuses has its row, and every row
/// its function.
#[test]
fn test_every_fix_of_e0222_in_the_conformance_programs_keeps_its_value() {
    let refused = |found: &[Diagnostic]| found.iter().filter(|d| d.code == "E0222").count();
    let mut problems = Vec::new();
    let mut seen = Vec::new();
    for (file, src) in programs() {
        let whole = refused(&diagnostics(&src));
        if whole == 0 {
            continue;
        }
        let mut counted = 0;
        for (name, src) in alone(&src) {
            let here = refused(&diagnostics(&src));
            if here == 0 {
                continue;
            }
            counted += here;
            let title = format!("{file} {name}");
            match CONFORMANCE.iter().find(|s| s.of == title) {
                Some(shape) => hold(shape, &src, &mut problems),
                None => problems.push(format!("{title}: has no row")),
            }
            seen.push(title);
        }
        if counted != whole {
            problems.push(format!("{file}: E0222 outside its public functions"));
        }
    }
    for shape in CONFORMANCE {
        if !seen.iter().any(|title| title == shape.of) {
            problems.push(format!("{}: a row of no function", shape.of));
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n\n"));
}

#[test]
fn test_every_fix_of_e0222_keeps_the_value_of_each_shape() {
    let mut problems = Vec::new();
    for shape in SHAPES {
        hold(shape, &format!("{HELPERS}{}\n", shape.of), &mut problems);
    }
    assert!(problems.is_empty(), "{}", problems.join("\n\n"));
}
