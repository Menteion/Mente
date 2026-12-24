//! How what the gate goes through grows with the mistakes of one item, and with the items that
//! hold one (`work.rs`).

use mente_syntax::producer::Producer;

use super::work::during;
use super::Shown;
use crate::check_program;

/// What every program declares.
const BESIDE: &str = "module m
pub enum Side {
A
B
C
}
pub enum Cell {
Empty
Held(n: i64)
}
pub struct P {
first: i64
other: i64
}
pub fn id(x: i64) -> i64 = x
pub fn sub(x: i64, y: i64) -> i64 = x - y
pub fn less(p: P) -> i64 = p.first - p.other
pub fn bump(mut x: i64, y: i64) -> i64 {
x = y
7
}
pub fn put(mut x: i64) {
x = 4
}
pub fn fill(mut x: u8) {
x = 4
}
pub fn down(x: i64) -> i64
decreases x
= x
pub fn take(x: i64) -> i64
requires x > 0
= x
pub fn pick(s: Side) -> i64 = match s {
Side.A => 11
Side.B => 12
Side.C => 13
}
";

/// A mistake, as often as it is asked for: the code it is refused with, what stands before it,
/// the mistake, with `#` for which one it is, and what stands after it.
type Row = (&'static str, &'static str, &'static str, &'static str);

const F: &str =
    "pub fn f(mut m: i64, a: i64, b: i64, c: bool, n: u8, s: i8, l: Side, k: Cell) -> i64 {\n";
const END: &str = "m\n}\n";
const LAID: &str = "pub b: u32\n}\n";

