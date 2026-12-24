//! What the checker's fixes write. A fix keeps what the program does, or its message says what
//! it changes (`spec/diagnostics.md`, item 4): each case here gives a program, the code it is
//! refused with, and the program its first fix writes, or none and what the message says then.

// A test's own file: a broken program or fix should end the test.
#![allow(clippy::expect_used)]

use mente_sema::check_source;
use mente_sema::gate::{apply_fix, Shown};
use mente_syntax::diagnostics::Applicability;

/// The functions the cases call, before each of them.
const HEAD: &str = "module m
struct Pair {
  a: u8
  b: u8
}
enum Shape {
  Dot
  Box(w: u8, h: u8)
}
pub fn bump(mut n: u8) -> u8 { 1 }
pub fn half(n: u8) -> u8 = n / 2
pub fn sub(a: u8, b: u8) -> bool = a > b
";

/// The one diagnostic of `code` that `body` is refused with.
fn refused(code: &str, body: &str) -> (String, Shown) {
    let src = format!("{HEAD}{body}");
    let found = check_source(&src).err().unwrap_or_default();
    let mut of: Vec<Shown> = found.iter().filter(|d| d.code == code).cloned().collect();
    assert_eq!(of.len(), 1, "{code} of {body}: {found:?}");
    (src, of.remove(0))
}

/// Checks that the first fix of the `code` `body` is refused with says `says` and writes
/// `fixed`, which has no error left.
fn repairs(code: &str, body: &str, says: &str, fixed: &str) {
    let (src, d) = refused(code, body);
    let fix = d.fixes.first().unwrap_or_else(|| panic!("no fix: {d:?}"));
    let written = apply_fix(&src, fix).expect("edits that apply");
    assert_eq!(written, format!("{HEAD}{fixed}"), "{code} of {body}");
    assert_eq!(fix.message, says, "{body}");
    let left = check_source(&written).err();
    assert_eq!(left, None, "{written}");
}

/// Checks that the `code` `body` is refused with has no fix, and that its message holds `says`.
fn offers_none(code: &str, body: &str, says: &str) {
    let (_, d) = refused(code, body);
    assert_eq!(d.fixes, Vec::new(), "{body}");
    assert!(d.message.contains(says), "{}: {body}", d.message);
}

/// Removing a value nobody reads removes what working it out does: a value that may trap, may
/// not end or changes something is discarded instead, and where it then lands in no type, the
/// message says that its fit is no longer checked.
#[test]
fn test_a_value_nobody_reads_still_runs_where_it_does_something() {
    let f = |line: &str| {
        format!("pub fn f(a: u8, b: u8, w: u16, xs: [4]u8) -> u8 {{\n  {line}\n  a\n}}\n")
    };
    let runs = "discard the value, which still runs";
    for (line, says, fixed) in [
        ("val x = half(a)", runs.to_string(), "_ = half(a)"),
        ("val x = xs[a]", runs.to_string(), "_ = xs[a]"),
        (
            "val x = todo(\"later\")",
            runs.to_string(),
            "_ = todo(\"later\")",
        ),
        ("val x: bool = sub(a, b)", runs.to_string(), "_ = sub(a, b)"),
        ("val x = a / b", runs.to_string(), "_ = a / b"),
        (
            "val x = a - b",
            format!("{runs}, and no longer check that it fits `u8`"),
            "_ = a - b",
        ),
        (
            "var x: u8[0..=127] = half(a)",
            format!("{runs}, and no longer check that it fits `u8[0..=127]`"),
            "_ = half(a)",
        ),
        (
            "val x: [2]u8 = [half(a) + 1, 1]",
            format!("{runs}, and no longer check that it fits `[2]u8`"),
            "_ = [half(a) + 1, 1]",
        ),
        // What does nothing goes with its name.
        ("val x = a", "remove `x`".to_string(), ""),
        ("val x: u8 = 3", "remove `x`".to_string(), ""),
        ("val x = not (a == b)", "remove `x`".to_string(), ""),
        (
            "val x: u8 = w",
            "remove `x`, and no longer check that it fits `u8`".to_string(),
            "",
        ),
    ] {
        repairs("E0218", &f(line), &says, &f(fixed));
    }
}

