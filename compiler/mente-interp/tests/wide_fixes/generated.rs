//! Generated programs around an operation `E0222` refuses: every chain of its fixes, followed
//! until the program checks, gives what the first program means.
//!
//! That meaning is worked out here, from the generator's own tree and never from the source, by
//! the text of `core-calculus.md`: exact arithmetic and its checks at the operator (item 4), the
//! types literals take (item 5), `mut` arguments (item 7) and the order of evaluation (item 10).
//! It reads nothing of the checker's or the interpreter's, and is itself held to the interpreter
//! by each generated program that checks as it is written. An operation on an `i128` and a `u128`,
//! which item 4 refuses, is taken as exact: a fix may choose either type to check it.
//!
//! The lists of [`super`] hold the shapes a person thought of. Twice a review found one that
//! nobody had, by programs such as these.
//!
//! Each test accounts for what it leaves out: a program is dropped only for a code of [`DROPPED`],
//! [`LEAST`] says how often a compared call must evaluate each construct, and [`LEAST_PLACES`] how
//! often one must have the operation refused in each place. An array literal of
//! elements of different integer types is evaluated by no path as item 4 says, a question
//! `briefs/array-literal-landing-one-definition.md` holds, so a call that reaches one is not
//! compared. Not generated: `break`, `continue` and `unreachable`; contracts and invariants; an
//! `if` with no `else` and a block of several statements in a branch or an arm; a compound
//! assignment to an element; arrays of arrays, as arguments or results; records and strings; a
//! `match` on anything but a name; and more than one statement of `first` in a program.

use std::collections::{BTreeMap, BTreeSet};

use mente_sema::check_program_without_proofs;
use mente_syntax::diagnostics::apply_fix;

use super::{compare, declared, follow, most_fixes, Check, AT_THE_OPERATOR};

/// An integer of up to 128 bits beside its sign; zero is never negative.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Int {
    neg: bool,
    mag: u128,
}

impl Int {
    fn new(neg: bool, mag: u128) -> Int {
        Int {
            neg: neg && mag != 0,
            mag,
        }
    }

    fn of(v: i128) -> Int {
        Int::new(v < 0, v.unsigned_abs())
    }

    fn minus(self) -> Int {
        Int::new(!self.neg, self.mag)
    }

    fn plus(self, r: Int) -> Option<Int> {
        if self.neg == r.neg {
            return Some(Int::new(self.neg, self.mag.checked_add(r.mag)?));
        }
        Some(if self.mag >= r.mag {
            Int::new(self.neg, self.mag - r.mag)
        } else {
            Int::new(r.neg, r.mag - self.mag)
        })
    }

    fn less(self, r: Int) -> bool {
        match (self.neg, r.neg) {
            (true, false) => true,
            (false, true) => false,
            (false, false) => self.mag < r.mag,
            (true, true) => self.mag > r.mag,
        }
    }

    /// The arithmetic of item 4; none past 128 bits beside the sign. No divisor is 0.
    fn arith(self, op: Op, r: Int) -> Option<Int> {
        let neg = self.neg != r.neg;
        match op {
            Op::Add => self.plus(r),
            Op::Sub => self.plus(r.minus()),
            Op::Mul => Some(Int::new(neg, self.mag.checked_mul(r.mag)?)),
            Op::Div => Some(Int::new(neg, self.mag / r.mag)),
            Op::Rem => Some(Int::new(self.neg, self.mag % r.mag)),
            Op::And | Op::Or | Op::Xor | Op::Shl | Op::Shr => None,
        }
    }
}

impl std::fmt::Display for Int {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}{}", if self.neg { "-" } else { "" }, self.mag)
    }
}

/// A standard integer type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct T {
    signed: bool,
    bits: u32,
}

const U64: T = T {
    signed: false,
    bits: 64,
};
const I64: T = T {
    signed: true,
    bits: 64,
};
const I8: T = T {
    signed: true,
    bits: 8,
};
const U128: T = T {
    signed: false,
    bits: 128,
};
const I128: T = T {
    signed: true,
    bits: 128,
};

impl T {
    fn name(self) -> String {
        format!("{}{}", if self.signed { "i" } else { "u" }, self.bits)
    }

    fn mask(self) -> u128 {
        u128::MAX >> (128 - self.bits)
    }

    fn holds(self, v: Int) -> bool {
        if !self.signed {
            return !v.neg && v.mag <= self.mask();
        }
        let half = 1 << (self.bits - 1);
        if v.neg {
            v.mag <= half
        } else {
            v.mag < half
        }
    }

    /// `v`, which enters this type: a trap for a value outside it.
    fn narrow(self, v: Int) -> Result<Int, Stop> {
        if self.holds(v) {
            Ok(v)
        } else {
            Err(Stop::Trap("narrowing"))
        }
    }

    /// The two's-complement bits of `v`, a value of this type.
    fn bits_of(self, v: Int) -> u128 {
        let bits = if v.neg { v.mag.wrapping_neg() } else { v.mag };
        bits & self.mask()
    }

    fn value_of(self, bits: u128) -> Int {
        let bits = bits & self.mask();
        if self.signed && bits >> (self.bits - 1) == 1 {
            Int::new(true, (self.mask() - bits) + 1)
        } else {
            Int::new(false, bits)
        }
    }
}

/// The types of the operands an expression's value comes from: the widest signed and unsigned
/// one, 0 where there is none, and whether they are not all one type. None of either is literals
/// alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Kind {
    signed: u32,
    unsigned: u32,
    mixed: bool,
}

const LITERALS: Kind = Kind {
    signed: 0,
    unsigned: 0,
    mixed: false,
};

impl Kind {
    fn one(t: T) -> Kind {
        Kind {
            signed: if t.signed { t.bits } else { 0 },
            unsigned: if t.signed { 0 } else { t.bits },
            mixed: false,
        }
    }

    fn join(self, r: Kind) -> Kind {
        if self == LITERALS {
            return r;
        }
        if r == LITERALS {
            return self;
        }
        Kind {
            signed: self.signed.max(r.signed),
            unsigned: self.unsigned.max(r.unsigned),
            mixed: self.mixed || r.mixed || self != r,
        }
    }

    /// The smallest standard type that holds every operand; none for literals alone, and where
    /// no type does.
    fn holder(self) -> Option<T> {
        let (signed, bits) = match (self.signed, self.unsigned) {
            (0, 0) => return None,
            (0, u) => (false, u),
            (s, u) if s > u => (true, s),
            (_, 128) => return None,
            (_, u) => (true, 2 * u),
        };
        Some(T { signed, bits })
    }

