//! A mistake planted for every producer of fixes, in programs whose meaning is known.
//!
//! Each row of [`mistakes`] is a text with `$wrong$right$` in it. The right program is accepted,
//! and is what the wrong one means. Every fix the checker shows of the wrong program is applied,
//! and what it leads to gives what the right program gives, in the result and in the `mut`
//! parameter, in every call. A fix that says what it changes has no value to compare: the program
//! then checks, or the fix names what is left.
//!
//! The match is over every producer, so one without a row does not compile, and every program of
//! a row must have the fix, so a checker that offers nothing fails.
//!
//! A mistake seldom stands alone, and a fix that is right alone may be withheld beside another
//! error, or where the code around it differs. So each is planted in every [`Around`] too.

use mente_syntax::producer::{Difference, Producer};

use mente_sema::gate::apply_fix;
use mente_sema::{check_program, CheckedModule};

use super::{outcome_in, repaired, MOST};

/// What every program declares beside `f`.
const HEAD: &str = "module planted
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
pub fn cell(x: i64) -> Cell = if x > 1 { Cell.Held(n: x) } else { Cell.Empty }
pub fn small(x: i64) -> i64[0..=9] = if x < 0 or x > 9 { 5 } else { x }
pub fn of_result(o: i64, a: i64, b: i64, c: bool, n: u8, s: i8, l: Side) -> i64 {
var m = o
f(mut m, a, b, c, n, s, l)
}
pub fn of_m(o: i64, a: i64, b: i64, c: bool, n: u8, s: i8, l: Side) -> i64 {
var m = o
_ = f(mut m, a, b, c, n, s, l)
m
}
";

/// The arguments of every call: they reach each side of a condition, and each trap.
const CALLS: &[&str] = &[
    "1, 2, 3, true, 0, -1, Side.A",
    "0, -4, 8, false, 1, 0, Side.B",
    "5, 0, 0, true, 255, 127, Side.C",
    "-2, 9, -7, false, 3, -128, Side.A",
    "40, 1, 100, true, 7, 5, Side.B",
    "3, 9223372036854775807, 2, false, 200, 1, Side.C",
];

/// Where the text of a mistake stands.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    /// A value of `i64` in `f`.
    Value,
    /// Statements of `f`.
    Steps,
    /// Declarations, with a `g` of one `i64` to `i64` that `f` calls.
    Beside,
}
use Place::{Beside, Steps, Value};

/// What a mistake is planted beside.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Around {
    /// Nothing: public functions, whose other text is right.
    Alone,
    /// Private functions.
    Private,
    /// A `;` that ends the mistake's last line.
    Semicolon,
    /// An arm that assigns with no block.
    Arm,
    /// Each of [`SECOND`] of a quarter, in a value the mistake holds.
    Within(Quarter),
}

/// A quarter of the programs that hold a second mistake: checking them all in one test took most
/// of its time limit on Windows (`.config/nextest.toml`). Every program is of one quarter, so a
/// new one is checked, and no code but its test names a quarter as a value, so one that lost its
/// test is a variant never constructed, which the lints of CI refuse.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Quarter {
    First,
    Second,
    Third,
    Fourth,
}

impl Quarter {
    /// Whether the program `at` of a mistake is of this quarter.
    fn holds(self, at: usize) -> bool {
        let quarter = at % 4;
        match self {
            Quarter::First => quarter == 0,
            Quarter::Second => quarter == 1,
            Quarter::Third => quarter == 2,
            Quarter::Fourth => quarter == 3,
        }
    }
}

/// The values of `i64` that hold a second mistake, each with the right one: those the parser
/// refuses, then those the checker does.
const SECOND: &[(&str, &str)] = &[
    ("id(&a)", "id(a)"),
    ("id(b).unwrap()", "id(b)"),
    ("id(b as i64)", "id(b)"),
    ("pick(Side::B)", "pick(Side.B)"),
    (
        "(a - if c { 1 } else { b })",
        "(a - (if c { 1 } else { b }))",
    ),
    ("pick(Side.B())", "pick(Side.B)"),
    ("less(P(a, b))", "less(P(first: a, other: b))"),
    ("sub(x: a, y: b)", "sub(a, b)"),
];