/// Which values land with a check that may fail: those of which some integer, by its static
/// range, lies outside the type or the refinement it lands in, whatever form gives it. What
/// always fits loses no check, and a message that says it does is wrong too.
#[test]
fn test_a_fix_names_the_check_a_dropped_value_loses() {
    let f = |line: &str| {
        format!(
            "pub fn f(a: u8, b: u8, c: bool, i: i8, j: i8, l: i64, p: Pair, w: u16, ws: [2]u16, xs: [2]u8) -> u8 {{\n  {line}\n  a\n}}\n"
        )
    };
    let none = None;
    let u8s = Some("u8");
    let i8s = Some("i8");
    let few = Some("u8[0..=9]");
    let below = Some("u8[0..9]");
    let from = Some("u8[1..=9]");
    let named = Some("u8[0..=a]");
    let fews = Some("[2]u8[0..=9]");
    let pair = Some("[2]u8");
    let nested = Some("[1][2]u8");
    for (line, loses) in [
        // A type of its own, and one the value's range does not lie in.
        ("val x: u8 = 3", none),
        ("val x: u8 = a", none),
        ("val x: u16 = a", none),
        ("val x: u8 = a & b", none),
        ("val x: u8 = xs[0]", none),
        ("val x: u8 = p.a", none),
        ("val x: [2]u8 = xs", none),
        ("val x: [2]u8 = [3, a]", none),
        ("val x: [2]u8 = [a; 2]", none),
        ("val x: u8 = w", u8s),
        ("val x: u8 = ws[0]", u8s),
        ("val x: [2]u8 = [3, w]", pair),
        ("val x: [2]u8 = [w; 2]", pair),
        ("val x: [1][2]u8 = [[3, w]]", nested),
        ("val x: [1][2]u8 = [[3, a]]", none),
        // No integer lands.
        ("val x: bool = c and a > 1", none),
        ("val x: [2]bool = [c, true]", none),
        ("val x: Pair = p", none),
        ("val x: [1]Pair = [p]", none),
        // The bounds of a refinement, each of them, and one that is no literal.
        ("val x: u8[0..=9] = 3", none),
        ("val x: u8[0..=9] = a", few),
        ("val x: u8[0..=9] = if c { 1 } else { 9 }", none),
        ("val x: u8[0..=9] = if c { 1 } else { 10 }", few),
        ("val x: u8[0..9] = if c { 1 } else { 8 }", none),
        ("val x: u8[0..9] = if c { 1 } else { 9 }", below),
        ("val x: u8[1..=9] = if c { 1 } else { 9 }", none),
        ("val x: u8[1..=9] = if c { 0 } else { 9 }", from),
        ("val x: u8[0..=a] = 0", named),
        ("val x: [2]u8[0..=9] = [3, 9]", none),
        ("val x: [2]u8[0..=9] = [3, a]", fews),
        // With no type written, what an operation computes lands in the type of its operands.
        ("val x = p.a", none),
        ("val x = 300", none),
        ("val x = -5", none),
        ("val x = a + 1", u8s),
        ("val x = [1, a + 1]", pair),
        ("val x = a % b", none),
        ("val x = a >> b", none),
        ("val x = a << b", none),
        ("val x = i / j", i8s),
        // A static range is what decides whether the check is there to run: this remainder's holds 128.
        ("val x = i % j", i8s),
        // What an operand is checked for is checked still.
        ("val x = ~(a + b)", none),
        ("val x = 1 | (a + b)", none),
        ("val x = a | (if c { return 1 } else { 300 })", none),
        // A literal outside its type is refused only where it always lands, so one in a branch or an
        // arm is checked where it does. Beside no type of another branch it lands in `i64`.
        ("val x: u8 = if c { 1 } else { 255 }", none),
        ("val x: u8 = if c { 1 } else { 300 }", u8s),
        ("val x: u8 = if c { 1 } else if a > 1 { w } else { 2 }", u8s),
        ("val x: u8 = if c { return a } else { 2 }", none),
        ("val x: u16 = if c { a } else { 300 }", none),
        ("val x = if c { a } else { 300 }", u8s),
        ("val x = if c { a } else { 200 }", none),
        ("val x = if c { a } else { 300_u16 }", none),
        ("val x = if c { half(a) } else { 300 }", u8s),
        ("val x = if c {\n    half(a)\n  } else {\n    300\n  }", u8s),
        ("val x = if c { 1 } else { 300 }", none),
        ("val x = if c { ~3 } else { 300 }", none),
        ("val x = if c { l } else { 300 }", none),
        ("val x = if c { l | 300 } else { 1 }", none),
        (
            "val x = match c {\n    true => a\n    false => 300\n  }",
            u8s,
        ),
        (
            "val x: u8 = match c {\n    true => { w }\n    false => 2\n  }",
            u8s,
        ),
        (
            "val x: u8 = match c {\n    true => { a }\n    false => 2\n  }",
            none,
        ),
        // The elements of an array in a branch, too.
        ("val x: [2]u8 = if c { [1, 2] } else { [3; 2] }", none),
        ("val x: [2]u8 = if c { [1, 2] } else { [1, 300] }", pair),
        ("val x = if c { [a, 2] } else { [1, 300] }", pair),
        ("val x = if c { xs } else { [300; 2] }", pair),
        ("val x = if c { a } else { [1, 300][0] }", u8s),
        ("val x = if c { a } else { [1, 100][0] }", none),
        ("val x = if c { [1, 2] } else { [1, 300] }", none),
        ("val x = if c { [1, 300][0] } else { 3 }", none),
    ] {
        let (_, d) = refused("E0218", &f(line));
        let fix = d.fixes.first().unwrap_or_else(|| panic!("no fix: {d:?}"));
        let rest = fix.message.strip_prefix("remove `x`").or_else(|| {
            fix.message
                .strip_prefix("discard the value, which still runs")
        });
        let says = loses.map_or_else(String::new, |t| {
            format!(", and no longer check that it fits `{t}`")
        });
        assert_eq!(rest, Some(says.as_str()), "{line}");
    }
}