    /// This kind, or the one around it for literals alone, which take their type from there.
    fn or(self, around: Kind) -> Kind {
        if self == LITERALS {
            around
        } else {
            self
        }
    }

    /// The type a bit operation of this kind works in (items 4 and 5).
    fn works_in(self) -> Result<T, Stop> {
        if self == LITERALS {
            Ok(I64)
        } else {
            self.holder().ok_or(Stop::Unknown)
        }
    }
}

/// The type an operation on operands of the kinds `of` is checked against at its operator
/// (item 4), none where it is computed exactly.
fn against(of: &[Kind]) -> Option<T> {
    let mut wide = of
        .iter()
        .filter_map(|k| k.holder())
        .filter(|t| t.bits == 128);
    let first = wide.next()?;
    wide.all(|t| t == first).then_some(first)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    Add,
    Sub,
    Mul,
    Div,
    Rem,
    And,
    Or,
    Xor,
    Shl,
    Shr,
}

impl Op {
    fn text(self) -> &'static str {
        match self {
            Op::Add => "+",
            Op::Sub => "-",
            Op::Mul => "*",
            Op::Div => "/",
            Op::Rem => "%",
            Op::And => "&",
            Op::Or => "|",
            Op::Xor => "^",
            Op::Shl => "<<",
            Op::Shr => ">>",
        }
    }

    /// How tightly it binds; 0 for one written in parentheses wherever it is an operand.
    fn binds(self) -> u8 {
        match self {
            Op::Add | Op::Sub => 1,
            Op::Mul | Op::Div | Op::Rem => 2,
            Op::And | Op::Or | Op::Xor | Op::Shl | Op::Shr => 0,
        }
    }
}

/// The names a program reads: its parameters, and three locals it may also write, each declared
/// from the parameter beside it.
const NAMES: [(&str, T); 9] = [
    ("x", U64),
    ("y", U64),
    ("i", I64),
    ("v", I8),
    ("a", I128),
    ("b", U128),
    ("xm", U64),
    ("am", I128),
    ("bm", U128),
];
const X: usize = 0;
const Y: usize = 1;
const I: usize = 2;
const V: usize = 3;
const A: usize = 4;
const B: usize = 5;
const XM: usize = 6;
const AM: usize = 7;
const BM: usize = 8;
/// Each local of [`NAMES`], with the parameter it starts as.
const LOCALS: [(usize, usize); 3] = [(XM, X), (AM, A), (BM, B)];

/// `add` takes and gives `u128`s; `low` takes a `u128` and gives a `u64`, 1; each `bump` writes 2
/// to its argument and gives an `i128`, 1.
const HELPERS: &str = "module generated
fn add(p: u128, q: u128) -> u128 = p + q
fn low(p: u128) -> u64 = 1
fn bump64(mut p: u64) -> i128 {
  p = 2
  1
}
fn bump128(mut p: u128) -> i128 {
  p = 2
  1
}
";

#[derive(Clone, Debug)]
enum E {
    Lit(u128),
    Name(usize),
    Neg(Box<E>),
    Not(Box<E>),
    Bin(Op, Box<E>, Box<E>),
    If(Box<C>, Box<Arm>, Box<Arm>),
    /// `match k` with the arms `0`, `1` and `_`.
    Match(Box<[Arm; 3]>),
    /// An array literal of two, indexed.
    Pick(Box<[E; 2]>, Box<E>),
    /// An element of the local array `bs`.
    Element(Box<E>),
    Add(Box<[E; 2]>),
    Low(Box<E>),
    Bump(usize),
}

#[derive(Clone, Debug)]
enum Arm {
    Value(E),
    Return(u128),
    Todo,
}

#[derive(Clone, Debug)]
enum C {
    Flag,
    Less(E, E),
    And(Box<C>, Box<C>),
    Or(Box<C>, Box<C>),
}

enum S {
    /// `name op= e`, or `name = e`.
    Assign(usize, Option<Op>, E),
    /// `val t: type = e`, read by nothing that tells.
    Bind(T, E),
    /// `guard c else { return 3 }`.
    Guard(C),
    /// `bs[at] = e`.
    Store(E, E),
    /// `name = e`, run twice at most, each time while the condition holds.
    Loop(C, usize, E),
}

/// How `i` and `a` are refined, which changes the fixes offered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Refined {
    No,
    Small,
    /// Of a signed type, and never negative.
    FromZero,
}

impl Refined {
    /// The ranges of `i` and of `a`, as written.
    fn text(self) -> (&'static str, &'static str) {
        match self {
            Refined::No => ("", ""),
            Refined::Small => ("[-9..=9]", "[-9..=9]"),
            Refined::FromZero => ("[0..=9223372036854775807]", "[0..=9]"),
        }
    }

    fn takes(self, &(_, _, _, _, i, _, a, _): &Call) -> bool {
        match self {
            Refined::No => true,
            Refined::Small => (-9..=9).contains(&i) && (-9..=9).contains(&a),
            Refined::FromZero => i >= 0 && (0..=9).contains(&a),
        }
    }
}

struct Program {
    refined: Refined,
    result: T,
    first: Option<S>,
    last: E,
    /// Whether `last` is written after `return`.
    returns: bool,
    /// Where the operation refused stands, by the names of [`LEAST_PLACES`].
    places: BTreeSet<&'static str>,
}

fn operand(e: &E, bare_from: u8) -> String {
    let bare = match e {
        E::Lit(_) | E::Name(_) | E::Add(_) | E::Low(_) | E::Bump(_) => true,
        E::Pick(..) | E::Element(_) => true,
        E::Bin(op, ..) => op.binds() >= bare_from,
        E::Neg(_) | E::Not(_) | E::If(..) | E::Match(_) => false,
    };
    if bare {
        text(e)
    } else {
        format!("({})", text(e))
    }
}

/// Tighter than every operator: only an atom stands bare.
const ATOM: u8 = 3;