/// Mistakes each producer has a fix for, of one item where it can hold more than one.
fn rows(p: Producer) -> &'static [Row] {
    match p {
        Producer::CloseBrace => &[("E0103", "pub enum F {\n", "O#\n", "")],
        Producer::SeparateSuffix => &[("E0108", F, "m = a + 5i64\n", END)],
        Producer::RemoveEmptyPayload => &[("E0111", "pub enum E {\n", "O#()\n", "}\n")],
        Producer::PutArmInBlock => &[("E0111", F, "match l {\nSide.A => m = a\n_ => {}\n}\n", END)],
        Producer::RemoveSemicolon => &[("E0112", F, "m = a;\n", END)],
        Producer::SplitAtSemicolon => &[("E0112", F, "m = a; m += b\n", END)],
        Producer::StartNewLine => &[("E0112", F, "m = a m += b\n", END)],
        Producer::CompareTwice => &[("E0113", F, "m = if a < b < m { 1 } else { 2 }\n", END)],
        Producer::ParenthesizeOperand => &[("E0115", F, "m = a - if c { b } else { m }\n", END)],
        Producer::WriteBinding => &[("E0118", F, "let t# = a\nm = t#\n", END)],
        Producer::WriteMutArgument => &[("E0119", F, "put(&mut m)\n", END)],
        Producer::RemoveReference => &[("E0119", F, "m = id(&a)\n", END)],
        Producer::RemoveLifetime => &[("E0120", "", "pub fn g#<'a>(x: i64) -> i64 = x\n", "")],
        Producer::RemoveAsync => &[("E0121", "", "pub async fn g#(x: i64) -> i64 = x\n", "")],
        Producer::RemoveAwait => &[("E0121", F, "m = id(a).await\n", END)],
        Producer::RemoveUnwrap => &[("E0122", F, "m = id(a).unwrap()\n", END)],
        Producer::WriteTypeArguments => &[("E0123", F, "m = id::<i64>(a)\n", END)],
        Producer::WritePathDot => &[("E0123", F, "m = pick(Side::B)\n", END)],
        Producer::WriteWordOperator => &[("E0124", F, "m = if !c && c { a } else { b }\n", END)],
        Producer::WriteIfExpression => &[("E0125", F, "m = c ? a : b\n", END)],
        Producer::RemoveCast => &[("E0126", F, "m = a as i64\n", END)],
        Producer::RemoveComma => &[("E0128", "pub struct Q {\n", "i#: i64,\n", "z: i64\n}\n")],
        Producer::ParenthesizeFields => {
            &[("E0129", F, "m = less(P { first: a, other: b })\n", END)]
        }
        Producer::ParenthesizePayload => &[("E0130", "pub enum E {\n", "O# { n: i64 }\n", "}\n")],
        Producer::NamePayloadFields => &[("E0130", "pub enum E {\n", "O#(i64)\n", "}\n")],
        Producer::WriteCloseName => &[
            ("E0116", F, "val t#: Sied = l\nm = pick(t#)\n", END),
            ("E0201", F, "val count# = a\nm = cuont#\n", END),
            ("E0226", F, "m = less(P(frist: a, other: b))\n", END),
        ],
        Producer::RenameBinding => &[("E0202", F, "val a = b\nm = a\n", END)],
        Producer::DeclareType => &[("E0212", F, "val t# = n + s\nm = t#\n", END)],
        Producer::MakeParameterMut => &[("E0205", F, "a = b\n", END)],
        Producer::MarkMutArgument => &[("E0214", F, "put(m)\n", END)],
        Producer::DiscardValue => &[("E0217", F, "bump(mut m, a)\n", END)],
        Producer::KeepStatement => &[("E0218", F, "val t# = put(mut m)\n", END)],
        Producer::RemoveBinding => &[("E0218", F, "val t# = a\n", END)],
        Producer::RemoveCheckedBinding => &[("E0218", F, "val t#: u8 = a\n", END)],
        Producer::DiscardBinding => &[("E0218", F, "val t# = bump(mut m, a)\n", END)],
        Producer::BindFieldToNothing => &[(
            "E0218",
            F,
            "m = match k {\nCell.Empty => a\nCell.Held(n: k#) => b\n}\n",
            END,
        )],
        Producer::DeclareVal => &[("E0219", F, "var t# = a\nm = t#\n", END)],
        Producer::RemovePatternSuffix => {
            &[("E0221", F, "m = match n {\n0_u8 => a\n_ => b\n}\n", END)]
        }
        Producer::BindWide => &[("E0222", F, "val t#: i128 = a * b * a\nm = t#\n", END)],
        Producer::NameFields => &[("E0226", F, "m = less(P(a, b))\n", END)],
        Producer::RemoveEmptyArguments => &[("E0226", F, "m = pick(Side.B())\n", END)],
        Producer::BindEachField => {
            &[("E0226", F, "m = match k {\nCell.Empty => a\nCell.Held => b\n}\n", END)]
        }
        Producer::PassByPosition => &[("E0227", F, "m = sub(x: a, y: b)\n", END)],
        Producer::AddMissingArms => &[("E0229", F, "m = match l {\nSide.A => a\n}\n", END)],
        Producer::RemoveArm => &[
            ("E0230", F, "m = match n {\n0 => a\n0 => b\n_ => m\n}\n", END),
            ("E0230", "pub fn f(n: u8) -> u8 = match n {\n0 => 1\n", "0 => 2\n", "_ => 3\n}\n"),
        ],
        Producer::SplitWildcard => &[("E0231", F, "m = match l {\nSide.A => a\n_ => b\n}\n", END)],
        Producer::WriteTransition => {
            &[("E0232", F, "match m {\n0 => {\nm = a\n}\n_ => {\nm = b\n}\n}\n", END)]
        }
        Producer::MoveBound => &[("E0233", F, "m = if n < 256 { a } else { b }\n", END)],
        Producer::StateLiteralType => &[("E0233", F, "m = if n + 1 < 300 { a } else { b }\n", END)],
        Producer::WriteLeastBound => &[(
            "E0235",
            "pub fn g(\n",
            "x#: i64[-170141183460469231731687303715884105729..=3],\n",
            "z: i64) -> i64 = z\n",
        )],
        Producer::BindCondition => &[("E0236", F, "if bump(mut m, a) > 0 { m = b }\n", END)],
        Producer::BorrowFromOnly => &[(
            "E0311",
            "",
            "pub fn h#(d: []u8) -> []u8 from data = d\n",
            "",
        )],
        Producer::AlignToPowerOfTwo => &[(
            "E0410",
            "",
            "@layout(size: 8, align: 3)\npub struct S# {\n@bytes(0..8) pub v: u64\n}\n",
            "",
        )],
        Producer::RoundSizeUp => &[(
            "E0411",
            "",
            "@layout(size: 6, align: 4)\npub struct S# {\n@bytes(0..4) pub a: u32\n@bytes(4..6) pub b: u16\n}\n",
            "",
        )],
        Producer::WriteByteRange => &[("E0412", "@layout(size: 8, align: 4)\npub struct S {\n", "pub a#: u32\n", LAID)],
        Producer::MoveField => &[(
            "E0413",
            "",
            "@layout(size: 8, align: 4)\npub struct S# {\n@bytes(0..4) pub a: u32\n@bytes(6..8) pub b: u16\n}\n",
            "",
        )],
        Producer::GiveFieldItsBytes => &[(
            "E0414",
            "",
            "@layout(size: 4, align: 4)\npub struct S# {\n@bytes(0..0) pub a: u32\n}\n",
            "",
        )],
        Producer::FitFieldToType => &[(
            "E0415",
            "",
            "@layout(size: 8, align: 4)\npub struct S# {\n@bytes(0..4) pub a: u32\n@bytes(4..6) pub b: u32\n}\n",
            "",
        )],
        Producer::DeclareFieldsSize => &[(
            "E0416",
            "",
            "@layout(size: 8, align: 4)\npub struct S# {\n@bytes(0..4) pub a: u32\n}\n",
            "",
        )],
        Producer::MarkPacked => &[(
            "E0418",
            "",
            "@layout(size: 8, align: 4)\npub struct S# {\n@bytes(0..2) pub a: u16\n@bytes(2..6) pub b: u32\n@bytes(6..8) pub c: u16\n}\n",
            "",
        )],
        Producer::RaiseAlignment => &[(
            "E0419",
            "",
            "@layout(size: 8, align: 4)\npub struct S# {\n@bytes(0..8) pub v: u64\n}\n",
            "",
        )],
        Producer::BackWithUnsigned => &[(
            "E0420",
            "",
            "pub bitstruct B# : i8 {\n@bits(0..8) pub v: u8\n}\n",
            "",
        )],
        Producer::MoveBits => &[(
            "E0421",
            "",
            "pub bitstruct B# : u8 {\n@bits(0..4) pub a: u4\n@bits(5..8) pub b: u3\n}\n",
            "",
        )],
        Producer::FitBacking => &[(
            "E0423",
            "",
            "pub bitstruct B# : u16 {\n@bits(0..8) pub a: u8\n}\n",
            "",
        )],
        Producer::FitTypeToBits => &[(
            "E0424",
            "",
            "pub bitstruct B# : u8 {\n@bits(0..3) pub mode: u2\n@bits(3..8) pub rest: u5\n}\n",
            "",
        )],
        Producer::InsertGuard => &[
            ("E0504", F, "m = take(a - #)\n", END),
            // As many errors at one place, one of each clause of the function called there.
            (
                "E0504",
                "pub fn h(x: i64) -> i64\n",
                "requires x < #\n",
                "= x\npub fn g(x: i64) -> i64 = h(x)\n",
            ),
            (
                "E0504",
                "pub fn h(x: i64) -> i64\n",
                "requires x < 5\n",
                "= x\npub fn g(x: i64) -> i64 = h(x)\n",
            ),
        ],
        Producer::DeclareRefined => &[(
            "E0502",
            "",
            "pub fn t#(a: [4]i64) -> usize[0..4] {\nvar best: usize = 0\nvar i: usize = 1\nwhile i < 4 {\nif a[i] > a[best] {\nbest = i\n}\ni += 1\n}\nbest\n}\n",
            "",
        )],
        Producer::MarkClauses => &[(
            "E0503",
            "",
            "pub fn h#(x: i64) -> i64\nrequires x % 2 == 0\n= x\n",
            "",
        )],
        Producer::WriteUnreachable => {
            &[("E0508", F, "m = if c { a / 0 } else { b }\n", END)]
        }
        Producer::StateComplementType => &[("E0508", F, "val t#: u8 = ~3\nm = t#\n", END)],
    }
}