/// A call that gives nothing leaves nothing to discard: its fix keeps the call alone, with the
/// parentheses around it.
#[test]
fn test_a_call_without_a_value_stands_alone() {
    let set = "fn set(mut x: u8) {\n  x = 3\n}\n";
    for call in ["set(mut a)", "(set(mut a))"] {
        let f = |line: &str| format!("{set}pub fn f(mut a: u8) -> u8 {{\n  {line}\n  a\n}}\n");
        repairs(
            "E0218",
            &f(&format!("val x = {call}")),
            "keep the call alone, which gives no value",
            &f(call),
        );
    }
    // An `if` or a `match` whose branches give nothing is no value either, whatever is bound in
    // them, and one that leaves says nothing of the others.
    for choice in [
        "if c { set(mut a) } else { set(mut a) }",
        "if c { a = 3 } else { a = 4 }",
        "if c { return 1 } else { set(mut a) }",
        "if c { set(mut a) } else if a > 3 { a = 1 } else { a = 4 }",
        "if c { set(mut a) }",
        "match c {\n    true => set(mut a)\n    false => { a = 4 }\n  }",
    ] {
        let f =
            |line: &str| format!("{set}pub fn f(mut a: u8, c: bool) -> u8 {{\n  {line}\n  a\n}}\n");
        for named in ["val x", "val x: u8"] {
            repairs(
                "E0218",
                &f(&format!("{named} = {choice}")),
                "keep the statement alone, which gives no value",
                &f(choice),
            );
        }
    }
}