fn text(e: &E) -> String {
    match e {
        E::Lit(v) => v.to_string(),
        E::Name(n) => NAMES[*n].0.to_string(),
        E::Neg(e) => format!("-{}", operand(e, ATOM)),
        E::Not(e) => format!("~{}", operand(e, ATOM)),
        E::Bin(op, l, r) => {
            let (from_l, from_r) = match op.binds() {
                0 => (ATOM, ATOM),
                binds => (binds, binds + 1),
            };
            format!(
                "{} {} {}",
                operand(l, from_l),
                op.text(),
                operand(r, from_r)
            )
        }
        E::If(c, l, r) => format!("if {} {{ {} }} else {{ {} }}", condition(c), arm(l), arm(r)),
        E::Match(arms) => format!(
            "match k {{\n    0 => {}\n    1 => {}\n    _ => {}\n  }}",
            in_match(&arms[0]),
            in_match(&arms[1]),
            in_match(&arms[2])
        ),
        E::Pick(of, at) => format!("[{}, {}][{}]", text(&of[0]), text(&of[1]), text(at)),
        E::Element(at) => format!("bs[{}]", text(at)),
        E::Add(of) => format!("add({}, {})", text(&of[0]), text(&of[1])),
        E::Low(e) => format!("low({})", text(e)),
        E::Bump(n) => format!("bump{}(mut {})", NAMES[*n].1.bits, NAMES[*n].0),
    }
}

/// A branch of an `if`, whose braces are written around it.
fn arm(a: &Arm) -> String {
    match a {
        Arm::Value(e) => text(e),
        Arm::Return(v) => format!("return {v}"),
        Arm::Todo => "todo(\"later\")".to_string(),
    }
}

/// An arm of a `match`, where a statement needs a block of its own.
fn in_match(a: &Arm) -> String {
    match a {
        Arm::Value(_) | Arm::Todo => arm(a),
        Arm::Return(_) => format!("{{ {} }}", arm(a)),
    }
}

fn condition(c: &C) -> String {
    match c {
        C::Flag => "c".to_string(),
        C::Less(l, r) => format!("{} < {}", operand(l, 1), operand(r, 1)),
        C::And(l, r) => format!("({}) and ({})", condition(l), condition(r)),
        C::Or(l, r) => format!("({}) or ({})", condition(l), condition(r)),
    }
}

impl Program {
    fn source(&self) -> String {
        let (of_i, of_a) = self.refined.text();
        let mut head = format!(
            "{HELPERS}pub fn f(c: bool, k: u8, x: u64, y: u64, i: i64{of_i}, v: i8, a: i128{of_a}, b: u128) -> {}",
            self.result.name()
        );
        let last = text(&self.last);
        let first = match &self.first {
            None => String::new(),
            Some(S::Assign(n, op, e)) => {
                let op = op.map_or("", Op::text);
                format!("  {} {op}= {}\n", NAMES[*n].0, text(e))
            }
            Some(S::Bind(t, e)) => format!("  val t: {} = {}\n  _ = t\n", t.name(), text(e)),
            Some(S::Guard(c)) => {
                format!("  guard {} else {{\n    return 3\n  }}\n", condition(c))
            }
            Some(S::Store(at, e)) => format!("  bs[{}] = {}\n", text(at), text(e)),
            Some(S::Loop(c, n, e)) => format!(
                "  var n: u8 = 0\n  while (n < 2) and ({}) {{\n    n += 1\n    {} = {}\n  }}\n",
                condition(c),
                NAMES[*n].0,
                text(e)
            ),
        };
        let all = format!("{first}  {last}");
        let reads = |name: &str| {
            let mut words = all.split(|c: char| !c.is_ascii_alphanumeric());
            words.any(|w| w == name)
        };
        let mut locals = String::new();
        if reads("bs") {
            let var = matches!(&self.first, Some(S::Store(..)));
            let word = if var { "var" } else { "val" };
            locals.push_str(&format!("  {word} bs: [2]u128 = [b, 7]\n"));
        }
        for (n, from) in LOCALS {
            let (name, t) = NAMES[n];
            if reads(name) {
                let assigned = matches!(
                    &self.first,
                    Some(S::Assign(to, ..) | S::Loop(_, to, _)) if *to == n
                );
                let var = assigned || all.contains(&format!("mut {name}"));
                locals.push_str(&format!(
                    "  {} {name}: {} = {}\n",
                    if var { "var" } else { "val" },
                    t.name(),
                    NAMES[from].0
                ));
            }
        }
        if locals.is_empty() && first.is_empty() && !self.returns {
            head.push_str(&format!(" = {last}\n"));
        } else {
            let last = if self.returns {
                format!("return {last}")
            } else {
                last
            };
            head.push_str(&format!(" {{\n{locals}{first}  {last}\n}}\n"));
        }
        head
    }
}

/// How an evaluation ends without a value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stop {
    Trap(&'static str),
    Return(Int),
    /// The text gives it no meaning here, or its exact value is past [`Int`].
    Unknown,
}

fn kind(e: &E) -> Kind {
    match e {
        E::Lit(_) => LITERALS,
        E::Name(n) => Kind::one(NAMES[*n].1),
        E::Neg(e) | E::Not(e) => kind(e),
        E::Bin(op, l, r) => match op {
            Op::Shl | Op::Shr => kind(l),
            Op::Add | Op::Sub | Op::Mul | Op::Div | Op::Rem | Op::And | Op::Or | Op::Xor => {
                kind(l).join(kind(r))
            }
        },
        E::If(_, l, r) => kind_of_arm(l).join(kind_of_arm(r)),
        E::Match(arms) => arms
            .iter()
            .fold(LITERALS, |all, a| all.join(kind_of_arm(a))),
        E::Pick(of, _) => kind(&of[0]).join(kind(&of[1])),
        E::Add(_) | E::Element(_) => Kind::one(U128),
        E::Low(_) => Kind::one(U64),
        E::Bump(_) => Kind::one(I128),
    }
}

/// An arm that leaves adds no type.
fn kind_of_arm(a: &Arm) -> Kind {
    match a {
        Arm::Value(e) => kind(e),
        Arm::Return(_) | Arm::Todo => LITERALS,
    }
}

/// What [`LEAST`] calls each construct: a new one has no name until it is given one here, and
/// none may be evaluated that has no floor there.
fn of_expression(e: &E) -> &'static str {
    match e {
        E::Lit(_) => "a literal",
        E::Name(_) => "a name",
        E::Neg(_) => "unary `-`",
        E::Not(_) => "`~`",
        E::Bin(op, ..) => op.text(),
        E::If(..) => "`if`",
        E::Match(_) => "`match`",
        E::Pick(_, at) => match **at {
            E::Lit(_) => "an array literal indexed by a literal",
            _ => "an array literal indexed by a computed index",
        },
        E::Element(_) => "an element of a local array",
        E::Add(_) => "a call of two arguments",
        E::Low(_) => "a call of one argument",
        E::Bump(_) => "a `mut` argument",
    }
}

