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
use mente_sema::gate::{apply_fix, Shown};
use mente_sema::{check_program, CheckedModule};

mod generated;
mod planted;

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
    ("E0508", "pub fn f(c: bool) -> u8 {\n  var xs: [2]u8 = [1, 2]\n  val ys: [2]usize = [0, 1]\n  xs[ys[9]] = if c { return 7 } else { 1 }\n  xs[ys[0]]\n}\n", 1, &[("f(true)", TRAP), ("f(false)", TRAP)]),
    // Nothing would read `ys` any more, which is another error.
    ("E0508", "pub fn f() -> u8 {\n  var xs: [2]u8 = [1, 2]\n  val ys: [2]usize = [0, 1]\n  xs[ys[9]] = 1\n  xs[0]\n}\n", 0, &[("f()", TRAP)]),
    ("E0508", "pub fn f(x: i64) -> i64 {\n  var y: i64 = x\n  y /= 0\n  y\n}\n", 1, &[("f(1)", TRAP)]),
    // A binding's value is narrowed whether or not it ends: beside a value it keeps its type, and
    // with every branch gone it has none.
    ("E0508", "pub fn f(b: u8, d: u8, c: bool) -> u8 {\n  val q: u8 = if c { b / 0 } else { d }\n  q\n}\n", 1, &[("f(1, 2, true)", TRAP), ("f(1, 2, false)", "2")]),
    ("E0508", "pub fn f(b: u8, d: u8, c: bool) -> u8 {\n  val q: u8 = if c { b / 0 } else { d / 0 }\n  q\n}\n", 0, &[("f(1, 2, true)", TRAP), ("f(1, 2, false)", TRAP)]),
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
    // An arm no value reaches, which alone gave the literals beside it their type.
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => b\n  }\n  ~r\n}\n", 0, &[("f(Light.Green, 1)", "250")]),
    ("E0230", "pub fn f(x: u8, b: u8) -> i64 {\n  val r = match x {\n    0 => 5\n    _ => 9\n    1 => b\n  }\n  ~r\n}\n", 0, &[("f(0, 1)", "250")]),
    ("E0230", "pub fn f(x: u8[0..3], b: u8) -> i64 {\n  val r = match x {\n    0 => 5\n    1 => 7\n    2 => 9\n    3 => b\n  }\n  ~r\n}\n", 0, &[("f(0, 1)", "250")]),
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => ~3\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => b\n  }\n  r + 0\n}\n", 0, &[("f(Light.Green, 1)", "252")]),
    // Two of them, of which each could go alone.
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Green => b\n    Light.Red => b\n  }\n  ~r\n}\n", 0, &[("f(Light.Green, 1)", "250")]),
    // One beside an arm that gives the same type, and one that gives none.
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => b\n    Light.Red => 9\n    Light.Red => b\n  }\n  ~r\n}\n", 1, &[("f(Light.Green, 1)", "250"), ("f(Light.Amber, 1)", "254")]),
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => 3\n  }\n  ~r\n}\n", 1, &[("f(Light.Green, 1)", "-6")]),
    // An assignment moved beside the place it wrote, which then gives its literals a type.
    ("E0232", "pub fn f(m: u8, n: u8[0..=8]) -> u8 {\n  var x: u8 = m\n  match x {\n    0 => {\n      x = (1 << n) - 1\n    }\n    _ => {}\n  }\n  x\n}\n", 0, &[("f(0, 8)", "255")]),
    ("E0232", "pub fn f(m: u8, n: u8) -> u8 {\n  var x: u8 = m\n  match x {\n    0 => {\n      x = ~9 % 7 + 5\n    }\n    _ => {}\n  }\n  x\n}\n", 0, &[("f(0, 0)", "2")]),
    ("E0232", "pub fn f(m: i64, b: u8) -> i64 {\n  var x: i64 = m\n  match x {\n    0 => {\n      x = ~3\n    }\n    _ => {\n      x = b\n    }\n  }\n  x\n}\n", 0, &[("f(0, 1)", "-4"), ("f(5, 1)", "1")]),
    ("E0232", "pub fn f(m: u8, n: u8) -> u8 {\n  var x: u8 = m\n  match x {\n    0 => {\n      x = 200 + 100 - 50\n    }\n    _ => {}\n  }\n  x\n}\n", 1, &[("f(0, 0)", "250"), ("f(4, 0)", "4")]),
    // An `unreachable` in the place of what alone gave the other branch its type.
    ("E0508", "pub fn f(b: u8, c: bool) -> i64 {\n  val r = if c { b / 0 } else { 5 }\n  ~r\n}\n", 0, &[("f(1, false)", "250")]),
    ("E0508", "pub fn f(b: u8, c: bool) -> i64 {\n  val r = if c { b / 0 + 1 } else { 5 }\n  ~r\n}\n", 0, &[("f(1, false)", "250")]),
    ("E0508", "pub fn f(b: u8, c: bool) -> i64 {\n  val r = if c {\n    val q = b / 0\n    q\n  } else { 5 }\n  ~r\n}\n", 0, &[("f(1, false)", "250")]),
    ("E0508", "pub fn f(b: u8, c: bool) -> i64 {\n  val r = if c { b / 0 } else { ~9 % 7 + 5 }\n  r + 0\n}\n", 0, &[("f(1, false)", "7")]),
    ("E0508", "pub fn f(x: u8, c: bool) -> bool = ~3 > (if c { x / 0 } else { 1 })\n", 0, &[("f(1, false)", "true")]),
    // One beside a branch that gives the same type, and one outside every branch.
    ("E0508", "pub fn f(b: u8, c: bool) -> i64 {\n  val r = if c { b / 0 } else { b }\n  ~r\n}\n", 1, &[("f(1, false)", "254"), ("f(1, true)", TRAP)]),
    ("E0508", "pub fn f(b: u8, c: bool) -> i64 {\n  if c {\n    val q = b / 0\n    _ = ~q\n  }\n  5\n}\n", 0, &[("f(1, false)", "5"), ("f(1, true)", TRAP)]),
    // A type written on one literal, which the literals beside it take too.
    ("E0233", "pub fn f(x: u8, c: bool) -> bool = x + 1 < (if c { 300 } else { ~3 })\n", 0, &[("f(253, false)", "false")]),
    // A middle written twice, whose literals take another type on each side.
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, s: u8[0..8]) -> bool = a < ~3 < b\n", 0, &[("f(0, 0, true, 0)", "false")]),
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, s: u8[0..8]) -> bool = a < 1 << s < b\n", 0, &[]),
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, s: u8[0..8]) -> bool = a < (if c { ~3 } else { 1 }) < b\n", 0, &[("f(0, 0, true, 0)", "false")]),
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, s: u8[0..8]) -> bool = a < [~3, 1][0] < b\n", 0, &[("f(0, 0, true, 0)", "false")]),
    ("E0113", "pub fn f(a: u8, b: i64) -> bool = a < 3 + 4 < b\n", 1, &[("f(6, 8)", "true"), ("f(7, 8)", "false"), ("f(6, 7)", "false")]),
    ("E0113", "pub fn f(a: u8, b: u8, c: i64) -> bool = a < ~b < c\n", 0, &[("f(249, 5, 251)", "true"), ("f(250, 5, 251)", "false"), ("f(0, 5, 250)", "false")]),
    // An arm no value reaches, without which its `match`, a statement, never ends, and so gives the
    // branch around it no type.
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8, c: bool) -> i64 {\n  val r = if c {\n    match l {\n      Light.Green => { return 1 }\n      Light.Amber => { return 2 }\n      Light.Red => { return 3 }\n      Light.Red => {}\n    }\n    b\n  } else { 5 }\n  ~r\n}\n", 0, &[("f(Light.Green, 1, false)", "250")]),
    // Two of them in two matches, each of which could go alone.
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8, c: bool) -> i64 {\n  val r = if c {\n    match l {\n      Light.Green => 5\n      Light.Amber => 7\n      Light.Red => 9\n      Light.Red => b\n    }\n  } else {\n    match l {\n      Light.Green => 5\n      Light.Amber => 7\n      Light.Red => 9\n      Light.Red => b\n    }\n  }\n  ~r\n}\n", 0, &[("f(Light.Green, 1, false)", "250")]),
    // A trap in a statement, without which the branch never ends.
    ("E0508", "pub fn f(b: u8, c: bool, d: bool) -> i64 {\n  val r = if c {\n    var y: u8 = 0\n    if d { return 1 } else { y = b / 0 }\n    b + y\n  } else { 5 }\n  ~r\n}\n", 0, &[("f(1, false, false)", "250")]),
    // One in a value that is dropped, whose branches share a type all the same.
    ("E0508", "pub fn f(b: u8, c: bool, n: u8) -> i64 {\n  _ = if c { b / 0 } else { 1 << n }\n  3\n}\n", 0, &[("f(1, false, 8)", TRAP), ("f(1, false, 7)", "3")]),
    // Two traps, of which each could go alone.
    ("E0508", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => b / 0\n    Light.Red => b % 0\n  }\n  ~r\n}\n", 0, &[("f(Light.Green, 1)", "250")]),
    // A type written on one operand, which the literals of the other take.
    ("E0233", "pub fn f(c: bool) -> bool = (if c { ~3 } else { 9223372036854775807 + 10 }) < 9223372036854775808\n", 0, &[("f(true)", "true"), ("f(false)", "false")]),
    // Assignments whose literals keep the type they had, or are the same in the new one.
    ("E0232", "pub enum St {\n  Idle\n  Wait(n: u8)\n}\npub fn f(k: u8) -> u8 {\n  var x: St = St.Wait(n: k)\n  match x {\n    St.Idle => {\n      x = St.Idle\n    }\n    St.Wait(n: _) => {\n      x = St.Wait(n: 1 << 3)\n    }\n  }\n  match x {\n    St.Idle => 0\n    St.Wait(n: w) => w\n  }\n}\n", 2, &[("f(1)", "8")]),
    ("E0232", "pub fn f(m: u8, n: u8[0..=8]) -> u8 {\n  var x: u8 = m\n  match x {\n    0 => {\n      x = if 1 << n > 4 { 7 } else { 9 }\n    }\n    _ => {}\n  }\n  x\n}\n", 1, &[("f(0, 8)", "7"), ("f(0, 1)", "9"), ("f(3, 1)", "3")]),
    ("E0232", "pub fn f(m: u8, b: u8) -> u8 {\n  var x: u8 = m\n  match x {\n    0 => {\n      x = (1 << 3) | b\n    }\n    _ => {}\n  }\n  x\n}\n", 1, &[("f(0, 1)", "9"), ("f(3, 1)", "3")]),
    ("E0232", "pub fn f(m: i64) -> i64 {\n  var x: i64 = m\n  match x {\n    0 => {\n      x = 1 << 3\n    }\n    _ => {}\n  }\n  x\n}\n", 1, &[("f(0)", "8"), ("f(3)", "3")]),
    // A `match` that becomes a value, whose arms no one type holds.
    ("E0232", "pub fn f(m: u128, a: u128, b: i128) -> u128 {\n  var x: u128 = m\n  match x {\n    0 => {\n      x = a\n    }\n    _ => {\n      x = b\n    }\n  }\n  x\n}\n", 0, &[("f(0, 3, 4)", "3")]),
    // One whose name, suffix or other branch gives its literals no type.
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, n: u8, d: i64) -> bool = a < 1 << n < b\n", 0, &[]),
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, n: u8, d: i64) -> bool = a < 1 << 8_u16 < b\n", 0, &[]),
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, n: u8, d: i64) -> bool = a < (if n > 3 { ~3 } else { 1 }) < b\n", 0, &[]),
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, n: u8, d: i64) -> bool = a < [~3, 1][n] < b\n", 0, &[]),
    ("E0113", "pub fn f(a: u8, b: i64, c: bool, n: u8, d: i64) -> bool = a < (if c {\n  _ = todo(\"later\")\n  d\n} else { ~3 }) < b\n", 0, &[]),
    // One beside another error that no edit of one place mends, after which an expression has a type
    // the checker guesses: an array of two types, and a type whose values come later. `hidden`
    // holds the programs that one edit mends.
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8, c: bool) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => [5, c][0]\n  }\n  ~r\n}\n", 0, &[("f(Light.Green, 1, true)", "250")]),
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => g(b).a\n  }\n  ~r\n}\npub fn g(b: u8) -> Q = todo(\"later\")\npub bitstruct Q: u8 {\n  a: u8 @bits(0..8)\n}\n", 0, &[]),
    // One beside what gives no type and is no error: a `todo` as an arm, one read through a `val`,
    // a `return` in a branch, and a variant written as a value.
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => todo(\"later\")\n  }\n  ~r\n}\n", 1, &[("f(Light.Green, 1)", "-6")]),
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, c: bool) -> i64 {\n  if c {\n    val y = todo(\"later\")\n    return y\n  }\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => 4\n  }\n  ~r\n}\n", 1, &[("f(Light.Green, false)", "-6")]),
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, c: bool) -> i64 {\n  val z: i64 = if c { return 3 } else { 1 }\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => 4\n  }\n  ~r + z\n}\n", 1, &[("f(Light.Green, true)", "3"), ("f(Light.Green, false)", "-5")]),
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn next(l: Light) -> Light = l\npub fn f(l: Light) -> i64 {\n  val k = next(Light.Green)\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => 4\n  }\n  match k {\n    Light.Green => ~r\n    Light.Amber => r\n    Light.Red => r\n  }\n}\n", 1, &[("f(Light.Green)", "-6")]),
    ("E0230", "pub enum Light {\n  Green\n  Amber\n  Red\n}\npub fn f(l: Light, b: u8) -> i64 {\n  val r = match l {\n    Light.Green => 5\n    Light.Amber => 7\n    Light.Red => 9\n    Light.Red => { return b }\n  }\n  ~r\n}\n", 1, &[("f(Light.Green, 1)", "-6")]),
];

