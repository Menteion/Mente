//! What a program does after a fix is what it meant before (`spec/diagnostics.md`, item 4):
//! every fix the checker offers for each program here is applied, and so is every fix offered
//! for what that leaves, until a program checks, and each such program is run.
//!
//! The first program is refused and so never ran. Each call states what it means, worked out by
//! hand from the text by `spec/core-calculus.md` as if the refused rule were absent, so that no
//! part of the compiler can agree with itself. Where no fix is offered, the calls say what the
//! wrong one would have changed. The fixes of `E0222` have an instrument of their own,
//! `wide_fixes`.

// A test's own file: a broken program or call should end the test.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use mente_interp::{call, parse_call, Limits, Stop};
use mente_sema::check_program;
use mente_syntax::diagnostics::{apply_fix, Diagnostic};

/// The functions the programs call.
const HELPERS: &str = "module kept
pub fn bump(mut b: i64) -> i64 {
  b = 7
  5
}
pub fn take(n: i64) -> i64
  requires n > 0
= n
pub fn small(n: i64[0..=9]) -> i64 = n
pub fn sub(a: i64, b: i64) -> i64 = a - b
pub fn put(mut out: i64, y: i64) {
  out = 1
  val r: i64[0..=9] = y
  out = r
}
";

/// The outcome of a call that a failed check stops, in the program refused and in any a fix
/// leaves, whichever trap stops it.
const TRAP: &str = "a trap";

/// A program that is refused: the code it is refused with, what follows [`HELPERS`], how many
/// chains of fixes lead to a program that checks, and what each call means.
type Case = (
    &'static str,
    &'static str,
    usize,
    &'static [(&'static str, &'static str)],
);