fn of_branch(a: &Arm) -> &'static str {
    match a {
        Arm::Value(_) => "a branch of an `if`",
        Arm::Return(_) => "a branch of an `if` that returns",
        Arm::Todo => "a branch of an `if` that is `todo`",
    }
}

fn of_arm(a: &Arm) -> &'static str {
    match a {
        Arm::Value(_) => "an arm of a `match`",
        Arm::Return(_) => "an arm of a `match` that returns",
        Arm::Todo => "an arm of a `match` that is `todo`",
    }
}

fn of_condition(c: &C) -> &'static str {
    match c {
        C::Flag => "a `bool` name",
        C::Less(..) => "a comparison",
        C::And(..) => "`and`",
        C::Or(..) => "`or`",
    }
}

fn of_statement(s: &S) -> &'static str {
    match s {
        S::Assign(_, None, _) => "an assignment",
        S::Assign(_, Some(_), _) => "a compound assignment",
        S::Bind(..) => "a binding",
        S::Guard(_) => "`guard`",
        S::Store(..) => "an element store",
        S::Loop(..) => "`while`",
    }
}

fn of_refinement(r: Refined) -> &'static str {
    match r {
        Refined::No => "no refinement",
        Refined::Small => "a refinement around 0",
        Refined::FromZero => "a refinement from 0 of a signed type",
    }
}

/// One call of a program: its arguments, its names' values now, and what it evaluated so far.
struct Run {
    flag: bool,
    k: usize,
    values: [Int; NAMES.len()],
    bs: [Int; 2],
    result: T,
    met: BTreeSet<&'static str>,
}

/// The element an index of value `v` names, of an array of two.
fn within(v: Int) -> Result<usize, Stop> {
    match (v.neg, v.mag) {
        (false, 0) => Ok(0),
        (false, 1) => Ok(1),
        _ => Err(Stop::Trap("index-out-of-bounds")),
    }
}

impl Run {
    /// The value of an expression that starts at `e`: its literals take the type of its own
    /// operands, or, with none, that of `around`.
    fn start(&mut self, e: &E, around: Kind) -> Result<Int, Stop> {
        self.eval(e, kind(e).or(around))
    }

    /// The value of `e`, a part of an expression whose literals take the type of `whole`.
    fn eval(&mut self, e: &E, whole: Kind) -> Result<Int, Stop> {
        self.met.insert(of_expression(e));
        match e {
            E::Lit(v) => Ok(Int::new(false, *v)),
            E::Name(n) => Ok(self.values[*n]),
            E::Neg(x) => {
                let v = self.eval(x, whole)?.minus();
                match against(&[kind(x)]) {
                    Some(t) => t.narrow(v),
                    None => Ok(v),
                }
            }
            E::Not(x) => {
                let t = kind(x).or(whole).works_in()?;
                let v = t.narrow(self.start(x, whole)?)?;
                Ok(t.value_of(!t.bits_of(v)))
            }
            E::Bin(op, l, r) => self.bin(*op, l, r, whole),
            E::If(c, l, r) => {
                let whole = kind(e).or(whole);
                let taken = if self.holds(c)? { l } else { r };
                self.met.insert(of_branch(taken));
                self.arm(taken, whole)
            }
            E::Match(arms) => {
                let whole = kind(e).or(whole);
                let taken = &arms[self.k.min(2)];
                self.met.insert(of_arm(taken));
                self.arm(taken, whole)
            }
            E::Pick(of, at) => {
                let own = kind(e);
                if own.mixed {
                    return Err(Stop::Unknown);
                }
                let mut built = Vec::new();
                for x in of.iter() {
                    let v = self.start(x, own.or(whole))?;
                    // Elements of one integer type are narrowed into it as they are built.
                    built.push(match own.holder() {
                        Some(t) => t.narrow(v)?,
                        None => v,
                    });
                }
                Ok(built[within(self.start(at, LITERALS)?)?])
            }
            E::Element(at) => Ok(self.bs[within(self.start(at, LITERALS)?)?]),
            E::Add(of) => {
                let l = self.start(&of[0], LITERALS)?;
                let r = self.start(&of[1], LITERALS)?;
                let (l, r) = (U128.narrow(l)?, U128.narrow(r)?);
                U128.narrow(l.plus(r).ok_or(Stop::Trap("narrowing"))?)
            }
            E::Low(x) => {
                let v = self.start(x, LITERALS)?;
                U128.narrow(v)?;
                Ok(Int::of(1))
            }
            E::Bump(n) => {
                self.values[*n] = Int::of(2);
                Ok(Int::of(1))
            }
        }
    }

    fn arm(&mut self, a: &Arm, around: Kind) -> Result<Int, Stop> {
        match a {
            Arm::Value(e) => self.start(e, around),
            Arm::Return(v) => Err(Stop::Return(Int::new(false, *v))),
            Arm::Todo => Err(Stop::Trap("todo")),
        }
    }

    fn bin(&mut self, op: Op, l: &E, r: &E, whole: Kind) -> Result<Int, Stop> {
        match op {
            Op::Add | Op::Sub | Op::Mul | Op::Div | Op::Rem => {
                let a = self.eval(l, whole)?;
                let b = self.eval(r, whole)?;
                checked(op, (a, kind(l)), (b, kind(r)))
            }
            Op::And | Op::Or | Op::Xor => {
                let own = kind(l).join(kind(r)).or(whole);
                let t = own.works_in()?;
                let a = self.start(l, own)?;
                let b = self.start(r, own)?;
                let (a, b) = (t.bits_of(t.narrow(a)?), t.bits_of(t.narrow(b)?));
                Ok(t.value_of(match op {
                    Op::And => a & b,
                    Op::Or => a | b,
                    _ => a ^ b,
                }))
            }
            Op::Shl | Op::Shr => {
                let t = kind(l).or(whole).works_in()?;
                let a = self.start(l, whole)?;
                let k = self.start(r, LITERALS)?;
                let a = t.narrow(a)?;
                if k.neg || k.mag >= u128::from(t.bits) {
                    return Err(Stop::Trap("shift-amount"));
                }
                let by = 1_u128 << k.mag;
                if op == Op::Shl {
                    let v = a.arith(Op::Mul, Int::new(false, by));
                    return t.narrow(v.ok_or(Stop::Trap("narrowing"))?);
                }
                // Toward negative infinity.
                let up = u128::from(a.neg && a.mag % by != 0);
                Ok(Int::new(a.neg, a.mag / by + up))
            }
        }
    }