/// An argument given by name to a `mut` parameter is written as one given by position is, so
/// the call is refused, and no `var` it changes is said never to be assigned.
#[test]
fn test_a_named_mut_argument_counts_as_a_write() {
    let codes = |call: &str| -> Vec<&str> {
        let body = format!("pub fn f() -> u8 {{\n  var x: u8 = 1\n  _ = {call}\n  x\n}}\n");
        let found = check_source(&format!("{HEAD}{body}")).err();
        found.iter().flatten().map(|d| d.code).collect()
    };
    assert!(codes("bump(n: x)").contains(&"E0227"));
    assert!(!codes("bump(n: x)").contains(&"E0219"));
    // Only the parameter that is `mut` makes a write of its argument.
    assert!(codes("half(n: x)").contains(&"E0219"));
}

/// Removing only the declaration of a `var` leaves its assignments, which then name nothing.
#[test]
fn test_a_var_only_assigned_is_not_removed_without_its_assignments() {
    offers_none(
        "E0218",
        "pub fn f(a: u8) -> u8 {\n  var x: u8 = 1\n  x = a\n  a\n}\n",
        "or remove it and every assignment to it",
    );
}

/// A `var` passed without its `mut` to a parameter that is `mut` is changed by the call: it is
/// refused for the mark alone, since a `val` could not take it.
#[test]
fn test_an_unmarked_mut_argument_counts_as_a_write() {
    let body = "pub fn f() -> u8 {\n  var x: u8 = 1\n  _ = bump(x)\n  x\n}\n";
    let codes: Vec<&str> = check_source(&format!("{HEAD}{body}"))
        .err()
        .unwrap_or_default()
        .iter()
        .map(|d| d.code)
        .collect();
    assert_eq!(codes, ["E0214"]);
    repairs(
        "E0214",
        body,
        "mark the argument `mut`",
        &body.replace("bump(x)", "bump(mut x)"),
    );
    // Only the parameter that is `mut` makes a write of its argument.
    refused(
        "E0219",
        "pub fn f() -> u8 {\n  var x: u8 = 1\n  _ = half(x)\n  x\n}\n",
    );
}

/// A rename covers the bounds of refinements that name the binding, `name` and `name.len`, and
/// no bound that names another.
#[test]
fn test_a_rename_covers_the_bounds_of_refinements() {
    repairs(
        "E0202",
        "pub fn f(a: u8) -> u8 {\n  if a > 9 {\n    val n: u8 = 7\n    val i: u8[0..=n] = 1\n    return i\n  }\n  val n: u8 = 5\n  val j: u8[0..=n] = 2\n  j\n}\n",
        "rename this `n` and its uses to `n2`",
        "pub fn f(a: u8) -> u8 {\n  if a > 9 {\n    val n: u8 = 7\n    val i: u8[0..=n] = 1\n    return i\n  }\n  val n2: u8 = 5\n  val j: u8[0..=n2] = 2\n  j\n}\n",
    );
    repairs(
        "E0220",
        "pub fn f(half: [4]u8, i: usize[0..half.len]) -> u8 = half[i]\n",
        "rename this `half` and its uses to `half2`",
        "pub fn f(half2: [4]u8, i: usize[0..half2.len]) -> u8 = half2[i]\n",
    );
    repairs(
        "E0220",
        "pub fn f(half: u8, i: u8[half..=255]) -> u8 = i - half\n",
        "rename this `half` and its uses to `half2`",
        "pub fn f(half2: u8, i: u8[half2..=255]) -> u8 = i - half2\n",
    );
}

/// The names of a call's arguments go only where the arguments stand in the parameters' order:
/// in another, passing them by position would pass each to the wrong parameter.
#[test]
fn test_named_arguments_lose_their_names_only_in_order() {
    let says = "pass the arguments by position";
    repairs(
        "E0227",
        "pub fn f() -> bool = sub(a: 5, b: 1)\n",
        says,
        "pub fn f() -> bool = sub(5, 1)\n",
    );
    repairs(
        "E0227",
        "pub fn f(x: u8) -> bool = sub(a: (x), b: (x) / 2)\n",
        says,
        "pub fn f(x: u8) -> bool = sub((x), (x) / 2)\n",
    );
    for call in ["sub(b: 1, a: 5)", "sub(a: 5)", "sub(a: 5, c: 1)"] {
        offers_none(
            "E0227",
            &format!("pub fn f() -> bool = {call}\n"),
            "whose arguments are positional",
        );
    }
}