/// How many fixes in a row a program here may need before it checks.
const MOST: usize = 3;

/// What `text` gives in the program `src`, which checks.
fn outcome(src: &str, text: &str) -> String {
    outcome_in(&check_program(src).expect("a program that checks"), text)
}

/// What a call gives in a module already checked: a program with many calls is checked once.
fn outcome_in(module: &CheckedModule, text: &str) -> String {
    let (name, args) = parse_call(text).expect("a call");
    match call(module, &name, args, Limits::default()).expect("a run of the interpreter") {
        Ok(v) => v.to_string(),
        Err(Stop::Trap(_)) => TRAP.to_string(),
        Err(stop) => stop.to_string(),
    }
}

/// `src` with the one place that holds `from` rewritten. A place that is not there, or is there
/// twice, fails, since the program would then not be the one its row says.
fn edited(src: &str, (from, to): (&str, &str)) -> String {
    assert_eq!(src.matches(from).count(), 1, "{from} in\n{src}");
    src.replacen(from, to, 1)
}

/// Every program that checks and that a chain of the fixes offered for `src` leads to, as text
/// and as the module the checker made of it. A chain
/// that ends in a program still refused, with no fix or past `most` of them, repaired nothing and
/// is a problem.
fn repaired(
    src: &str,
    found: &[Shown],
    most: usize,
    problems: &mut Vec<String>,
) -> Vec<(String, CheckedModule)> {
    let mut all = Vec::new();
    for fix in found.iter().flat_map(|d| &d.fixes) {
        let next = apply_fix(src, fix).expect("edits that apply");
        match check_program(&next) {
            Ok(module) => all.push((next, module)),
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
        for (next, module) in &all {
            for (text, want) in *calls {
                let got = outcome_in(module, text);
                if got != *want {
                    problems.push(format!("`{text}` gives {got}, and not {want}, in\n{next}"));
                }
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// With both fixes taken no run reaches the last `y`, which is then not narrowed into the `u8` the
/// function gives. Where the author takes one of them and changes the other divisor by hand, a run
/// reaches it again, and the narrowing is there: a value outside `u8` traps.
#[test]
fn test_a_result_no_run_reached_is_narrowed_once_a_run_reaches_it() {
    let src = "module kept\npub fn f(x: i64, d: i64, c: bool) -> u8 {\n  var y: i64 = x\n  if c { y /= 0 } else { y %= 0 }\n  y\n}\n";
    let found = check_program(src).err().unwrap_or_default();
    let traps: Vec<&Shown> = found.iter().filter(|d| d.code == "E0508").collect();
    let [first, second] = traps[..] else {
        panic!("{found:?}");
    };
    // The later edit first, so that the earlier one still finds its place.
    let both = apply_fix(src, &second.fixes[0]).expect("edits that apply");
    let both = apply_fix(&both, &first.fixes[0]).expect("edits that apply");
    for text in ["f(7, 1000, true)", "f(7, 1000, false)"] {
        assert_eq!(outcome(&both, text), TRAP, "{text} in\n{both}");
    }
    let one = apply_fix(src, &first.fixes[0]).expect("edits that apply");
    let one = edited(&one, ("y %= 0", "y %= d"));
    for (text, want) in [
        ("f(7, 1000, true)", TRAP),
        ("f(7, 1000, false)", "7"),
        ("f(300, 1000, false)", TRAP),
        ("f(-1, 1000, false)", TRAP),
    ] {
        assert_eq!(outcome(&one, text), want, "{text} in\n{one}");
    }
}

/// A program whose fix of `code` would be read from a type the checker guessed.
struct Hidden {
    code: &'static str,
    /// Where the error stands that the guess came from, as the message says it.
    because: &'static str,
    program: String,
    /// The edit that mends that error, as the author means it.
    mend: (&'static str, &'static str),
    /// The edit that puts what `code` refuses out of the way and keeps every type.
    twin: (&'static str, &'static str),
    call: &'static str,
    means: &'static str,
}

const HERE: &str =
    "is not checked while another error stands in this function, so mend that error first";
const DECLARED: &str =
    "is not checked while a declaration of this module is refused, so mend that declaration first";

/// A dead arm that gives `value`, beside literals alone, or beside the `u8` `n` in an `i64`.
fn dead_arm(params: &str, before: &str, beside: bool, value: &str) -> String {
    let (stated, green, amber, tail) = if beside {
        (": i64", "~5", "n", "r")
    } else {
        ("", "5", "7", "~r")
    };
    format!(
        "module kept
pub enum Light {{
  Green
  Amber
  Red
}}
pub fn f(l: Light, n: u8{params}) -> i64 {{
{before}  val r{stated} = match l {{
    Light.Green => {green}
    Light.Amber => {amber}
    Light.Red => 9
    Light.Red => {value}
  }}
  {tail}
}}
"
    )
}

/// A `match` on the place its arms assign, one of them `value`.
fn assigned(params: &str, before: &str, value: &str) -> String {
    format!(
        "module kept
pub fn f(m: i64, n: u8{params}) -> i64 {{
{before}  var x: i64 = m
  match x {{
    0 => {{ x = ~3 }}
    _ => {{ x = {value} }}
  }}
  x
}}
"
    )
}

/// The edit that makes the dead arm of [`dead_arm`] one no call reaches.
const ALIVE: (&str, &str) = (
    "Light.Red => 9\n    Light.Red",
    "Light.Red => 9\n    Light.Off",
);
/// The edit that makes the `match` of [`assigned`] read a copy.
const COPIED: (&str, &str) = ("  match x {", "  val copy = x\n  match copy {");

/// The programs of the reviews of this rule, one for each way the checker comes to guess.
fn hidden() -> Vec<Hidden> {
    let payload = "  val t = match j {\n    J.Wait(a: v) => v\n    J.Stop => 1\n  }\n";
    let two = "  val t = match j {\n    J.Wait(a: v, k: _) => v\n    J.Stop => 1\n  }\n";
    let arm = |because, program, mend, call, means| Hidden {
        code: "E0230",
        because,
        program,
        mend,
        twin: ALIVE,
        call,
        means,
    };
    let moved = |because, program, mend, call| Hidden {
        code: "E0232",
        because,
        program,
        mend,
        twin: COPIED,
        call,
        means: "-4",
    };
    let and = |program: String, declared: &str| program + declared;
    vec![
        // An error of the function: a type that is not known, and one that is a guess.
        arm(
            HERE,
            dead_arm("", "", false, "nn"),
            ("nn", "n"),
            "f(Light.Green, 1)",
            "250",
        ),
        moved(HERE, assigned("", "", "nn"), ("nn", "n"), "f(0, 1)"),
        arm(
            HERE,
            dead_arm(", c: bool", "", false, "if c { nn } else { 1 }"),
            ("nn", "n"),
            "f(Light.Green, 1, true)",
            "250",
        ),
        arm(
            HERE,
            and(
                dead_arm("", "  var t = n\n  bump(mut t)\n", true, "t"),
                "pub fn bump(mut t: u16) {\n  t = 1\n}\n",
            ),
            ("var t = n", "var t: u16 = n"),
            "f(Light.Green, 1)",
            "65530",
        ),
        // A declaration that is refused, and a type of one that there is not.
        arm(
            DECLARED,
            and(
                dead_arm(", p: P", "", false, "p.b"),
                "pub struct P {\n  a: u8\n  a: i64\n}\n",
            ),
            ("  a: i64", "  b: u8"),
            "f(Light.Green, 1, P(a: 1, b: 1))",
            "250",
        ),
        moved(
            DECLARED,
            and(
                assigned(", j: J", payload, "t"),
                "pub enum J {\n  Wait(a: U8)\n  Stop\n}\n",
            ),
            ("U8", "u8"),
            "f(0, 1, J.Wait(a: 9))",
        ),
        // Each kind of thing declared twice.
        arm(
            DECLARED,
            and(
                dead_arm("", "", true, "g(n)"),
                "pub fn g(b: u8) -> u16 = b\npub fn g(b: u8) -> u8 = b\n",
            ),
            ("pub fn g(b: u8) -> u8", "pub fn h(b: u8) -> u8"),
            "f(Light.Green, 1)",
            "65530",
        ),
        Hidden {
            code: "E0508",
            because: DECLARED,
            program: and(
                edited(
                    &edited(
                        &dead_arm("", "  val xs = [g(n), g(n)]\n", true, "xs[1]"),
                        (
                            "Light.Red => 9\n    Light.Red => xs[1]",
                            "Light.Red => xs[7]",
                        ),
                    ),
                    ("  r\n}\n", "  r + xs[0]\n}\n"),
                ),
                "pub fn g(b: u8) -> u16 = b\npub fn g(b: u8) -> u8 = b\n",
            ),
            mend: ("pub fn g(b: u8) -> u8", "pub fn h(b: u8) -> u8"),
            twin: ("xs[7]", "xs[1]"),
            call: "f(Light.Green, 0)",
            means: "65530",
        },
        moved(
            DECLARED,
            and(
                assigned(", p: P", "", "p.a"),
                "pub struct P {\n  a: i64\n}\npub struct P {\n  a: u8\n}\n",
            ),
            ("pub struct P {\n  a: i64", "pub struct Q {\n  a: i64"),
            "f(0, 1, P(a: 9))",
        ),
        moved(
            DECLARED,
            and(
                assigned(", p: P", "", "p.a"),
                "pub struct P {\n  a: i64\n  a: u8\n}\n",
            ),
            ("  a: i64", "  w: i64"),
            "f(0, 1, P(w: 1, a: 9))",
        ),
        moved(
            DECLARED,
            and(
                assigned(", j: J", payload, "t"),
                "pub enum J {\n  Wait(a: i64)\n  Stop\n}\npub enum J {\n  Wait(a: u8)\n  Stop\n}\n",
            ),
            (
                "pub enum J {\n  Wait(a: i64)",
                "pub enum H {\n  Wait(a: i64)",
            ),
            "f(0, 1, J.Wait(a: 9))",
        ),
        moved(
            DECLARED,
            and(
                assigned(", j: J", payload, "t"),
                "pub enum J {\n  Wait(a: i64)\n  Wait(a: u8)\n  Stop\n}\n",
            ),
            ("  Wait(a: i64)\n", ""),
            "f(0, 1, J.Wait(a: 9))",
        ),
        moved(
            DECLARED,
            and(
                assigned(", j: J", two, "t"),
                "pub enum J {\n  Wait(a: u8, k: U8)\n  Stop\n}\n",
            ),
            ("U8", "u8"),
            "f(0, 1, J.Wait(a: 9, k: 1))",
        ),
    ]
}

/// Beside an error the checker guesses a type after, the fix waits, and says for what. With the
/// fix first and the error mended after it, a literal took another type: that value is a problem
/// here. Once the error is mended the checker is asked, and a fix it then offers keeps the value.
#[test]
fn test_a_fix_waits_for_the_error_that_hides_a_type() {
    let mut problems = Vec::new();
    for h in hidden() {
        let found = check_program(&h.program).err().unwrap_or_default();
        let own: Vec<&Shown> = found.iter().filter(|d| d.code == h.code).collect();
        if own.is_empty() {
            problems.push(format!("no {} in {found:?}, in\n{}", h.code, h.program));
        }
        for d in own {
            if !d.message.ends_with(h.because) {
                problems.push(format!("`{}`, in\n{}", d.message, h.program));
            }
            for fix in &d.fixes {
                let next = apply_fix(&h.program, fix).expect("edits that apply");
                // The fix may have taken the error away with its arm.
                let next = next.replacen(h.mend.0, h.mend.1, 1);
                if check_program(&next).is_ok() {
                    let got = outcome(&next, h.call);
                    problems.push(format!("gives {got}, and not {}, in\n{next}", h.means));
                } else {
                    problems.push(format!("`{}` is offered, in\n{}", fix.message, h.program));
                }
            }
        }
        let mended = edited(&h.program, h.mend);
        let left = check_program(&mended).err().unwrap_or_default();
        if left.is_empty() || left.iter().any(|d| d.code != h.code) {
            problems.push(format!("{left:?} once mended, in\n{mended}"));
        }
        for d in &left {
            if d.message.ends_with(h.because) {
                problems.push(format!("`{}` once mended, in\n{mended}", d.message));
            }
        }
        for next in left.iter().flat_map(|d| &d.fixes) {
            let next = apply_fix(&mended, next).expect("edits that apply");
            if check_program(&next).is_ok() && outcome(&next, h.call) != h.means {
                problems.push(format!("not {}, in\n{next}", h.means));
            }
        }
        let twin = edited(&mended, h.twin);
        let twin = match h.code {
            "E0230" => edited(&twin, ("  Red\n}", "  Red\n  Off\n}")),
            _ => twin,
        };
        assert_eq!(outcome(&twin, h.call), h.means, "{twin}");
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}