    fn holds(&mut self, c: &C) -> Result<bool, Stop> {
        self.met.insert(of_condition(c));
        match c {
            C::Flag => Ok(self.flag),
            C::Less(l, r) => {
                let a = self.start(l, kind(r))?;
                let b = self.start(r, kind(l))?;
                Ok(a.less(b))
            }
            C::And(l, r) => Ok(self.holds(l)? && self.holds(r)?),
            C::Or(l, r) => Ok(self.holds(l)? || self.holds(r)?),
        }
    }

    fn body(&mut self, p: &Program) -> Result<Int, Stop> {
        self.met.insert(of_refinement(p.refined));
        self.met.extend(p.first.as_ref().map(of_statement));
        match &p.first {
            None => {}
            Some(S::Assign(n, op, e)) => {
                let t = NAMES[*n].1;
                let v = match op {
                    None => self.start(e, LITERALS)?,
                    // `p op= e` is `p = p op e`, and reads `p` first.
                    Some(op) => {
                        let place = self.values[*n];
                        let whole = Kind::one(t).join(kind(e));
                        let v = self.eval(e, whole)?;
                        checked(*op, (place, Kind::one(t)), (v, kind(e)))?
                    }
                };
                self.values[*n] = t.narrow(v)?;
            }
            Some(S::Bind(t, e)) => {
                let v = self.start(e, LITERALS)?;
                t.narrow(v)?;
            }
            Some(S::Guard(c)) => {
                let held = self.holds(c)?;
                if !held {
                    return Err(Stop::Return(Int::of(3)));
                }
            }
            Some(S::Store(at, e)) => {
                let at = self.start(at, LITERALS)?;
                let v = U128.narrow(self.start(e, LITERALS)?)?;
                self.bs[within(at)?] = v;
            }
            Some(S::Loop(c, n, e)) => {
                let mut rounds = 0;
                while rounds < 2 && self.holds(c)? {
                    rounds += 1;
                    let v = self.start(e, LITERALS)?;
                    self.values[*n] = NAMES[*n].1.narrow(v)?;
                }
            }
        }
        self.start(&p.last, LITERALS)
    }

    /// What the call gives, as [`super::Shape`] states it; none where that is not known.
    fn outcome(&mut self, p: &Program) -> Option<String> {
        let ended = match self.body(p) {
            Err(Stop::Return(v)) | Ok(v) => self.result.narrow(v),
            Err(stop) => Err(stop),
        };
        match ended {
            Ok(v) => Some(v.to_string()),
            Err(Stop::Trap(name)) => Some(format!("trap[{name}]")),
            Err(Stop::Return(_) | Stop::Unknown) => None,
        }
    }
}

/// An arithmetic operation on two values of their kinds, checked at its operator where item 4
/// says so.
fn checked(op: Op, (a, of_a): (Int, Kind), (b, of_b): (Int, Kind)) -> Result<Int, Stop> {
    if matches!(op, Op::Div | Op::Rem) && b.mag == 0 {
        return Err(Stop::Trap("division-by-zero"));
    }
    let v = a.arith(op, b);
    match against(&[of_a, of_b]) {
        Some(t) => t.narrow(v.ok_or(Stop::Trap("narrowing"))?),
        None => v.ok_or(Stop::Unknown),
    }
}