/// The programs whose fix once changed what they mean, or left one that does not check, and
/// beside them the nearest whose fix keeps it.
const CASES: &[Case] = &[
    // A `guard` before the statement stops a run that never reaches the check.
    (
        "E0504",
        "pub fn f(c: bool, b: i64) -> bool {\n  val r: bool = c and take(b) > 1\n  r\n}\n",
        0,
        &[("f(false, 0)", "false")],
    ),
    (
        "E0502",
        "pub fn f(c: bool, b: i64) -> bool {\n  val r: bool = c and small(b) > 1\n  r\n}\n",
        0,
        &[("f(false, 10)", "false")],
    ),
    (
        "E0504",
        "pub fn f(c: bool, b: i64) -> bool {\n  val r: bool = take(b) > 1 and c\n  r\n}\n",
        1,
        &[("f(true, 2)", "true"), ("f(false, 0)", TRAP)],
    ),
    // One before an operand that writes what it reads.
    (
        "E0504",
        "pub fn f(y: i64) -> i64 {\n  var b: i64 = y\n  val r: i64 = bump(mut b) + take(b)\n  r\n}\n",
        0,
        &[("f(0)", "12")],
    ),
    // One that leaves by `return` lets a run go on that the check would have stopped.
    (
        "E0502",
        "pub fn f(y: i64) -> i64 {\n  var out: i64 = 0\n  put(mut out, y)\n  out\n}\n",
        1,
        &[("f(4)", "4"), ("f(10)", TRAP)],
    ),
    // One for a loop's measure, read only where a round runs.
    (
        "E0507",
        "pub fn f(c: bool, n: i64) -> i64 {\n  while c decreases n {\n    return 1\n  }\n  2\n}\n",
        0,
        &[("f(false, -1)", "2")],
    ),
    (
        "E0507",
        "pub fn f(y: i64) -> i64 {\n  var i: i64 = 1\n  var j: i64 = 0\n  while i > 0 decreases j {\n    i = i - 1\n    j = j - 1\n  }\n  j + y\n}\n",
        0,
        &[("f(0)", "-1")],
    ),
    // One that opens a body as a block, after a comment that ends in an equals sign.
    (
        "E0504",
        "pub fn f(b: i64) -> i64 = // the value =\n  (take(b)\n    + 1)\n",
        1,
        &[("f(3)", "4"), ("f(0)", TRAP)],
    ),
    // An `unreachable` in the place of an operand that leaves.
    (
        "E0508",
        "pub fn f(x: i64) -> i64 = (if x > 3 { return 1 } else { x }) / 0\n",
        0,
        &[("f(4)", "1")],
    ),
    // A value nobody reads, whose working out writes, traps or does nothing.
    (
        "E0218",
        "pub fn f(y: i64) -> i64 {\n  var b: i64 = y\n  val unused = bump(mut b)\n  b\n}\n",
        1,
        &[("f(1)", "7")],
    ),
    (
        "E0218",
        "pub fn f(y: i64) -> i64 {\n  val unused = 6 / y\n  y\n}\n",
        1,
        &[("f(1)", "1"), ("f(0)", TRAP)],
    ),
    (
        "E0218",
        "pub fn f(y: i64) -> i64 {\n  val unused = y\n  y\n}\n",
        1,
        &[("f(1)", "1")],
    ),
    // The arguments' names, out of the parameters' order and in it.
    (
        "E0227",
        "pub fn f() -> i64 = sub(b: 1, a: 5)\n",
        0,
        &[("f()", "4")],
    ),
    (
        "E0227",
        "pub fn f() -> i64 = sub(a: 5, b: 1)\n",
        1,
        &[("f()", "4")],
    ),
    // What the parser's fixes take of an operand in parentheses.
    (
        "E0126",
        "pub fn f(a: u8, b: u8) -> i64 = (a + b) as i64\n",
        1,
        &[("f(200, 100)", "300")],
    ),
    (
        "E0124",
        "pub fn f(a: bool, b: bool) -> bool = !(a and b)\n",
        1,
        &[("f(true, false)", "true"), ("f(true, true)", "false")],
    ),
    (
        "E0113",
        "pub fn f(a: u8, b: u8, c: u8, d: u8) -> bool = a < (b + c) < d\n",
        1,
        &[("f(1, 2, 3, 9)", "true"), ("f(1, 2, 3, 5)", "false")],
    ),
    // The middle of a chain, evaluated once, not twice.
    (
        "E0113",
        "pub fn f(a: i64, d: i64) -> bool {\n  var b: i64 = 0\n  val r: bool = a < bump(mut b) < d\n  r and b == 7\n}\n",
        0,
        &[("f(1, 9)", "true")],
    ),
    // A name the bounds of a refinement read, renamed with its uses.
    (
        "E0220",
        "pub fn f(take: i64, i: i64[take..=9]) -> i64 = i - take\n",
        1,
        &[("f(2, 9)", "7")],
    ),
    // A `var` passed without its `mut`.
    (
        "E0214",
        "pub fn f(y: i64) -> i64 {\n  var b: i64 = y\n  val r: i64 = bump(b)\n  r + b\n}\n",
        1,
        &[("f(1)", "12")],
    ),
    // A `guard` for an element of an array literal, whose refinement is checked once the outermost
    // literal is in: a later element may leave first.
    ("E0502", "pub fn f(x: u8, c: bool) -> u8 {\n  val e: [2]u8[0..5] = [x, if c { return 7 } else { 1 }]\n  e[0]\n}\n", 0, &[("f(9, true)", "7")]),
    ("E0502", "pub fn f(x: u8, c: bool) -> u8 {\n  var a: [2]u8[0..5] = [0, 0]\n  while true {\n    a = [x, if c { break } else { 1 }]\n    return a[0]\n  }\n  9\n}\n", 0, &[("f(9, true)", "9")]),
    ("E0502", "pub fn f(x: u8, c: bool) -> [2]u8[0..5] = [x, if c { return [0, 1] } else { 1 }]\n", 0, &[("f(9, true)", "[0, 1]")]),
    ("E0502", "pub fn f(x: u8, c: bool) -> u8 {\n  val e: [2][1]u8[0..5] = [[x], if c { return 7 } else { [1] }]\n  e[0][0]\n}\n", 0, &[("f(9, true)", "7")]),
    ("E0502", "pub fn f(x: u8, c: bool) -> u8 {\n  val e: [2][2]u8[0..5] = [[x; 2], if c { return 7 } else { [1, 1] }]\n  e[0][0]\n}\n", 0, &[("f(9, true)", "7")]),
    ("E0502", "pub fn f(x: u8, c: bool) -> u8 {\n  val e: [2]u8[0..5] = [if c { return 7 } else { 1 }, x]\n  e[1]\n}\n", 0, &[("f(9, true)", "7")]),
    ("E0502", "pub fn f(x: u8) -> u8 {\n  val e: [2]u8[0..5] = [x, 1]\n  e[0]\n}\n", 1, &[("f(4)", "4"), ("f(9)", TRAP)]),
    // An `unreachable` in an index of a place that is written, which is checked once every index and
    // the value are in; a compound assignment reads its place before its value.
    ("E0508", "pub fn f(c: bool) -> u8 {\n  var xs: [2]u8 = [1, 2]\n  xs[9] = if c { return 1 } else { 0 }\n  xs[0]\n}\n", 0, &[("f(true)", "1")]),
    ("E0508", "pub fn f(c: bool) -> u8 {\n  var xs: [2][2]u8 = [[1, 2], [3, 4]]\n  xs[9][if c { return 1 } else { 0 }] = 5\n  xs[0][0]\n}\n", 0, &[("f(true)", "1")]),
    ("E0508", "pub fn f(c: bool) -> u8 {\n  var xs: [2][2]u8 = [[1, 2], [3, 4]]\n  xs[9][if c { return 1 } else { 0 }] += 5\n  xs[0][0]\n}\n", 0, &[("f(true)", "1")]),
    ("E0508", "pub fn f(c: bool) -> u8 {\n  var xs: [2]u8 = [1, 2]\n  xs[9] += if c { return 7 } else { 1 }\n  xs[0]\n}\n", 1, &[("f(true)", TRAP), ("f(false)", TRAP)]),
    ("E0508", "pub fn f() -> i64 {\n  var xs: [2]i64 = [1, 2]\n  xs[9] = 5\n  xs[0]\n}\n", 1, &[("f()", TRAP)]),
    ("E0508", "pub fn f() -> i64 {\n  var xs: [2]i64 = [1, 2]\n  bump(mut xs[9])\n}\n", 1, &[("f()", TRAP)]),
    ("E0508", "pub fn f() -> u8 {\n  var xs: [2][2]u8 = [[1, 2], [3, 4]]\n  xs[9][0] = 5\n  xs[0][0]\n}\n", 1, &[("f()", TRAP)]),
    ("E0508", "pub struct P {\n  a: i64\n}\npub fn f() -> i64 {\n  var ps: [2]P = [P(a: 1), P(a: 2)]\n  bump(mut ps[9].a)\n}\n", 1, &[("f()", TRAP)]),
    ("E0508", "pub fn f() -> i64 {\n  var xs: [2][2]i64 = [[1, 2], [3, 4]]\n  bump(mut xs[9][0])\n}\n", 1, &[("f()", TRAP)]),
    ("E0508", "pub fn f(c: bool) -> u8 {\n  var xs: [2]u8 = [1, 2]\n  val ys: [2]usize = [0, 1]\n  xs[ys[9]] = if c { return 7 } else { 1 }\n  xs[0]\n}\n", 1, &[("f(true)", TRAP), ("f(false)", TRAP)]),
    ("E0508", "pub fn f(x: i64) -> i64 {\n  var y: i64 = x\n  y /= 0\n  y\n}\n", 1, &[("f(1)", TRAP)]),
    // A `guard` on a value of literals alone, which beside a name of another type would be another
    // value.
    ("E0502", "pub fn f(n: u8) -> i64 {\n  val y: i64[0..n] = ~9 % 7 + 5\n  y\n}\n", 1, &[("f(6)", "2"), ("f(3)", "2"), ("f(2)", TRAP)]),
    ("E0502", "pub fn f(n: u8) -> i64 {\n  val y: i64[0..n] = ~3 / 100\n  y\n}\n", 1, &[("f(1)", "0"), ("f(0)", TRAP)]),
    ("E0502", "pub fn f(n: u8) -> i64 {\n  val y: i64[0..n] = (1 << 9) / 100\n  y\n}\n", 1, &[("f(6)", "5"), ("f(5)", TRAP)]),
    ("E0502", "pub fn f(n: u8) -> i64 {\n  val y: i64[0..n] = ~3 + 256\n  y\n}\n", 1, &[("f(253)", "252"), ("f(252)", TRAP)]),
    ("E0502", "pub fn upto(n: u8, y: i64[0..n]) -> i64 = y\npub fn f(y: i64) -> i64 = upto(~9 % 7 + 5, y)\n", 1, &[("f(1)", "1"), ("f(2)", TRAP)]),
    ("E0504", "pub fn sum(a: i64, b: i64) -> i64\n  requires a + b < 1000\n= a + b\npub fn f(n: u8) -> i64 = sum(~3 + 800, n)\n", 1, &[("f(203)", "999"), ("f(204)", TRAP)]),
    ("E0504", "pub fn over(a: i64, b: u8) -> i64\n  requires a < b\n= a\npub fn f(n: u8) -> i64 = over(~9 % 7 + 5, n)\n", 1, &[("f(6)", "2"), ("f(2)", TRAP)]),
    // One on literals of several values, or of one that only running says, in the value and in the
    // bound: no number stands for them, and beside the name they would be other values.
    ("E0502", "pub fn f(n: u8, c: bool) -> i64 {\n  val y: i64[0..n] = (if c { ~1 } else { ~2 }) % 5 + 4\n  y\n}\n", 0, &[("f(2, false)", "1"), ("f(3, true)", "2")]),
    ("E0502", "pub fn f(n: u8, k: usize[0..2]) -> i64 {\n  val y: i64[0..n] = [~9 % 7 + 5; 2][k]\n  y\n}\n", 0, &[("f(3, 1)", "2")]),
    ("E0502", "pub fn f(n: u8, k: usize[0..2]) -> i64 {\n  val y: i64[0..n] = [~9 % 7 + 5, ~9 % 7 + 5][k]\n  y\n}\n", 0, &[("f(3, 1)", "2")]),
    ("E0502", "pub fn f(n: u8, s: u8[0..8]) -> i64 {\n  val y: i64[0..n] = (~9 % 7 + 5) >> s\n  y\n}\n", 0, &[("f(3, 0)", "2")]),
    ("E0502", "pub fn unto(n: i64, y: u8[0..n]) -> i64 = y\npub fn f(n: u8, k: u8[0..8]) -> i64 = unto(0 - ((0 - 300) >> k), n)\n", 0, &[("f(5, 2)", "5")]),
    ("E0502", "pub fn upto(n: u8, y: i64[0..n]) -> i64 = y\npub fn f(n: u8, k: usize[0..2]) -> i64 = upto(n, [~9 % 7 + 5; 2][k])\n", 0, &[("f(3, 1)", "2")]),
    // The same bound to a `val` first, whose type a `guard` keeps.
    ("E0502", "pub fn f(n: u8, c: bool) -> i64 {\n  val v = (if c { ~1 } else { ~2 }) % 5 + 4\n  val y: i64[0..n] = v\n  y\n}\n", 1, &[("f(2, false)", "1"), ("f(3, true)", "2"), ("f(1, false)", TRAP)]),
    // A `guard` that a clause or a bound would have repeat an `if` or a `match`: the length of an
    // array is a number, and none of the others is repeated.
    ("E0504", "pub fn bylen(xs: [3]u8, n: usize) -> u8\n  requires n < xs.len\n= xs[0]\npub fn f(n: usize, c: bool) -> u8 {\n  bylen(if c {\n    [1, 2, 3]\n  } else {\n    [3, 2, 1]\n  }, n)\n}\n", 1, &[("f(1, true)", "1"), ("f(3, true)", TRAP)]),
    ("E0504", "pub fn less(x: i64, y: i64) -> i64\n  requires x < y\n= x\npub fn f(n: i64, c: bool) -> i64 {\n  less(n, match c {\n    true => 3\n    false => 4\n  })\n}\n", 0, &[("f(1, true)", "1")]),
    ("E0502", "pub fn upto(n: i64, y: i64[0..n]) -> i64 = y\npub fn f(i: i64[0..9], c: bool) -> i64 {\n  upto(if c {\n    3\n  } else {\n    4\n  }, i)\n}\n", 0, &[("f(1, true)", "1")]),
    ("E0502", "pub fn upto(n: i64, y: i64[0..n]) -> i64 = y\npub fn f(i: i64[0..9], c: bool) -> i64 = upto(if c { 3 } else { 4 }, i)\n", 0, &[("f(1, true)", "1")]),
    ("E0502", "pub fn f(x: i64, c: bool) -> i64 {\n  val y: i64[0..9] = (if c { x } else { 1 }) + 2\n  y\n}\n", 0, &[("f(1, true)", "3")]),
    // A `guard` on a value read before a later operand changes the binding it came from, and one on a
    // name a clause reads itself, after the change.
    ("E0504", "pub struct P {\n  a: i64\n  b: i64\n}\npub fn setp(mut p: P) -> i64 {\n  p.a = 9\n  1\n}\npub fn two(p: P, x: i64) -> i64\n  requires p.a < 5\n= x\npub fn f(n: i64[0..9]) -> i64 {\n  var p: P = P(a: n, b: 1)\n  two(p, setp(mut p)) + p.a\n}\n", 1, &[("f(1)", "10"), ("f(5)", TRAP)]),
    ("E0504", "pub fn low(z: i64, x: i64) -> i64\n  requires z < 5\n= z + x\npub fn f(y: i64) -> i64 {\n  var z: i64 = y\n  low(z, bump(mut z))\n}\n", 1, &[("f(1)", "6"), ("f(5)", TRAP)]),
    ("E0502", "pub fn low(z: i64[0..5], x: i64) -> i64 = z + x\npub fn f(y: i64) -> i64 {\n  var z: i64 = y\n  low(z, bump(mut z))\n}\n", 1, &[("f(1)", "6"), ("f(5)", TRAP)]),
    ("E0505", "pub struct P {\n  a: i64\n  b: i64\n}\npub fn f(y: i64) -> P\n  ensures result.a < 5\n{\n  var n: i64 = y\n  P(a: n, b: bump(mut n))\n}\n", 1, &[("f(1)", "P(a: 1, b: 5)"), ("f(5)", TRAP)]),
    ("E0505", "pub fn f(mut n: i64) -> i64\n  ensures n < 5\n= bump(mut n)\n", 0, &[]),
    ("E0504", "pub fn low(x: i64, z: i64) -> i64\n  requires z < 5\n= z + x\npub fn f(y: i64) -> i64 {\n  var z: i64 = y\n  low(bump(mut z), z)\n}\n", 0, &[]),
    // The type a literal takes, written on a literal in parentheses.
    ("E0233", "pub fn f(a: u8, b: u8) -> bool = a + b < (300)\n", 1, &[("f(200, 99)", "true"), ("f(200, 100)", "false")]),
    ("E0233", "pub fn f(a: u8, b: u8) -> bool = (300) > a + b\n", 1, &[("f(200, 99)", "true"), ("f(200, 100)", "false")]),
    ("E0233", "pub fn f(a: u8, b: u8) -> bool = a - b < -(1)\n", 1, &[("f(1, 3)", "true"), ("f(1, 2)", "false")]),
    ("E0233", "pub fn f(a: u8, b: u8, c: bool) -> bool = a + b < (if c { (300) } else { 1 })\n", 1, &[("f(200, 99, true)", "true"), ("f(200, 100, true)", "false"), ("f(1, 0, false)", "false")]),
    // A chain under `not`, which binds tighter than the `and` its split is joined by.
    ("E0113", "pub fn f(a: u8, b: u8, c: u8) -> bool = not a < b < c\n", 1, &[("f(5, 1, 0)", "true"), ("f(0, 1, 5)", "false")]),
    ("E0113", "pub fn f(a: u8, b: u8, c: u8) -> bool = not a == b == c\n", 1, &[("f(5, 5, 0)", "true"), ("f(5, 5, 5)", "false")]),
    ("E0113", "pub fn f(a: u8, b: u8, c: u8) -> bool = not (a < b < c)\n", 1, &[("f(5, 1, 0)", "true"), ("f(0, 1, 5)", "false")]),
    ("E0113", "pub fn f(a: u8, b: u8, c: u8, d: bool) -> bool = d or a < b < c and d\n", 1, &[("f(5, 1, 0, true)", "true"), ("f(0, 1, 5, false)", "false")]),
    ("E0113", "pub fn f(a: u8, b: u8, c: u8) -> bool = not a <= b <= c < 9\n", 1, &[("f(5, 1, 0)", "true"), ("f(0, 1, 5)", "false"), ("f(0, 1, 10)", "true")]),
    ("E0113", "pub fn f(a: u8, b: u8, c: u8, d: u8) -> bool = not a <= b <= c < d < 9\n", 1, &[("f(5, 1, 2, 3)", "true"), ("f(0, 1, 2, 3)", "false"), ("f(0, 1, 2, 9)", "true")]),
    ("E0113", "pub fn f(a: u8, b: u8, c: u8, d: bool) -> bool = not a <= b <= c < 9 and d\n", 1, &[("f(5, 1, 0, true)", "true"), ("f(5, 1, 0, false)", "false"), ("f(0, 1, 5, true)", "false")]),
    // A call that gives nothing, whose name is dropped and not its statement.
    ("E0218", "pub fn g(mut x: u8) {\n  x = 3\n}\npub fn f() -> u8 {\n  var x: u8 = 1\n  val r = g(mut x)\n  x\n}\n", 1, &[("f()", "3")]),
    // The same of an `if` and a `match`, whose branches give nothing.
    ("E0218", "pub fn g(mut x: u8) {\n  x = 3\n}\npub fn f(c: bool) -> u8 {\n  var x: u8 = 1\n  val r = if c { g(mut x) } else { x = 4 }\n  x\n}\n", 1, &[("f(true)", "3"), ("f(false)", "4")]),
    ("E0218", "pub fn g(mut x: u8) {\n  x = 3\n}\npub fn f(c: bool) -> u8 {\n  var x: u8 = 1\n  val r = match c {\n    true => g(mut x)\n    false => { x = 4 }\n  }\n  x\n}\n", 1, &[("f(true)", "3"), ("f(false)", "4")]),
    // An argument passed by its name to a `mut` parameter, which is a write of it.
    ("E0227", "pub fn add(mut b: i64, k: i64) -> i64 {\n  b = b + k\n  b\n}\npub fn f() -> i64 {\n  var b: i64 = 1\n  val r: i64 = add(b: b, k: 3)\n  r + b\n}\n", 1, &[("f()", "8")]),
];