/// What a fix quotes, replaces or writes before is the expression whole, the parentheses around
/// it and around its operands included.
#[test]
fn test_a_fix_takes_an_expression_with_its_parentheses() {
    let f = |line: &str| {
        format!("pub fn f(a: u8, b: u8) -> u8 {{\n  var y: u8 = a\n  y = b\n  {line}\n  y\n}}\n")
    };
    for (code, line, says, fixed) in [
        (
            "E0214",
            "y = bump((y))",
            "mark the argument `mut`",
            "y = bump(mut (y))",
        ),
        (
            "E0217",
            "((a) == b)",
            "discard it on purpose",
            "_ = ((a) == b)",
        ),
        (
            "E0217",
            "(half(a))",
            "discard it on purpose",
            "_ = (half(a))",
        ),
        (
            "E0217",
            "match a == b {\n    true => (half(b))\n    false => { y = 1 }\n  }",
            "discard it on purpose",
            "match a == b {\n    true => { _ = (half(b)) }\n    false => { y = 1 }\n  }",
        ),
        (
            "E0233",
            "if (a & 7) < 256 { y = 1 }",
            "write `(a & 7) <= 255`, which says the same over `u8`",
            "if (a & 7) <= 255 { y = 1 }",
        ),
        (
            "E0233",
            "if ((256) > (a & 7)) { y = 1 }",
            "write `255 >= (a & 7)`, which says the same over `u8`",
            "if (255 >= (a & 7)) { y = 1 }",
        ),
        (
            "E0233",
            "if a + b < (300) { y = 1 }",
            "state the literal's type, `(300_u16)`, so that it is compared exactly",
            "if a + b < (300_u16) { y = 1 }",
        ),
        (
            "E0233",
            "if a - b < -(1) { y = 1 }",
            "state the literal's type, `-(1_i8)`, so that it is compared exactly",
            "if a - b < -(1_i8) { y = 1 }",
        ),
    ] {
        repairs(code, &f(line), says, &f(fixed));
    }
    repairs(
        "E0226",
        "pub fn f(x: u8) -> Pair = Pair((x), (x) / 2)\n",
        "name each field",
        "pub fn f(x: u8) -> Pair = Pair(a: (x), b: (x) / 2)\n",
    );
    repairs(
        "E0226",
        "pub fn f(x: u8) -> Shape = Shape.Box((x), (x) / 2)\n",
        "name each field",
        "pub fn f(x: u8) -> Shape = Shape.Box(w: (x), h: (x) / 2)\n",
    );
    repairs(
        "E0231",
        "pub fn f(s: Shape) -> u8 = match s {\n  Shape.Dot => 1\n  _ => (1 + 1) / (2)\n}\n",
        "write an arm for each value left",
        "pub fn f(s: Shape) -> u8 = match s {\n  Shape.Dot => 1\n  Shape.Box(w: _, h: _) => (1 + 1) / (2)\n}\n",
    );
    repairs(
        "E0232",
        "pub fn f(mut s: Pair) -> u8 {\n  match s.a {\n    0 => { s.a = (1 + 1) / (2) }\n    _ => {}\n  }\n  1\n}\n",
        "write it as a transition, `s.a = match s.a { ... }`",
        "pub fn f(mut s: Pair) -> u8 {\n  s.a = match s.a {\n    0 => { (1 + 1) / (2) }\n    _ => { s.a }\n  }\n  1\n}\n",
    );
}