/// xorshift64, and of the program being generated its refinement and the places the operation
/// refused stands in so far.
struct Rng {
    state: u64,
    refined: Refined,
    places: BTreeSet<&'static str>,
}

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 7;
        self.state ^= self.state << 17;
        usize::try_from((self.state >> 33) % n as u64).expect("below a usize")
    }

    fn of<V: Copy>(&mut self, of: &[V]) -> V {
        of[self.below(of.len())]
    }

    fn name(&mut self) -> E {
        E::Name(self.of(&[X, X, Y, I, I, V, A, B, B, XM, AM, BM]))
    }

    fn atom(&mut self) -> E {
        match self.below(8) {
            0 => E::Lit(self.of(&[0, 1, 2, 3, 5])),
            1 => E::Bump(self.of(&[XM, BM])),
            _ => self.name(),
        }
    }

    /// An operation over literals alone, whose value the type they take decides, or may.
    fn literals(&mut self) -> E {
        let not = |v| E::Not(Box::new(E::Lit(v)));
        match self.below(6) {
            0 => not(0),
            1 => not(3),
            2 => bin(Op::Shr, not(0), E::Lit(60)),
            3 => bin(Op::Shr, not(0), E::Lit(3)),
            4 => bin(Op::And, not(5), E::Lit(7)),
            _ => bin(Op::Shl, E::Lit(1), E::Lit(3)),
        }
    }

    /// What stands beside the operation refused.
    fn beside(&mut self) -> E {
        match self.below(9) {
            // An element that may leave the literal's type, which narrows it.
            8 => {
                let n = self.name();
                let of = [bin(Op::Add, n.clone(), n), E::Lit(5)];
                E::Pick(Box::new(of), Box::new(self.index()))
            }
            0..=2 => self.literals(),
            3 => bin(self.of(&[Op::Add, Op::Sub]), self.name(), self.literals()),
            4 => {
                let op = self.of(&[Op::Add, Op::Sub, Op::Mul, Op::Div, Op::Rem]);
                bin(op, self.name(), self.atom())
            }
            5 => bin(
                self.of(&[Op::And, Op::Or, Op::Xor]),
                self.name(),
                self.literals(),
            ),
            _ => self.atom(),
        }
    }

    /// An operation `E0222` refuses.
    fn core(&mut self) -> E {
        let cube = |n| bin(Op::Mul, bin(Op::Mul, E::Name(n), E::Name(n)), E::Name(n));
        // Never negative, of a signed operand: `i128` holds its type, and `u128` its range.
        if self.refined == Refined::FromZero && self.below(2) == 0 {
            return bin(Op::Mul, bin(Op::Mul, E::Name(I), E::Name(I)), E::Name(X));
        }
        match self.below(8) {
            0 | 1 => cube(X),
            2 | 3 => cube(I),
            4 => {
                let op = self.of(&[Op::Add, Op::Sub]);
                bin(op, E::Name(A), E::Name(B))
            }
            5 => bin(Op::Add, E::Name(B), E::Name(A)),
            6 => bin(Op::Mul, bin(Op::Mul, E::Name(X), E::Name(Y)), self.atom()),
            _ => bin(Op::Mul, bin(Op::Mul, self.beside(), E::Name(X)), E::Name(X)),
        }
    }

    /// A condition that traps where `y` is 2, which tells whether it ran: the one effect a
    /// condition may have, which passes nothing as `mut`.
    fn may_trap() -> Box<C> {
        let by = bin(Op::Sub, E::Name(Y), E::Lit(2));
        Box::new(C::Less(bin(Op::Div, E::Lit(5), by), E::Lit(3)))
    }

    fn condition(&mut self) -> C {
        match self.below(8) {
            0 => C::Less(self.name(), self.beside()),
            1 => C::Or(Box::new(C::Flag), Rng::may_trap()),
            2 => C::And(Box::new(C::Flag), Rng::may_trap()),
            _ => C::Flag,
        }
    }

    /// An index of an array of two, most often within it.
    fn index(&mut self) -> E {
        match self.below(8) {
            0..=3 => E::Lit(self.of(&[0, 1])),
            4 => E::Bump(self.of(&[XM, BM])),
            5 => bin(Op::And, self.name(), E::Lit(1)),
            _ => bin(Op::Rem, self.name(), E::Lit(2)),
        }
    }

    /// An arm beside the one that holds the operation refused.
    fn arm(&mut self) -> Arm {
        match self.below(10) {
            0 => Arm::Return(4),
            4 => Arm::Todo,
            1..=3 => Arm::Value(bin(Op::Add, E::Name(self.of(&[B, A])), self.name())),
            _ => Arm::Value(self.beside()),
        }
    }

    /// `e` in one more place, with the place's name in [`LEAST_PLACES`].
    fn around(&mut self, e: E) -> (&'static str, E) {
        let value = |e| Box::new(Arm::Value(e));
        match self.below(19) {
            0..=3 => {
                let op = self.of(&[Op::Add, Op::Sub]);
                ("a left operand", bin(op, e, self.beside()))
            }
            4..=6 => {
                let op = self.of(&[Op::Add, Op::Sub]);
                ("a right operand", bin(op, self.beside(), e))
            }
            7 => {
                let op = self.of(&[Op::Mul, Op::Div, Op::Rem]);
                ("a left operand", bin(op, e, self.beside()))
            }
            8 | 9 => {
                let c = Box::new(self.condition());
                let of = E::If(c, value(e), Box::new(self.arm()));
                ("the first branch of an `if`", of)
            }
            10 => {
                let c = Box::new(self.condition());
                let of = E::If(c, Box::new(self.arm()), value(e));
                ("the second branch of an `if`", of)
            }
            11 | 12 => {
                let first = match self.below(3) {
                    0 => Arm::Return(4),
                    1 => Arm::Todo,
                    _ => self.arm(),
                };
                let last = Arm::Value(self.beside());
                let of = E::Match(Box::new([first, Arm::Value(e), last]));
                ("an arm of a `match`", of)
            }
            13 => {
                let other = match self.below(3) {
                    0 => self.beside(),
                    _ => E::Lit(5),
                };
                let mut of = [e, other];
                if self.below(2) == 0 {
                    of.reverse();
                }
                let of = E::Pick(Box::new(of), Box::new(self.index()));
                ("an element of an array literal", of)
            }
            17 => {
                let less = Box::new(C::Less(e, self.beside()));
                let c = match self.below(3) {
                    0 => C::And(less, Rng::may_trap()),
                    _ => C::Or(less, Rng::may_trap()),
                };
                let of = E::If(Box::new(c), Box::new(self.arm()), Box::new(self.arm()));
                ("the condition of an `if`", of)
            }
            16 => {
                let at = Box::new(bin(Op::Rem, e, E::Lit(2)));
                match self.below(2) {
                    0 => ("an index of a local array", E::Element(at)),
                    _ => {
                        let of = E::Pick(Box::new([self.atom(), E::Lit(5)]), at);
                        ("an index of an array literal", of)
                    }
                }
            }
            14 => ("the operand of a unary `-`", E::Neg(Box::new(e))),
            _ => match self.below(3) {
                0 => ("the one argument of a call", E::Low(Box::new(e))),
                1 => {
                    let of = [self.beside(), e];
                    ("the last argument of a call", E::Add(Box::new(of)))
                }
                _ => {
                    let of = [e, self.beside()];
                    ("the first argument of a call", E::Add(Box::new(of)))
                }
            },
        }
    }

    /// An operation refused, in up to three places, which stands as `place`.
    fn refused(&mut self, place: &'static str) -> E {
        self.places.insert(place);
        let mut e = self.core();
        for _ in 0..self.below(4) {
            let (place, whole) = self.around(e);
            self.places.insert(place);
            e = whole;
        }
        e
    }

    fn first(&mut self) -> Option<S> {
        match self.below(13) {
            10 => {
                let at = self.index();
                Some(S::Store(at, self.refused("the value of an element store")))
            }
            11 | 12 => {
                // Few of these have a fix: a binding before the loop would run once.
                let c = match self.below(3) {
                    0 => self.condition(),
                    _ => C::Less(self.beside(), self.refused("the condition of a `while`")),
                };
                let n = self.of(&[XM, AM, BM]);
                Some(S::Loop(c, n, self.refused("the body of a `while`")))
            }
            0 => {
                let op = self.of(&[Op::Add, Op::Sub, Op::Mul, Op::Div]);
                let n = self.of(&[XM, AM, BM]);
                let e = self.refused("the right side of a compound assignment");
                Some(S::Assign(n, Some(op), e))
            }
            1 => {
                let n = self.of(&[XM, AM, BM]);
                let e = self.refused("the right side of an assignment");
                Some(S::Assign(n, None, e))
            }
            2 => {
                let t = self.of(&[U128, I128]);
                Some(S::Bind(t, self.refused("the value of a binding")))
            }
            3 => {
                let e = self.refused("the condition of a `guard`");
                let less = Box::new(C::Less(e, self.beside()));
                let flag = Box::new(C::Flag);
                Some(S::Guard(match self.below(6) {
                    0 => C::And(flag, less),
                    1 => C::And(less, Rng::may_trap()),
                    2 => C::Or(flag, less),
                    3 => C::Or(less, Rng::may_trap()),
                    _ => *less,
                }))
            }
            _ => None,
        }
    }

    fn program(&mut self) -> Program {
        self.refined = self.of(&[Refined::No, Refined::No, Refined::Small, Refined::FromZero]);
        self.places.clear();
        let first = self.first();
        // What a first statement writes is read after it.
        let last = match &first {
            Some(S::Assign(n, ..) | S::Loop(_, n, _)) => bin(Op::Add, E::Name(*n), self.beside()),
            Some(S::Store(..)) => {
                let at = Box::new(self.index());
                bin(Op::Add, E::Element(at), self.beside())
            }
            Some(S::Bind(..) | S::Guard(_)) => self.beside(),
            None => self.refused("the result"),
        };
        Program {
            refined: self.refined,
            result: self.of(&[U128, U128, I128, I128, U64]),
            first,
            last,
            returns: self.below(6) == 0,
            places: self.places.clone(),
        }
    }
}