/// How many fixes in a row a program here may need before it checks.
const MOST: usize = 3;

/// What `text` gives in the program `src`, which checks.
fn outcome(src: &str, text: &str) -> String {
    let module = check_program(src).expect("a program that checks");
    let (name, args) = parse_call(text).expect("a call");
    match call(&module, &name, args, Limits::default()) {
        Ok(v) => v.to_string(),
        Err(Stop::Trap(_)) => TRAP.to_string(),
        Err(stop) => stop.to_string(),
    }
}

/// Every program that checks and that a chain of the fixes offered for `src` leads to. A chain
/// that ends in a program still refused, with no fix or past `most` of them, repaired nothing and
/// is a problem.
fn repaired(
    src: &str,
    found: &[Diagnostic],
    most: usize,
    problems: &mut Vec<String>,
) -> Vec<String> {
    let mut all = Vec::new();
    for fix in found.iter().flat_map(|d| &d.fixes) {
        let next = apply_fix(src, fix).expect("edits that apply");
        match check_program(&next) {
            Ok(_) => all.push(next),
            Err(left) if most == 1 || left.iter().all(|d| d.fixes.is_empty()) => {
                problems.push(format!("`{}` leaves {left:?}, in\n{next}", fix.message));
            }
            Err(left) => all.extend(repaired(&next, &left, most - 1, problems)),
        }
    }
    all
}

#[test]
fn test_every_fix_keeps_what_the_program_means() {
    let mut problems = Vec::new();
    for (code, body, chains, calls) in CASES {
        // `put` has a check of its own that fails, which only the case that calls it is about.
        let (before, put) = HELPERS.split_once("pub fn put").expect("a helper");
        let head = if body.contains("put(") {
            format!("{before}pub fn put{put}")
        } else {
            before.to_string()
        };
        let src = format!("{head}{body}");
        let found = check_program(&src).err().unwrap_or_default();
        if found.first().is_none_or(|d| d.code != *code) {
            problems.push(format!("{code} first of {found:?}, in\n{body}"));
        }
        let all = repaired(&src, &found, MOST, &mut problems);
        if all.len() != *chains {
            problems.push(format!("{} programs that check, of\n{body}", all.len()));
        }
        for next in &all {
            for (text, want) in *calls {
                let got = outcome(next, text);
                if got != *want {
                    problems.push(format!("`{text}` gives {got}, and not {want}, in\n{next}"));
                }
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}