/// A fix writes around the text it keeps, so a mistake in that text is not the fix's, and one the
/// parser reads only once the first is mended is named by the fix that shows it. Each case is a
/// function's body, the code, what the message of its first diagnostic's fix says, and the body the
/// fix leaves.
#[test]
fn test_a_mistake_beside_another_keeps_its_fix() {
    for (code, body, says, fixed) in [
        (
            "E0125",
            "val z: u8 = a ? 1 : b ? 2 : 3\n  z",
            "write it as an `if` expression",
            "val z: u8 = if a { 1 } else { b ? 2 : 3 }\n  z",
        ),
        (
            "E0125",
            "val z: u8 = a || b ? 1 : 2\n  z",
            "write it as an `if` expression",
            "val z: u8 = if a || b { 1 } else { 2 }\n  z",
        ),
        ("E0124", "_ = !(!a and b)\n  x", "write `not`", "_ = not (!a and b)\n  x"),
        ("E0124", "_ = !!a\n  x", "write `not`", "_ = not !a\n  x"),
        (
            "E0115",
            "x + if a { 1 + if b { 1 } else { 2 } } else { 3 }",
            "put the `if` expression in parentheses",
            "x + (if a { 1 + if b { 1 } else { 2 } } else { 3 })",
        ),
        (
            "E0111",
            "var m: bool = a\n  match a {\n    true => m = b ? a : b\n    false => {}\n  }\n  if m { x } else { 1 }",
            "put the assignment in a block",
            "var m: bool = a\n  match a {\n    true => { m = b ? a : b }\n    false => {}\n  }\n  if m { x } else { 1 }",
        ),
        (
            "E0108",
            "val z: u8 = 5u8;\n  z",
            "it leaves `E0112` to mend",
            "val z: u8 = 5_u8;\n  z",
        ),
        (
            "E0115",
            "val z: u8 = 1 + if a { 1 } else { 2 };\n  z",
            "it leaves `E0112` to mend",
            "val z: u8 = 1 + (if a { 1 } else { 2 });\n  z",
        ),
        (
            "E0113",
            "var m: bool = a\n  match a {\n    true => m = 0 < x < 9\n    false => {}\n  }\n  if m { x } else { 1 }",
            "it leaves `E0111` to mend",
            "var m: bool = a\n  match a {\n    true => m = 0 < x and x < 9\n    false => {}\n  }\n  if m { x } else { 1 }",
        ),
        (
            "E0217",
            "match a {\n    true => sub(half(x), cuont)\n    false => {}\n  }\n  x",
            "discard it on purpose",
            "match a {\n    true => { _ = sub(half(x), cuont) }\n    false => {}\n  }\n  x",
        ),
    ] {
        let module = |body: &str| {
            format!("{HEAD}pub fn f(a: bool, b: bool, x: u8) -> u8 {{\n  {body}\n}}\n")
        };
        let src = module(body);
        let found = check_source(&src).err().unwrap_or_default();
        let d = found.iter().find(|d| d.code == code);
        let d = d.unwrap_or_else(|| panic!("no {code} of {body}: {found:?}"));
        let fix = d.fixes.first().unwrap_or_else(|| panic!("no fix: {d:?}"));
        assert_eq!(apply_fix(&src, fix), Ok(module(fixed)));
        assert!(fix.message.contains(says), "{}: {body}", fix.message);
    }
}

/// An edit at a function's own start stands above it, as an attribute does.
#[test]
fn test_a_private_function_gets_the_fixes_above_it() {
    let (_, public) = refused(
        "E0503",
        "pub fn f(a: u8) -> u8\n  requires a & 3 < 5\n= a\n",
    );
    let (src, private) = refused("E0503", "fn f(a: u8) -> u8\n  requires a & 3 < 5\n= a\n");
    let said = |d: &Shown| -> Vec<String> { d.fixes.iter().map(|f| f.message.clone()).collect() };
    assert_eq!(said(&private), said(&public));
    assert_eq!(private.fixes.len(), 2);
    for fix in &private.fixes {
        let written = apply_fix(&src, fix).expect("edits that apply");
        assert_eq!(check_source(&written).err(), None, "{written}");
    }
}