fn bin(op: Op, l: E, r: E) -> E {
    E::Bin(op, Box::new(l), Box::new(r))
}

/// The calls of every program: the arguments `c`, `k`, `x`, `y`, `i`, `v`, `a` and `b`.
type Call = (bool, usize, u64, u64, i64, i8, i128, u128);
const CALLS: &[Call] = &[
    (true, 1, 1, 1, 1, 1, 1, 1),
    (true, 1, 2, 3, -3, -1, 5, 6),
    (false, 0, 3, 2, 2, 4, -5, 1),
    (false, 2, 0, 0, 0, 0, 0, 0),
    (true, 1, u64::MAX, 2, -9, i8::MIN, -9, 2),
    (false, 1, 7, u64::MAX, 9, i8::MAX, 9, u128::MAX),
    (true, 1, 3, 2, i64::MAX, 1, 9, 2),
];

fn values(&(flag, k, x, y, i, v, a, b): &Call, result: T) -> Run {
    let (x, a, b) = (Int::new(false, x.into()), Int::of(a), Int::new(false, b));
    let y = Int::new(false, y.into());
    Run {
        flag,
        k,
        values: [x, y, Int::of(i.into()), Int::of(v.into()), a, b, x, a, b],
        bs: [b, Int::of(7)],
        result,
        met: BTreeSet::new(),
    }
}

/// How many programs each seed gives.
const PROGRAMS: usize = 1_500;
/// Without Tier 1, which refuses a program it proves to trap, and which `E0222` keeps from running:
/// such a program runs here, and traps as its text says.
const CHECK: Check = check_program_without_proofs;
/// The codes a program may be dropped for, beside `E0222` or alone: an operation over literals that
/// no type is found for (`E0212`) or that traps in its type (`E0234`), a compared one outside the
/// type of the other side (`E0233`), and a condition that passes a `mut` argument (`E0236`).
/// Every other code is a fault of the generator, which means to write what the checker takes, or of
/// the checker.
const DROPPED: &[&str] = &["E0212", "E0233", "E0234", "E0236"];
/// The least number of calls compared in programs of a seed as they are written, set as [`LEAST`]
/// is.
const LEAST_AS_WRITTEN: usize = 422;
/// The least counts of constructs or of places.
type Floors = [(&'static str, usize)];
/// The least number of programs of a seed that evaluate each construct in a call which a chain of
/// their fixes ran and compared: so a change of the generator, of the evaluator or of the checker
/// that leaves one with nothing to compare fails the test.
///
/// Each floor is half the least count that 32 other seeds gave, rounded down, which
/// [`the_least_counts_of_many_seeds`] prints. A change of the generator draws every program
/// anew, as another seed does, so one that keeps a construct as frequent should hold its floor, and
/// a construct that is lost counts 0 and fails it. One that is only rarer may still pass. A floor
/// is the same for every seed, and they add up to no total.
const LEAST: &Floors = &[
    ("a literal", 106),
    ("a name", 209),
    ("unary `-`", 5),
    ("`~`", 50),
    ("+", 119),
    ("-", 53),
    ("*", 144),
    ("/", 25),
    ("%", 29),
    ("&", 17),
    ("|", 3),
    ("^", 2),
    ("<<", 10),
    (">>", 21),
    ("`if`", 41),
    ("a branch of an `if`", 39),
    ("a branch of an `if` that returns", 2),
    ("a branch of an `if` that is `todo`", 3),
    ("`match`", 13),
    ("an arm of a `match`", 13),
    ("an arm of a `match` that returns", 2),
    ("an arm of a `match` that is `todo`", 1),
    ("an array literal indexed by a literal", 12),
    ("an array literal indexed by a computed index", 18),
    ("an element of a local array", 15),
    ("a call of two arguments", 11),
    ("a call of one argument", 10),
    ("a `mut` argument", 11),
    ("a `bool` name", 42),
    ("a comparison", 32),
    ("`and`", 8),
    ("`or`", 10),
    ("an assignment", 12),
    ("a compound assignment", 11),
    ("a binding", 17),
    ("`guard`", 4),
    ("an element store", 7),
    ("`while`", 15),
    ("no refinement", 101),
    ("a refinement around 0", 34),
    ("a refinement from 0 of a signed type", 51),
];
/// The least number of programs of a seed, compared after a fix, in which the operation refused
/// stood in each place, each floor as far below the counts as those of [`LEAST`]. That says that
/// a construct ran, and not that it held the operation. The generator names each place it writes
/// one in, and none may be named that has no floor here.
const LEAST_PLACES: &Floors = &[
    ("the result", 108),
    ("the right side of an assignment", 12),
    ("the right side of a compound assignment", 11),
    ("the value of a binding", 17),
    ("the value of an element store", 7),
    ("the condition of a `guard`", 4),
    ("the condition of a `while`", 2),
    ("the body of a `while`", 15),
    ("a left operand", 30),
    ("a right operand", 9),
    ("the operand of a unary `-`", 5),
    ("the condition of an `if`", 6),
    ("the first branch of an `if`", 23),
    ("the second branch of an `if`", 11),
    ("an arm of a `match`", 13),
    ("an element of an array literal", 1),
    ("an index of an array literal", 5),
    ("an index of a local array", 6),
    ("the one argument of a call", 10),
    ("the first argument of a call", 7),
    ("the last argument of a call", 2),
];

/// How many programs of one seed were compared, and what they held.
struct Counted {
    /// The calls of programs compared as they are written.
    as_written: usize,
    /// The programs a fix of which was compared, for each construct of [`LEAST`] they evaluate.
    after_a_fix: BTreeMap<&'static str, usize>,
    /// The same count, for each place of [`LEAST_PLACES`] the operation refused stands in.
    in_place: BTreeMap<&'static str, usize>,
}

/// A count of 0 for each construct or place of `least`.
fn counts(least: &Floors) -> BTreeMap<&'static str, usize> {
    least.iter().map(|(of, _)| (*of, 0)).collect()
}

/// Every construct or place of `least` with fewer programs in `counted` than its floor.
fn too_few(least: &Floors, counted: &BTreeMap<&'static str, usize>) -> Vec<String> {
    least
        .iter()
        .filter(|(of, least)| counted[of] < *least)
        .map(|(of, least)| format!("{of}: {} programs, and not {least}", counted[of]))
        .collect()
}

/// A test for each seed, so that none comes near the time a test may take. The seeds are here
/// alone, and one written twice does not compile.
macro_rules! a_test_for_each_seed {
    ($(fn $name:ident() of $seed:literal;)*) => {
        $(
            #[test]
            fn $name() {
                keeps_what_each_program_means($seed);
            }
        )*
        #[deny(unreachable_patterns)]
        const _: () = match 0u64 {
            $($seed => (),)*
            _ => (),
        };
    };
}

a_test_for_each_seed! {
    fn test_every_chain_of_fixes_of_e0222_keeps_what_a_generated_program_means_part_1_of_4() of 0x9E37_79B9;
    fn test_every_chain_of_fixes_of_e0222_keeps_what_a_generated_program_means_part_2_of_4() of 0x2545_F491;
    fn test_every_chain_of_fixes_of_e0222_keeps_what_a_generated_program_means_part_3_of_4() of 0xD1B5_4A32;
    fn test_every_chain_of_fixes_of_e0222_keeps_what_a_generated_program_means_part_4_of_4() of 0x85EB_CA6B;
}

/// Checks each program of `seed`, and that enough of them were compared.
fn keeps_what_each_program_means(seed: u64) {
    let counted = follow_each_program(seed);
    let as_written = counted.as_written;
    let mut few = too_few(LEAST, &counted.after_a_fix);
    few.extend(too_few(LEAST_PLACES, &counted.in_place));
    assert!(
        few.is_empty() && as_written >= LEAST_AS_WRITTEN,
        "{as_written} calls compared as written, and too few after a fix of {few:#?}"
    );
}

/// Prints the least count of each row over the seeds 1 to 32, which the floors stand at half of.
#[test]
#[ignore = "prints the counts the floors are set from"]
fn the_least_counts_of_many_seeds() {
    let of: Vec<Counted> = (1..=32).map(follow_each_program).collect();
    println!(
        "{:?} calls as written",
        of.iter().map(|c| c.as_written).min()
    );
    let rows = |least: &Floors, at: &dyn Fn(&Counted) -> &BTreeMap<&'static str, usize>| {
        for (row, floor) in least {
            let mut all: Vec<usize> = of.iter().map(|c| at(c)[row]).collect();
            all.sort_unstable();
            println!("{row}: floor {floor}, counts {all:?}");
        }
    };
    rows(LEAST, &|c| &c.after_a_fix);
    rows(LEAST_PLACES, &|c| &c.in_place);
}