impl Around {
    /// The programs of `mistake` planted here, none where it cannot stand here. One that never
    /// checks is not planted beside a second mistake.
    fn programs(self, &(code, place, text, after): &Mistake) -> usize {
        let stands = match self {
            Around::Alone => true,
            Around::Private => place == Beside,
            // One refused with `E0112` is already about where a line ends.
            Around::Semicolon => {
                place != Beside && after.is_empty() && code != "E0112" && !text.ends_with('}')
            }

            Around::Arm => place == Value && after.is_empty(),
            Around::Within(_) => {
                return if text.contains("@v") && after.is_empty() {
                    SECOND.len()
                } else {
                    0
                }
            }
        };
        if stands {
            PROGRAMS
        } else {
            0
        }
    }

    /// Whether the program `at` is checked here.
    fn holds(self, at: usize) -> bool {
        match self {
            Around::Alone | Around::Private | Around::Semicolon | Around::Arm => true,
            Around::Within(quarter) => quarter.holds(at),
        }
    }
}

/// A mistake: the code it is refused with, where it stands, its text, and the code of what the
/// fix leaves, where the program does not check with it alone: such a program has no value to
/// compare. Each of its [`PROGRAMS`] must have the fix.
///
/// In the text, `@v` and `@w` stand for a value each, `@z` for one that reads no `m`, and `@n`
/// and `@o` for a name each.
type Mistake = (&'static str, Place, &'static str, &'static str);

/// The programs of each mistake.
const PROGRAMS: usize = 5;

/// The mistakes each producer has a fix for.
fn mistakes(p: Producer) -> &'static [Mistake] {
    match p {
        Producer::CloseBrace => &[
            ("E0103", Beside, "pub fn g(x: i64) -> i64 = x - 3\npub enum Far {\nNear\nFar\n$$}\n$", ""),
            ("E0103", Beside, "pub fn g(x: i64) -> i64 = x - 3\npub struct Far {\nu: u8\n$$}\n$", ""),
        ],
        Producer::SeparateSuffix => &[("E0108", Value, "@n + 5$i64$_i64$", "")],
        Producer::RemoveEmptyPayload => &[("E0111", Beside, "pub enum E {\nOn$()$$\nOff\n}\npub fn g(x: i64) -> i64 {\nval e = if x > 0 { E.On } else { E.Off }\nmatch e {\nE.On => x\nE.Off => 3\n}\n}\n", "")],
        Producer::PutArmInBlock => &[("E0111", Steps, "match l {\nSide.A => $m = @v${\nm = @v\n}$\nSide.B => {}\nSide.C => {\nm = @w\n}\n}", "")],
        Producer::RemoveSemicolon => &[("E0112", Steps, "m = @v$;$$", "")],
        Producer::SplitAtSemicolon => &[("E0112", Steps, "m = @v$; $\n$m += @n", "")],
        Producer::StartNewLine => &[("E0112", Steps, "m = @v$ $\n$m += @n", "")],
        Producer::CompareTwice => &[("E0113", Value, "if $@v < @n < @w$@v < @n and @n < @w$ { 1 } else { 2 }", "")],
        Producer::ParenthesizeOperand => &[("E0115", Value, "@n - $if c { @v } else { @w }$(if c { @v } else { @w })$", "")],
        Producer::WriteBinding => &[
            ("E0118", Steps, "$let$val$ t = @v\nm = t - 1", ""),
            ("E0118", Steps, "$let mut$var$ t = @v\nt += 1\nm = t", ""),
        ],
        Producer::WriteMutArgument => &[("E0119", Steps, "var t = @n\nval u = bump($&mut $mut $t, @w)\nm = t - u", "")],
        Producer::RemoveReference => &[("E0119", Value, "id($&$$@n)", "")],
        Producer::RemoveLifetime => &[("E0120", Beside, "pub fn g$<'a>$$(x: i64) -> i64 = x - 3\n", "")],
        Producer::RemoveAsync => &[("E0121", Beside, "pub $async $$fn g(x: i64) -> i64 = x - 3\n", "")],
        Producer::RemoveAwait => &[("E0121", Value, "id(@v)$.await$$", "")],
        Producer::RemoveUnwrap => &[("E0122", Value, "id(@v)$.unwrap()$$", "")],
        Producer::WriteTypeArguments => &[("E0123", Value, "id$::$$<i64>(@v)", "E0113")],
        Producer::WritePathDot => &[("E0123", Value, "pick(Side$::$.$B)", "")],
        Producer::WriteWordOperator => &[
            ("E0124", Value, "if c $&&$and$ @n < 3 { @v } else { @w }", ""),
            ("E0124", Value, "if @n < 3 $||$or$ c { @v } else { @w }", ""),
            ("E0124", Value, "if $!$not $c { @v } else { @w }", ""),
        ],
        Producer::WriteIfExpression => &[("E0125", Steps, "val t = $c ? @v : @w$if c { @v } else { @w }$\nm = t", "")],
        Producer::RemoveCast => &[("E0126", Value, "@n$ as i64$$", "")],
        Producer::RemoveComma => &[("E0128", Beside, "pub struct Q {\ni: i64$,$$\nj: i64\n}\npub fn g(x: i64) -> i64 {\nval q = Q(i: x, j: 2)\nq.i - q.j\n}\n", "")],
        Producer::ParenthesizeFields => &[("E0129", Value, "less($P { first: @v, other: @w }$P(first: @v, other: @w)$)", "")],
        Producer::ParenthesizePayload => &[("E0130", Beside, "pub enum E {\nOn$ { n: i64 }$(n: i64)$\nOff\n}\npub fn g(x: i64) -> i64 {\nval e = if x > 0 { E.On(n: x) } else { E.Off }\nmatch e {\nE.On(n: k) => k\nE.Off => 3\n}\n}\n", "")],
        Producer::NamePayloadFields => &[("E0130", Beside, "pub enum E {\nOn($i64$n: i64$)\nOff\n}\npub fn g(x: i64) -> i64 = x - 3\n", "")],
        Producer::WriteCloseName => &[
            ("E0116", Steps, "val t: $Sied$Side$ = l\nm = pick(t)", ""),
            ("E0201", Steps, "val count = @v\nm = $cuont$count$ - 1", ""),
            ("E0215", Steps, "val p = P(first: @v, other: @w)\nm = p.$frist$first$ - p.other", ""),
            ("E0226", Value, "less(P($frist$first$: @v, other: @w))", ""),
        ],
        Producer::RenameBinding => &[
            ("E0202", Steps, "val t = @v\nm = t\nval $t$u$ = @w\nm -= $t$u$", ""),
            ("E0220", Steps, "val $sub$u$ = @w\nm = $sub$u$ - 1", ""),
        ],
        Producer::DeclareType => &[
            ("E0203", Steps, "var t$$: u8$ = 0\nfill(mut t)\nm = id(@v) + t", ""),
            ("E0212", Steps, "val t$$: i16$ = n + s\nm = t", ""),
        ],
        Producer::MakeParameterMut => &[
            ("E0205", Beside, "pub fn g(x: i64) -> i64 = h(x)\npub fn h($$mut $y: i64) -> i64 {\ny = y - 3\ny\n}\n", "E0214"),
            ("E0206", Beside, "pub fn g(x: i64) -> i64 = h(x)\npub fn h($$mut $y: i64) -> i64 {\nput(mut y)\ny\n}\n", "E0214"),
        ],
        Producer::MarkMutArgument => &[("E0214", Steps, "var t = @n\nval u = bump($$mut $t, @w)\nm = t - u", "")],
        Producer::DiscardValue => &[("E0217", Steps, "$$_ = $bump(mut m, @z)", "")],
        Producer::KeepStatement => &[
            ("E0218", Steps, "$val t = $$put(mut m)", ""),
            ("E0218", Steps, "$val t = $$if c {\nput(mut m)\n} else {}", ""),
        ],
        Producer::RemoveBinding => &[("E0218", Steps, "m = @v$\nval t = @n$$", "")],
        Producer::RemoveCheckedBinding => &[("E0218", Steps, "m = @v$\nval t: u8 = @n$$", "")],
        Producer::DiscardBinding => &[("E0218", Steps, "$val t$_$ = bump(mut m, @z)", "")],
        Producer::BindFieldToNothing => &[("E0218", Value, "match cell(@v) {\nCell.Empty => @w\nCell.Held(n: $k$_$) => @n\n}", "")],
        Producer::DeclareVal => &[("E0219", Steps, "$var$val$ t = @v\nm = t - 1", "")],
        Producer::RemovePatternSuffix => &[("E0221", Value, "match n {\n0$_u8$$ => @v\n_ => @w\n}", "")],
        Producer::BindWide => &[("E0222", Steps, "$$val w: i128 = @n * @o\n$val t: i128 = $@n * @o$w$ * @n\nm = if t < 9 { 1 } else { 2 }", "")],
        Producer::NameFields => &[("E0226", Value, "less(P($@v, @w$first: @v, other: @w$))", "")],
        Producer::RemoveEmptyArguments => &[("E0226", Value, "pick(Side.B$()$$)", "")],
        Producer::BindEachField => &[("E0226", Value, "match cell(@v) {\nCell.Empty => @w\nCell.Held$$(n: _)$ => @n\n}", "")],
        Producer::PassByPosition => &[("E0227", Value, "sub($x: @v, y: @w$@v, @w$)", "")],
        Producer::AddMissingArms => &[("E0229", Value, "match l {\nSide.A => @v\nSide.B => @w\n$$Side.C => todo(\"later\")\n$}", "")],
        Producer::RemoveArm => &[("E0230", Value, "match l {\nSide.A => @v\nSide.B => @w\nSide.C => @n\n$Side.A => @o\n$$}", "")],
        Producer::SplitWildcard => &[("E0231", Value, "match l {\nSide.A => @v\n$_ => @w$Side.B => @w\nSide.C => @w$\n}", "")],
        Producer::WriteTransition => &[("E0232", Steps, "$match m {\n0 => {\nm = @v\n}\n1 => {\nm = @w\n}\n_ => {\nm = @n\n}\n}$m = match m {\n0 => @v\n1 => @w\n_ => @n\n}$", "")],
        Producer::MoveBound => &[
            ("E0233", Value, "if n $< 256$<= 255$ { @v } else { @w }", ""),
            ("E0233", Value, "if n $> -1$>= 0$ { @v } else { @w }", ""),
        ],
        Producer::StateLiteralType => &[("E0233", Value, "if n + 1 < $300$300_u16$ { @v } else { @w }", "")],
        Producer::WriteLeastBound => &[("E0235", Beside, "pub fn g(x: i64[$-170141183460469231731687303715884105729$-9223372036854775808$..=9223372036854775807]) -> i64 = x - 3\n", "")],
        Producer::BindCondition => &[
            ("E0236", Steps, "$$val t = bump(mut m, @z)\n$if $bump(mut m, @z)$t$ > 0 { m += 1 } else { m -= 1 }", ""),
        ],
        Producer::BorrowFromOnly => &[("E0311", Beside, "pub fn head(d: []u8) -> []u8 from $data$d$ = d\npub fn g(x: i64) -> i64 = x - 3\n", "E0109")],
        Producer::AlignToPowerOfTwo => &[("E0410", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: 8, align: $3$8$)\npub struct S {\n@bytes(0..8) pub v: u64\n}\n", "")],
        Producer::RoundSizeUp => &[("E0411", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: $6$8$, align: 4)\npub struct S {\n@bytes(0..4) pub a: u32\n@bytes(4..$6$8$) pub b: $u16$u32$\n}\n", "")],
        Producer::WriteByteRange => &[("E0412", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: 8, align: 4)\npub struct S {\n@bytes(0..4) pub a: u32\n$$@bytes(4..8) $pub b: u32\n}\n", "")],
        Producer::MoveField => &[("E0413", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: 8, align: 4)\npub struct S {\n@bytes(0..4) pub a: u32\n@bytes($6..8$4..8$) pub b: $u16$u32$\n}\n", "")],
        Producer::GiveFieldItsBytes => &[("E0414", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: 4, align: 4)\npub struct S {\n@bytes(0..$0$4$) pub a: u32\n}\n", "")],
        Producer::FitFieldToType => &[("E0415", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: 8, align: 4)\npub struct S {\n@bytes(0..4) pub a: u32\n@bytes(4..$6$8$) pub b: u32\n}\n", "")],
        Producer::DeclareFieldsSize => &[("E0416", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: $8$4$, align: 4)\npub struct S {\n@bytes(0..4) pub a: u32\n}\n", "")],
        Producer::MarkPacked => &[("E0418", Beside, "pub fn g(x: i64) -> i64 = x - 3\n$$@packed\n$@layout(size: 8, align: 4)\npub struct S {\n@bytes(0..2) pub a: u16\n@bytes(2..6) pub b: u32\n@bytes(6..8) pub c: u16\n}\n", "")],
        Producer::RaiseAlignment => &[("E0419", Beside, "pub fn g(x: i64) -> i64 = x - 3\n@layout(size: 8, align: $4$8$)\npub struct S {\n@bytes(0..8) pub v: u64\n}\n", "")],
        Producer::BackWithUnsigned => &[("E0420", Beside, "pub fn g(x: i64) -> i64 = x - 3\npub bitstruct B : $i8$u8$ {\n@bits(0..8) pub v: u8\n}\n", "")],
        Producer::MoveBits => &[("E0421", Beside, "pub fn g(x: i64) -> i64 = x - 3\npub bitstruct B : u8 {\n@bits(0..4) pub a: u4\n@bits($5$4$..8) pub b: $u3$u4$\n}\n", "")],
        Producer::FitBacking => &[("E0423", Beside, "pub fn g(x: i64) -> i64 = x - 3\npub bitstruct B : $u16$u8$ {\n@bits(0..8) pub a: u8\n}\n", "")],
        Producer::FitTypeToBits => &[("E0424", Beside, "pub fn g(x: i64) -> i64 = x - 3\npub bitstruct B : u8 {\n@bits(0..3) pub mode: $u2$u3$\n@bits(3..8) pub rest: u5\n}\n", "")],
        Producer::InsertGuard => &[
            // Before a statement.
            ("E0502", Steps, "$$guard @n >= 0 and @n <= 9 else { todo(\"no\") }\n$val t: i64[0..=9] = @n\nm = t", ""),
            ("E0504", Steps, "$$guard a - 3 > 0 else { todo(\"no\") }\n$m = take(a - 3)", ""),
            ("E0505", Beside, "pub fn g(x: i64) -> i64\nensures result > 2\n{\nval y = x - 3\n$$guard y > 2 else { todo(\"no\") }\n$return y\n}\n", ""),
            ("E0506", Steps, "var k = @n\n$$guard k <= 20 else { todo(\"no\") }\n$while k < 5 invariant k <= 20 {\nk += 1\n}\nm = k", ""),
            ("E0507", Steps, "$$guard a - 3 >= 0 else { todo(\"no\") }\n$m = down(a - 3)", ""),
            // At the end of a loop's body.
            ("E0506", Steps, "var k: i64 = 0\nvar z: i64 = 0\nwhile k < 5 invariant z <= 9 {\nk += 1\nz = @n\n$$guard z <= 9 else { todo(\"no\") }\n$}\nm = z", ""),
            // A body that is a value, made a block.
            ("E0502", Beside, "pub fn g(x: i64) -> i64[0..=9] $= x${\nguard x >= 0 and x <= 9 else { todo(\"no\") }\nx\n}$\n", ""),
            ("E0504", Beside, "pub fn g(x: i64) -> i64 $= take(x - 3)${\nguard x - 3 > 0 else { todo(\"no\") }\ntake(x - 3)\n}$\n", ""),
            ("E0505", Beside, "pub fn g(x: i64) -> i64\nensures result > 2\n$= x - 3${\nguard x - 3 > 2 else { todo(\"no\") }\nx - 3\n}$\n", ""),
            // An arm that is a value, made a block.
            ("E0504", Value, "match l {\nSide.A => $take(@n)${\nguard @n > 0 else { todo(\"no\") }\ntake(@n)\n}$\nSide.B => @w\nSide.C => 4\n}", ""),
        ],
        Producer::DeclareRefined => &[("E0502", Beside, "pub fn g(x: i64) -> i64 {\nval t = top([x, 3, 5, 2])\nid(t)\n}\npub fn top(a: [4]i64) -> usize[0..4] {\nvar best: usize$$[0..4]$ = 0\nvar i: usize = 1\nwhile i < 4 {\nif a[i] > a[best] {\nbest = i\n}\ni += 1\n}\nbest\n}\n", "")],
        Producer::MarkClauses => &[("E0503", Beside, "pub fn g(x: i64) -> i64 = h(x * 2)\n$$@checked\n$pub fn h(x: i64) -> i64\nrequires x % 2 == 0\n= x / 2\n", "")],
        Producer::WriteUnreachable => &[("E0508", Value, "if c { $@n / 0$todo(\"no\")$ } else { @w }", "")],
        Producer::StateComplementType => &[("E0508", Steps, "val t: u8 = $~3$252$\nm = t", "")],
    }
}

/// xorshift64.
struct Rng(u64);

impl Rng {
    fn of<'a>(&mut self, of: &[&'a str]) -> &'a str {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        of[usize::try_from((self.0 >> 33) % of.len() as u64).expect("below a usize")]
    }

    /// The wrong text and the right one of `text`, with a value for `@v` and `@w` each, and a
    /// name for `@n` and `@o` each. `second` is what stands for `@v` in each, where one is given.
    fn filled(&mut self, text: &str, second: Option<(&str, &str)>) -> (String, String) {
        let values = ["a", "b", "m", "(a - b)", "(m % 5)", "id(b)", "(b / 3 + a)"];
        let (v, w) = (self.of(&values), self.of(&values));
        let p = self.of(&["a", "b", "(a - b)", "id(b)"]);
        let n = self.of(&["a", "b", "m"]);
        let o = self.of(&["a", "b", "m"]);
        let fill = |text: String, v: &str| {
            text.replace("@v", v)
                .replace("@w", w)
                .replace("@z", p)
                .replace("@n", n)
                .replace("@o", o)
        };
        let (wrong, right) = both(text);
        let (in_wrong, in_right) = second.unwrap_or((v, v));
        (fill(wrong, in_wrong), fill(right, in_right))
    }

    /// The wrong program and the right one, with `text` in them, the `at`-th planted `around`.
    fn program(&mut self, place: Place, text: &str, around: Around, at: usize) -> (String, String) {
        let second = match around {
            Around::Within(_) => Some(SECOND[at]),
            Around::Alone | Around::Private | Around::Semicolon | Around::Arm => None,
        };
        let (wrong, right) = self.filled(text, second);
        let set = self.of(&[
            "m = #",
            "val r = #\nm = r - 1",
            "m = 1 - (#)",
            "m = id(#)",
            "return #",
            "val r = if c { # } else { b }\nm += r",
            "val r = [#, a]\nm = r[1] - r[0]",
        ]);
        // The line the text stands on, in the wrong program and in the right one.
        let on = match (around, place) {
            (_, Beside) => ("m = g(m) - a", "m = g(m) - a"),
            (Around::Arm, _) => (
                "match l {\nSide.A => m = #\nSide.B => {}\nSide.C => {}\n}",
                "match l {\nSide.A => {\nm = #\n}\nSide.B => {}\nSide.C => {}\n}",
            ),
            (Around::Semicolon, Value) => ("m = #;", "m = #"),
            (Around::Semicolon, Steps) => ("#;", "#"),
            (_, Value) => (set, set),
            (_, Steps) => ("#", "#"),
        };
        let block = self.of(&[
            "#",
            "if c {\n#\n}",
            "if c {\nm = b\n} else {\n#\n}",
            "match l {\nSide.A => {\n#\n}\nSide.B => {\n}\nSide.C => {\nm = 1\n}\n}",
            "var round: u8 = 0\nwhile round < 3 {\nround += 1\n#\n}",
            "while m > -90 {\n#\nm = -90\n}",
        ]);
        let before = self.of(&[
            "",
            "m += b\n",
            "if c {\nm -= 1\n}\n",
            "_ = bump(mut m, a)\n",
        ]);
        let last = self.of(&["m", "m - a", "if m > a { b } else { m }"]);
        let whole = |on: &str, text: &str| {
            let steps = block.replace('#', &on.replace('#', text));
            let beside = if place == Beside { text } else { "" };
            let own = format!(
                "pub fn f(mut m: i64, a: i64, b: i64, c: bool, n: u8, s: i8, l: Side) -> i64 {{\n{before}{steps}\n{last}\n}}\n{beside}"
            );
            let own = if around == Around::Private {
                own.replace("pub ", "")
            } else {
                own
            };
            format!("{HEAD}{own}")
        };
        (whole(on.0, &wrong), whole(on.1, &right))
    }
}

/// The wrong program and the right one, of a text in which `$wrong$right$` is each one's own.
fn both(text: &str) -> (String, String) {
    let (mut wrong, mut right) = (String::new(), String::new());
    for (at, part) in text.split('$').enumerate() {
        if at % 3 != 2 {
            wrong.push_str(part);
        }
        if at % 3 != 1 {
            right.push_str(part);
        }
    }
    (wrong, right)
}

/// Whether what a fix of `d` leads to gives what the program meant.
fn keeps(d: Difference) -> bool {
    match d {
        Difference::Same
        | Difference::Bind
        | Difference::Guard
        | Difference::Drop
        | Difference::Retype
        | Difference::Supply => true,
        Difference::Says => false,
    }
}

/// What a message says where a fix waits for another error.
const WAITS: &str = "mend that error first";

/// Every program that checks and that a chain of the fixes shown for `src` leads to: of the
/// fixes of `p` where one is shown, and else of each fix. Each program on the way that is refused
/// with `code` has a fix there, or says that it waits for another error, and `seen` tells
/// whether one had a fix of `p`.
fn chains(
    src: &str,
    (p, code): (Producer, &str),
    most: usize,
    seen: &mut bool,
    problems: &mut Vec<String>,
) -> Vec<(String, CheckedModule)> {
    let found = match check_program(src) {
        Ok(module) => return vec![(src.to_string(), module)],
        Err(found) => found,
    };
    let mut fixes: Vec<_> = found.iter().flat_map(|d| &d.fixes).collect();
    if fixes.iter().any(|fix| fix.producer == p) {
        *seen = true;
        fixes.retain(|fix| fix.producer == p);
    } else if let Some(d) = found
        .iter()
        .find(|d| d.code == code && d.fixes.is_empty() && !d.message.contains(WAITS))
    {
        problems.push(format!("no fix of {d:?}, in\n{src}"));
        return Vec::new();
    }
    if most == 0 || fixes.is_empty() {
        problems.push(format!("left {found:?}, in\n{src}"));
        return Vec::new();
    }
    let mut all = Vec::new();
    for fix in fixes {
        let next = apply_fix(src, fix).expect("edits that apply");
        all.extend(chains(&next, (p, code), most - 1, seen, problems));
    }
    all
}

/// Plants `mistake` beside a second one, applies each chain of fixes, and tells what goes wrong.
fn planted_beside(p: Producer, mistake: &Mistake, around: Around, rng: &mut Rng) -> Vec<String> {
    let &(code, place, text, _) = mistake;
    let mut problems = Vec::new();
    for at in 0..around.programs(mistake) {
        // Written all the same, so that a program is the same whichever others are checked.
        let (src, right) = rng.program(place, text, around, at);
        if !around.holds(at) {
            continue;
        }
        let meant = match check_program(&right) {
            Ok(meant) => meant,
            Err(errors) => {
                problems.push(format!("the right program: {errors:?}, in\n{right}"));
                continue;
            }
        };
        let mut seen = false;
        let all = chains(&src, (p, code), MOST + 1, &mut seen, &mut problems);
        if !seen {
            problems.push(format!("no {code} on the way, in\n{src}"));
        }
        problems.extend(all.iter().flat_map(|of| unlike(of, &meant)));
    }
    problems
}

/// Plants `mistake`, applies each fix of `p` shown in each program, and tells what goes wrong.
fn planted(p: Producer, mistake: &Mistake, around: Around, rng: &mut Rng) -> Vec<String> {
    let &(code, place, text, after) = mistake;
    let mut problems = Vec::new();
    let (mut shown, mut without) = (0, Vec::new());
    for at in 0..PROGRAMS {
        let (src, right) = rng.program(place, text, around, at);
        let found = check_program(&src).err().unwrap_or_default();
        if found.iter().all(|d| d.code != code) {
            without.push(format!("no {code} of {found:?}, in\n{src}"));
            continue;
        }
        let mut fixed = Vec::new();
        for fix in found.iter().flat_map(|d| &d.fixes) {
            if fix.producer == p {
                fixed.push((fix, apply_fix(&src, fix).expect("edits that apply")));
            }
        }
        if fixed.is_empty() {
            without.push(format!("no fix of {found:?}, in\n{src}"));
            continue;
        }
        shown += 1;
        if !after.is_empty() {
            for (fix, next) in fixed {
                let left = check_program(&next).err().unwrap_or_default();
                if left.is_empty() || left.iter().any(|d| d.code != after) {
                    problems.push(format!("`{}` leaves {left:?}, in\n{next}", fix.message));
                }
            }
            continue;
        }
        let meant = match check_program(&right) {
            Ok(meant) => meant,
            Err(errors) => {
                problems.push(format!("the right program: {errors:?}, in\n{right}"));
                continue;
            }
        };
        for (fix, next) in fixed {
            let all = match check_program(&next) {
                Ok(module) => vec![(next, module)],
                Err(left) if keeps(p.difference()) => repaired(&next, &left, MOST, &mut problems),
                Err(left) if left.iter().all(|d| fix.message.contains(d.code)) => continue,
                Err(left) => {
                    problems.push(format!("`{}` leaves {left:?}, in\n{next}", fix.message));
                    continue;
                }
            };
            if keeps(p.difference()) {
                problems.extend(all.iter().flat_map(|of| unlike(of, &meant)));
            }
        }
    }
    if shown < PROGRAMS {
        without.sort_by_key(String::len);
        problems.push(format!(
            "a fix in {shown} of {PROGRAMS} programs; {}",
            without.concat()
        ));
    }
    problems
}

/// The calls in which the program of `fixed` gives another result, or another `m`, than `meant`.
fn unlike((src, fixed): &(String, CheckedModule), meant: &CheckedModule) -> Vec<String> {
    let mut problems = Vec::new();
    for args in CALLS {
        for of in ["of_result", "of_m"] {
            let call = format!("{of}({args})");
            let (got, want) = (outcome_in(fixed, &call), outcome_in(meant, &call));
            if got != want {
                problems.push(format!("`{call}` gives {got}, and not {want}, in\n{src}"));
            }
        }
    }
    problems
}

/// Plants every mistake that stands in `place`, `around`.
fn all_planted(place: Place, around: Around) {
    let mut problems = Vec::new();
    let mut rng = Rng(0x9E37_79B9);
    let mut some = false;
    for p in Producer::ALL {
        assert!(!mistakes(p).is_empty(), "no mistake for {p:?}");
        for mistake in mistakes(p).iter().filter(|m| m.1 == place) {
            if around.programs(mistake) == 0 {
                continue;
            }
            some = true;
            let mut found = match around {
                Around::Alone | Around::Private => planted(p, mistake, around, &mut rng),
                Around::Semicolon | Around::Arm | Around::Within(_) => {
                    planted_beside(p, mistake, around, &mut rng)
                }
            };
            found.sort_by_key(String::len);
            let (more, text) = (found.len(), mistake.2);
            problems.extend(
                found
                    .into_iter()
                    .take(1)
                    .map(|why| format!("{more} of {p:?}, {text:?}: {}", why.replace(HEAD, ""))),
            );
        }
    }
    assert!(some, "no mistake is planted");
    assert!(problems.is_empty(), "{}", problems.join("\n\n"));
}

#[test]
fn test_each_fix_of_a_mistake_in_a_value_gives_the_right_program() {
    all_planted(Value, Around::Alone);
}

#[test]
fn test_each_fix_of_a_mistake_in_a_statement_gives_the_right_program() {
    all_planted(Steps, Around::Alone);
}

#[test]
fn test_each_fix_of_a_mistake_in_a_declaration_gives_the_right_program() {
    all_planted(Beside, Around::Alone);
}

#[test]
fn test_each_fix_beside_a_private_function_gives_the_right_program() {
    all_planted(Beside, Around::Private);
}

#[test]
fn test_each_fix_before_a_semicolon_gives_the_right_program() {
    all_planted(Value, Around::Semicolon);
    all_planted(Steps, Around::Semicolon);
}

#[test]
fn test_each_fix_in_an_arm_that_assigns_gives_the_right_program() {
    all_planted(Value, Around::Arm);
}

/// Each value and each statement with a second mistake of a quarter.
fn all_within(quarter: Quarter) {
    all_planted(Value, Around::Within(quarter));
    all_planted(Steps, Around::Within(quarter));
}

#[test]
fn test_each_fix_beside_another_mistake_gives_the_right_program_in_the_first_quarter() {
    all_within(Quarter::First);
}

#[test]
fn test_each_fix_beside_another_mistake_gives_the_right_program_in_the_second_quarter() {
    all_within(Quarter::Second);
}

#[test]
fn test_each_fix_beside_another_mistake_gives_the_right_program_in_the_third_quarter() {
    all_within(Quarter::Third);
}

#[test]
fn test_each_fix_beside_another_mistake_gives_the_right_program_in_the_fourth_quarter() {
    all_within(Quarter::Fourth);
}