/// Two guards at one statement are lines beside each other, so they are proven at once. Those of
/// one body that is an expression each write its block, so each is proven alone.
#[test]
fn test_guards_at_one_place_are_proven_together_where_each_is_a_line() {
    let h = "pub fn h(n: u8) -> u8\n  requires n < 5\n= 1\n";
    let value = "h(a) / 2 + h(b) / 2";
    for (body, together) in [
        (
            format!("{{\n  val r = {value}\n  r\n}}"),
            "; proven with the other guards offered in this function",
        ),
        (format!("= {value}"), ""),
        (
            format!("{{\n  match c {{\n    0 => {value}\n    _ => 1\n  }}\n}}"),
            "",
        ),
        // Two blocks apart from each other are both written.
        (
            "{\n  match c {\n    0 => h(a)\n    _ => h(b)\n  }\n}".to_string(),
            "; proven with the other guards offered in this function",
        ),
    ] {
        let src = format!("{HEAD}{h}pub fn f(a: u8, b: u8, c: u8) -> u8 {body}\n");
        let found = check_source(&src).err().unwrap_or_default();
        let said: Vec<&str> = found
            .iter()
            .flat_map(|d| &d.fixes)
            .map(|f| f.message.as_str())
            .collect();
        let insert = |x: &str| {
            format!("insert `guard {x} < 5 else {{ todo(\"{x} < 5 is false here\") }}`{together}")
        };
        assert_eq!(said, [insert("a"), insert("b")], "{body}");
    }
}

/// Every error with the same guard is proven by one proof of it, also where the guard opens a
/// block: were each to cost one, the last of them would pass the limit of a function's proofs.
#[test]
fn test_a_guard_of_many_errors_is_proven_once() {
    let g = "pub fn g(a: u8) -> u8\n  requires a < 10\n= a\n";
    let calls = ["g(a)"; 8].join(" & ");
    let bounds = "  requires b < c and c < d and d < e and e < h\n";
    for body in [
        format!("= {calls}"),
        format!("{{\n  match b {{\n    0 => {calls}\n    _ => 1\n  }}\n}}"),
    ] {
        let params = "a: u8, b: u8, c: u8, d: u8, e: u8, h: u8";
        let src = format!("{HEAD}{g}pub fn f({params}) -> u8\n{bounds}{body}\n");
        let found = check_source(&src).err().unwrap_or_default();
        let said: Vec<Vec<&str>> = found
            .iter()
            .map(|d| d.fixes.iter().map(|f| f.message.as_str()).collect())
            .collect();
        let insert = "insert `guard a < 10 else { todo(\"a < 10 is false here\") }`";
        assert_eq!(said, vec![vec![insert]; 8], "{body}");
        for fix in found.iter().flat_map(|d| &d.fixes) {
            let written = apply_fix(&src, fix).expect("edits that apply");
            assert_eq!(check_source(&written).err(), None, "{written}");
        }
    }
}

/// Three fixes of the parser that keep the program its author meant, which an editor may apply
/// unasked: no recorded diagnostic shows them.
#[test]
fn test_a_fix_that_only_respells_is_machine_applicable() {
    for (code, body, says, fixed) in [
        (
            "E0111",
            "pub enum E {\n  On()\n  Off\n}\n",
            "remove the empty parentheses",
            "pub enum E {\n  On\n  Off\n}\n",
        ),
        (
            "E0112",
            "pub fn f() -> u8 {\n  val x: u8 = 1; x\n}\n",
            "start the next statement on a new line",
            "pub fn f() -> u8 {\n  val x: u8 = 1\nx\n}\n",
        ),
        (
            "E0130",
            "pub enum E {\n  On { n: u8 }\n  Off\n}\n",
            "write the payload in parentheses",
            "pub enum E {\n  On ( n: u8 )\n  Off\n}\n",
        ),
    ] {
        repairs(code, body, says, fixed);
        let (_, d) = refused(code, body);
        let applicability = d.fixes.first().map(|f| f.applicability);
        let machine = Some(Applicability::MachineApplicable);
        assert_eq!(applicability, machine, "{code} of {body}");
    }
}