/// Follows every chain of fixes of each program of `seed`, and fails where one changes what a
/// program means.
fn follow_each_program(seed: u64) -> Counted {
    let mut problems = Vec::new();
    let mut as_written = 0;
    let mut after_a_fix = counts(LEAST);
    let mut in_place = counts(LEAST_PLACES);
    let mut rng = Rng {
        state: seed,
        refined: Refined::No,
        places: BTreeSet::new(),
    };
    for _ in 0..PROGRAMS {
        let program = rng.program();
        let src = program.source();
        let checked = CHECK(&src);
        let errors = checked.as_ref().err().map_or(&[][..], Vec::as_slice);
        let mut others = errors.iter().filter(|d| d.code != "E0222").peekable();
        if others.peek().is_some() {
            problems.extend(
                others
                    .filter(|d| !DROPPED.contains(&d.code))
                    .map(|d| format!("dropped: {}: {}, in\n{src}", d.code, d.message)),
            );
            continue;
        }
        let at_the_operator = if errors.is_empty() {
            ""
        } else {
            AT_THE_OPERATOR
        };
        let mut known: Vec<(String, String)> = Vec::new();
        let mut met = BTreeSet::new();
        for call in CALLS.iter().filter(|call| program.refined.takes(call)) {
            let mut run = values(call, program.result);
            if let Some(want) = run.outcome(&program) {
                let (c, k, x, y, i, v, a, b) = call;
                let call = format!("f({c}, {k}, {x}, {y}, {i}, {v}, {a}, {b})");
                known.push((call, format!("{want}{at_the_operator}")));
                met.extend(run.met);
            }
        }
        let calls: Vec<(&str, &str)> = known
            .iter()
            .map(|(call, want)| (call.as_str(), want.as_str()))
            .collect();
        match checked {
            Ok(module) => {
                as_written += calls.len();
                let as_it_is = (&module, src.as_str());
                compare("as written", as_it_is, &Vec::new(), &calls, &mut problems);
            }
            Err(found) => {
                let most = most_fixes(&found);
                let mut ran = 0;
                for fix in found.iter().flat_map(|d| &d.fixes) {
                    let next = apply_fix(&src, fix).expect("edits that apply");
                    let bound = vec![declared(&fix.message)];
                    match follow(CHECK, &src, (&next, most), &bound, &calls, &mut problems) {
                        Some(more) => ran += more,
                        None => break,
                    }
                }
                // A program counts once, however many chains of fixes it has, so that no few
                // programs of many make up a floor.
                if ran > 0 {
                    for of in met {
                        *after_a_fix.get_mut(of).expect("a floor for each construct") += 1;
                    }
                    for place in &program.places {
                        *in_place.get_mut(place).expect("a floor for each place") += 1;
                    }
                }
            }
        }
    }
    problems.sort_by_key(String::len);
    let shown = problems.iter().take(8).cloned().collect::<Vec<_>>();
    assert!(
        problems.is_empty(),
        "{} problems, the shortest of them:\n\n{}",
        problems.len(),
        shown.join("\n\n")
    );
    Counted {
        as_written,
        after_a_fix,
        in_place,
    }
}