/// Half of the most mistakes a program has here: past the readings of one item (`MOST`).
const MANY: usize = 20;

/// Each fix asks of each error left, so the work may grow four times where the mistakes double.
/// What is worked out again for each fix grows eight times: seven, beside what does not.
const GROWS: usize = 5;

#[test]
fn test_what_the_gate_goes_through_never_grows_with_the_cube_of_the_mistakes() {
    let mut problems = Vec::new();
    for p in Producer::ALL {
        for (code, before, one, after) in rows(p) {
            let of = |n: usize| {
                let many: String = (0..n).map(|k| one.replace('#', &k.to_string())).collect();
                let src = format!("{BESIDE}{before}{many}{after}");
                let (work, found) = during(|| check_program(&src).err().unwrap_or_default());
                let errors = found.iter().filter(|d| d.code == *code).count();
                let mut fixes = found.iter().flat_map(|d| &d.fixes);
                (work, errors, fixes.any(|f| f.producer == p))
            };
            let ((once, few, _), (twice, many, shown)) = (of(MANY), of(2 * MANY));
            // Some checks stop at the first error, and one parser error can hide the next.
            let repeats = (few, many) == (1, 1) || (few >= MANY / 2 && many == 2 * few);
            if !shown || !repeats || twice == 0 || twice > GROWS * once {
                problems.push(format!(
                    "{p:?}: {few} and {many} of {code}, a fix shown: {shown}, {once} and {twice} gone through, of {one:?}"
                ));
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// What the module goes through is its text, whatever number of its functions the parser refuses:
/// split into its items again for each of them, it would grow with the square.
#[test]
fn test_what_the_gate_goes_through_grows_with_the_functions_the_parser_refuses() {
    let mut problems = Vec::new();
    // An error with no fix, and one with a fix.
    for (code, value, fixed) in [("E0110", "a +", false), ("E0124", "!a", true)] {
        let of = |n: usize| {
            let one = |k: usize| format!("pub fn f{k}(a: bool) -> bool {{\n{value}\n}}\n");
            let src = format!("module m\n{}", (0..n).map(one).collect::<String>());
            let (work, found) = during(|| check_program(&src).err().unwrap_or_default());
            let right = |d: &Shown| d.code == code && d.fixes.is_empty() != fixed;
            (work, found.iter().filter(|d| right(d)).count())
        };
        let ((once, few), (twice, many)) = (of(MANY), of(2 * MANY));
        if (few, many) != (MANY, 2 * MANY) || once == 0 || twice > 3 * once {
            problems.push(format!(
                "{value}: {few} and {many} of {code}, {once} and {twice} gone through"
            ));
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}
