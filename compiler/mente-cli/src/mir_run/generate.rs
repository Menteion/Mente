//! A generator of well-typed programs of M1 and M2's structs, deterministic from a seed, and of
//! arguments for the public functions of any checked module (`docs/design-brief.md`, "The quality system": a
//! generator of well-typed programs, in the manner of Csmith).
//!
//! A program is built to pass every check by construction, as far as the generator can tell:
//! every name is declared once, every binding is read and every `var` assigned, every operation
//! has operands of the kinds it takes and a static range within 128 bits (`E0222`), and a value
//! never lands in a type its whole static range lies outside. Every loop counts a counter, which
//! nothing else assigns, up or down to a constant, so it ends; a function calls only those
//! defined before it, or itself once on a parameter that falls to zero, so every call ends; and
//! a cost bound keeps the work of a call small. What the generator cannot tell, such as a
//! narrowing Tier 1 proves always traps (`E0508`) or a contract Tier 1 cannot prove, the caller
//! discards and counts.
//!
//! Three modes widen the language as the brief asks the generator to: a `Plain` program carries
//! no refinement and no contract; a `Guarded` one also puts a `guard` before an index, a divisor,
//! a shift amount or a narrowing, from which Tier 1 proves checks the lowering leaves out; a
//! `Refined` one adds refined parameters, bindings and results, `requires`, `ensures`, loop
//! `invariant`s and `decreases` measures, written so that Tier 1 can prove them.
//!
//! A program may declare structs before its functions, each holding integers, `bool`s, small
//! arrays and the structs declared before it, so that none contains itself; a `Refined` one
//! gives some fields refinements with literal bounds. Its functions build structs field by
//! field, read fields down through arrays and other structs, store into fields, pass fields as
//! `mut` arguments, and take and give structs as parameters, results and `if` values.

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fmt;
use std::ops::Range;
use std::panic;

use mente_interp::{panic_message, Int, Shown, Value};
use mente_sema::gate;
use mente_sema::octagon::RELATIONAL_LIMIT;
use mente_sema::structs::Structs;
use mente_sema::CheckedModule;
use mente_syntax::tree::{AssignOp, Bound, ExprKind, StmtKind, Tree, TypeId, TypeKind};
use mente_syntax::Span;

use super::{coverage, CallArgs};

/// SplitMix64: a small random source, the same on every platform for a seed.
#[derive(Clone, Debug)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        let mut r = Rng(seed);
        r.next();
        r
    }

    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// A number in `0 .. n`, or 0 when `n` is 0.
    pub fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }

    /// Whether an event of `percent` in a hundred happens.
    pub fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }

    pub fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[self.below(xs.len() as u64) as usize]
    }

    fn u128(&mut self) -> u128 {
        (u128::from(self.next()) << 64) | u128::from(self.next())
    }
}

/// An integer of magnitude below 2^128, as the static ranges of `core-calculus.md` item 4 need.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Num {
    neg: bool,
    mag: u128,
}

impl Num {
    const ZERO: Num = Num { neg: false, mag: 0 };

    fn new(neg: bool, mag: u128) -> Num {
        Num {
            neg: neg && mag != 0,
            mag,
        }
    }

    fn small(v: i64) -> Num {
        Num::new(v < 0, u128::from(v.unsigned_abs()))
    }

    fn negated(self) -> Num {
        Num::new(!self.neg, self.mag)
    }

    /// The sum, or `None` when its magnitude reaches 2^128.
    fn add(self, o: Num) -> Option<Num> {
        if self.neg == o.neg {
            return Some(Num::new(self.neg, self.mag.checked_add(o.mag)?));
        }
        Some(match self.mag.cmp(&o.mag) {
            Ordering::Less => Num::new(o.neg, o.mag - self.mag),
            _ => Num::new(self.neg, self.mag - o.mag),
        })
    }

    fn sub(self, o: Num) -> Option<Num> {
        self.add(o.negated())
    }

    fn mul(self, o: Num) -> Option<Num> {
        Some(Num::new(self.neg != o.neg, self.mag.checked_mul(o.mag)?))
    }

    /// The value the interpreters take.
    pub fn value(self) -> Value {
        let i = Int::from_u128(self.mag);
        Value::Int(if self.neg { i.negate() } else { i })
    }
}

impl Ord for Num {
    fn cmp(&self, o: &Num) -> Ordering {
        match (self.neg, o.neg) {
            (false, false) => self.mag.cmp(&o.mag),
            (true, true) => o.mag.cmp(&self.mag),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
        }
    }
}

impl PartialOrd for Num {
    fn partial_cmp(&self, o: &Num) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

impl fmt::Display for Num {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}{}", if self.neg { "-" } else { "" }, self.mag)
    }
}

/// The values an integer expression can take, as `mente_sema::wide` computes them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct R {
    lo: Num,
    hi: Num,
}

impl R {
    fn point(n: Num) -> R {
        R { lo: n, hi: n }
    }

    fn within(m: u128, non_negative: bool) -> R {
        R {
            lo: Num::new(!non_negative, if non_negative { 0 } else { m }),
            hi: Num::new(false, m),
        }
    }

    fn magnitude(self) -> u128 {
        self.lo.mag.max(self.hi.mag)
    }

    /// Whether every value lies within `u128`, or every one within `i128`.
    fn fits(self) -> bool {
        const HALF: u128 = 1 << 127;
        !self.lo.neg || (self.lo.mag <= HALF && (self.hi.neg || self.hi.mag < HALF))
    }

    fn hull(self, o: R) -> R {
        R {
            lo: self.lo.min(o.lo),
            hi: self.hi.max(o.hi),
        }
    }

    fn meets(self, o: R) -> bool {
        self.lo <= o.hi && o.lo <= self.hi
    }

    /// The values of both ranges, when there are any.
    fn meet(self, o: R) -> Option<R> {
        let (lo, hi) = (self.lo.max(o.lo), self.hi.min(o.hi));
        (lo <= hi).then_some(R { lo, hi })
    }

    fn holds(self, n: Num) -> bool {
        self.lo <= n && n <= self.hi
    }
}

/// Whether comparing a value of `x` with one of `y` by `op` holds: true or false where it does
/// so for every pair, none where the ranges leave it open.
fn compared(op: Op, x: R, y: R) -> Option<bool> {
    let lt = |a: R, b: R| {
        (a.hi < b.lo)
            .then_some(true)
            .or((a.lo >= b.hi).then_some(false))
    };
    let le = |a: R, b: R| {
        (a.hi <= b.lo)
            .then_some(true)
            .or((a.lo > b.hi).then_some(false))
    };
    match op {
        Op::Lt => lt(x, y),
        Op::Le => le(x, y),
        Op::Gt => lt(y, x),
        Op::Ge => le(y, x),
        Op::Eq if x.lo == x.hi && y.lo == y.hi => Some(x.lo == y.lo),
        Op::Eq => (x.hi < y.lo || y.hi < x.lo).then_some(false),
        Op::Ne => compared(Op::Eq, x, y).map(|b| !b),
        _ => None,
    }
}

/// The static range of `a op b` for an arithmetic `op`, as `mente_sema::wide` computes it, or
/// `None` when a bound reaches 2^128.
fn arithmetic(op: Op, a: R, b: R) -> Option<R> {
    match op {
        Op::Add => Some(R {
            lo: a.lo.add(b.lo)?,
            hi: a.hi.add(b.hi)?,
        }),
        Op::Sub => Some(R {
            lo: a.lo.sub(b.hi)?,
            hi: a.hi.sub(b.lo)?,
        }),
        Op::Mul => {
            let c = [
                a.lo.mul(b.lo)?,
                a.lo.mul(b.hi)?,
                a.hi.mul(b.lo)?,
                a.hi.mul(b.hi)?,
            ];
            Some(R {
                lo: *c.iter().min()?,
                hi: *c.iter().max()?,
            })
        }
        Op::Div => Some(R::within(a.magnitude(), !a.lo.neg && !b.lo.neg)),
        _ => Some(R::within(a.magnitude().min(b.magnitude()), !a.lo.neg)),
    }
}

/// What a run can know of `a / b` from its operands' ranges, the divisor never zero where the
/// division runs: by a divisor of one sign, whose values nearest zero are at least 1 in
/// magnitude, between the corners of the dividend's bounds over the divisor's; by one of
/// either sign, between the dividend's greatest magnitude and its negation. None for a
/// divisor that is zero alone, whose quotient no run gives.
fn quotient(a: R, b: R) -> Option<R> {
    let one = Num::small(1);
    let b = match (b.lo.neg, b.hi.neg || b.hi.mag == 0) {
        // Never negative: from 1 up.
        (false, _) => R {
            lo: b.lo.max(one),
            hi: b.hi,
        },
        // Never positive: up to -1.
        (true, true) => R {
            lo: b.lo,
            hi: b.hi.min(one.negated()),
        },
        (true, false) => {
            let m = a.magnitude();
            return Some(R {
                lo: Num::new(true, m),
                hi: Num::new(false, m),
            });
        }
    };
    if b.lo > b.hi {
        return None;
    }
    let corners = [
        fold(Op::Div, a.lo, b.lo)?,
        fold(Op::Div, a.lo, b.hi)?,
        fold(Op::Div, a.hi, b.lo)?,
        fold(Op::Div, a.hi, b.hi)?,
    ];
    Some(R {
        lo: *corners.iter().min()?,
        hi: *corners.iter().max()?,
    })
}

/// The exact value of `a op b` for an arithmetic `op`: `/` truncates toward zero and `%` takes
/// its dividend's sign; `None` for a zero divisor or beyond 128 bits.
fn fold(op: Op, a: Num, b: Num) -> Option<Num> {
    match op {
        Op::Add => a.add(b),
        Op::Sub => a.sub(b),
        Op::Mul => a.mul(b),
        Op::Div => a
            .mag
            .checked_div(b.mag)
            .map(|q| Num::new(a.neg != b.neg, q)),
        _ => a.mag.checked_rem(b.mag).map(|r| Num::new(a.neg, r)),
    }
}

/// The two's-complement bits of `n`, a value of type `t`.
fn bits(t: IntT, n: Num) -> u128 {
    let raw = if n.neg { n.mag.wrapping_neg() } else { n.mag };
    if t.bits == 128 {
        raw
    } else {
        raw & ((1u128 << t.bits) - 1)
    }
}

/// The value of type `t` whose two's-complement bits are `b`.
fn unbits(t: IntT, b: u128) -> Num {
    let b = if t.bits == 128 {
        b
    } else {
        b & ((1u128 << t.bits) - 1)
    };
    let top = 1u128 << (t.bits - 1);
    if t.signed && b & top != 0 {
        let mag = if t.bits == 128 {
            b.wrapping_neg()
        } else {
            (1u128 << t.bits) - b
        };
        Num::new(true, mag)
    } else {
        Num::new(false, b)
    }
}

/// An integer type of M1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IntT {
    pub name: &'static str,
    pub signed: bool,
    pub bits: u32,
}

const fn int(name: &'static str, signed: bool, bits: u32) -> IntT {
    IntT { name, signed, bits }
}

pub const INTS: [IntT; 11] = [
    int("u8", false, 8),
    int("u16", false, 16),
    int("u32", false, 32),
    int("u64", false, 64),
    int("u128", false, 128),
    int("usize", false, 64),
    int("i8", true, 8),
    int("i16", true, 16),
    int("i32", true, 32),
    int("i64", true, 64),
    int("i128", true, 128),
];

const U8: IntT = INTS[0];
const U64: IntT = INTS[3];
const USIZE: IntT = INTS[5];
/// The type of an expression of literals alone.
const I64: IntT = INTS[9];

impl IntT {
    pub fn named(name: &str) -> Option<IntT> {
        INTS.iter().copied().find(|t| t.name == name)
    }

    pub fn min(self) -> Num {
        if self.signed {
            Num::new(true, 1u128 << (self.bits - 1))
        } else {
            Num::ZERO
        }
    }

    pub fn max(self) -> Num {
        Num::new(
            false,
            match (self.signed, self.bits) {
                (true, b) => (1u128 << (b - 1)) - 1,
                (false, 128) => u128::MAX,
                (false, b) => (1u128 << b) - 1,
            },
        )
    }

    fn range(self) -> R {
        R {
            lo: self.min(),
            hi: self.max(),
        }
    }

    /// Whether every value of `o` is one of this type.
    fn holds(self, o: IntT) -> bool {
        self.min() <= o.min() && o.max() <= self.max()
    }
}

/// A type of M1, or a struct or an enum the program declares.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Ty {
    Int(IntT),
    Bool,
    Array(u32, Box<Ty>),
    Struct(String),
    Enum(String),
}

impl fmt::Display for Ty {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Ty::Int(t) => write!(f, "{}", t.name),
            Ty::Bool => write!(f, "bool"),
            Ty::Array(n, e) => write!(f, "[{}]{}", n, e),
            Ty::Struct(name) | Ty::Enum(name) => write!(f, "{}", name),
        }
    }
}

/// The value of an integer literal as the generator writes one: decimal, `0x` or `0b`, with
/// `_` between digits and a type's suffix or none.
fn literal_value(text: &str) -> Option<Num> {
    let digits = match text.rsplit_once('_') {
        Some((digits, suffix)) if INTS.iter().any(|t| t.name == suffix) => digits,
        _ => text,
    };
    let digits = digits.replace('_', "");
    let mag = if let Some(hex) = digits.strip_prefix("0x") {
        u128::from_str_radix(hex, 16).ok()?
    } else if let Some(bin) = digits.strip_prefix("0b") {
        u128::from_str_radix(bin, 2).ok()?
    } else {
        digits.parse().ok()?
    };
    Some(Num::new(false, mag))
}

/// Whether `e` reads a name a pattern binds, which the generator calls `q` and a number.
fn reads_pattern(e: &E) -> bool {
    names(e, &|n| {
        n.strip_prefix('q')
            .is_some_and(|k| !k.is_empty() && k.chars().all(|c| c.is_ascii_digit()))
    })
}

/// The suffix a compared literal of value `n` beside an operand of class `other` is written
/// with: none when `n` lies in the type it takes from `other` (`core-calculus.md`, item 5),
/// and otherwise that of the smallest type that holds it, as the checker's fix of an equality
/// writes it, so that the literal is compared exactly rather than rejected (`E0233`). Beside
/// integers no standard type holds, which give a literal no type, it is compared exactly as it is.
fn suffix_beside(n: Num, other: Cls) -> Option<IntT> {
    if Gen::taken(other).is_none_or(|t| t.range().holds(n)) {
        return None;
    }
    BY_SIZE.iter().copied().find(|t| t.range().holds(n))
}

/// The comparison `b op a` is the same as `a op' b`: `op'` is `op` turned round.
fn turned(op: Op) -> Op {
    match op {
        Op::Lt => Op::Gt,
        Op::Le => Op::Ge,
        Op::Gt => Op::Lt,
        Op::Ge => Op::Le,
        other => other,
    }
}

/// Whether `e` passes a place whose root is the binding `name` as a `mut` argument, which
/// assigns it.
fn passes_mut(e: &E, name: &str) -> bool {
    let sub = |x: &E| passes_mut(x, name);
    match e {
        E::Call(_, args) => args
            .iter()
            .any(|(is_mut, a)| (*is_mut && names(a, &|n| n == name)) || sub(a)),
        E::Lit(_) | E::Name(_) | E::Builtin(..) => false,
        E::Index(a, b) | E::Bin(_, a, b) => sub(a) || sub(b),
        E::Len(x)
        | E::Field(x, _)
        | E::Neg(x)
        | E::BitNot(x)
        | E::Not(x)
        | E::Repeat(x, _)
        | E::Bits(x, _) => sub(x),
        E::Construct(_, fields) | E::Variant(_, _, fields) => fields.iter().any(|(_, x)| sub(x)),
        E::If(c, a, b) => sub(c) || sub(a) || sub(b),
        E::Array(items) => items.iter().any(sub),
        E::Match(s, arms) => sub(s) || arms.iter().any(|(_, x)| sub(x)),
        E::Return(x) => sub(x),
        E::Leave(_) => false,
    }
}

/// Whether `e` reads a name that `is` holds of.
fn names(e: &E, is: &dyn Fn(&str) -> bool) -> bool {
    let sub = |x: &E| names(x, is);
    match e {
        E::Name(n) => is(n),
        E::Lit(_) | E::Builtin(..) => false,
        E::Index(a, b) | E::Bin(_, a, b) => sub(a) || sub(b),
        E::Len(x)
        | E::Field(x, _)
        | E::Neg(x)
        | E::BitNot(x)
        | E::Not(x)
        | E::Repeat(x, _)
        | E::Bits(x, _) => sub(x),
        E::Construct(_, fields) | E::Variant(_, _, fields) => fields.iter().any(|(_, x)| sub(x)),
        E::Call(_, args) => args.iter().any(|(_, x)| sub(x)),
        E::If(c, a, b) => sub(c) || sub(a) || sub(b),
        E::Array(items) => items.iter().any(sub),
        E::Match(s, arms) => sub(s) || arms.iter().any(|(_, x)| sub(x)),
        E::Return(x) => sub(x),
        E::Leave(_) => false,
    }
}

/// The integer `e` is, when it is a literal or one negated.
fn constant(e: &E) -> Option<Num> {
    match e {
        E::Lit(text) => literal_value(text),
        E::Neg(x) => match &**x {
            E::Lit(text) => literal_value(text).map(Num::negated),
            _ => None,
        },
        _ => None,
    }
}

/// The range of the integers a value of type `ty` holds, an integer's own or those of an
/// array's elements, through the arrays nested in it; none when it holds no integers.
fn leaf_range(ty: &Ty) -> Option<R> {
    match ty {
        Ty::Int(t) => Some(t.range()),
        Ty::Array(_, inner) => leaf_range(inner),
        Ty::Bool | Ty::Struct(_) | Ty::Enum(_) => None,
    }
}

/// Whether a value of type `from` flows into a place of type `into`: integers into integers,
/// narrowed, arrays of the same lengths element by element, and a struct into itself.
fn flows(from: &Ty, into: &Ty) -> bool {
    match (from, into) {
        (Ty::Int(_), Ty::Int(_)) | (Ty::Bool, Ty::Bool) => true,
        (Ty::Array(n, a), Ty::Array(m, b)) => n == m && flows(a, b),
        (Ty::Struct(a), Ty::Struct(b)) | (Ty::Enum(a), Ty::Enum(b)) => a == b,
        _ => false,
    }
}

/// A struct the program declares.
#[derive(Clone, Debug)]
struct GStruct {
    name: String,
    fields: Vec<GField>,
}

#[derive(Clone, Debug)]
struct GField {
    name: String,
    ty: Ty,
    /// A refinement with literal bounds, in a `Refined` program: of an integer field, or of
    /// each element of an array of integers.
    refine: Option<R>,
    /// Whether the refinement is written with an exclusive end, `lo..hi + 1`.
    exclusive: bool,
    is_pub: bool,
}

/// An enum the program declares: its variants, each with its payload's fields, none for a
/// variant that holds nothing.
#[derive(Clone, Debug)]
struct GEnum {
    name: String,
    variants: Vec<(String, Vec<GField>)>,
}

/// A pattern of a `match` arm, before its bindings are known to be read: a variant, each field
/// with its type and refinement and whether the arm binds it to a name, an integer literal,
/// which has no suffix (`E0221`), a `bool`, or `_`.
#[derive(Clone, Debug)]
enum Pat {
    Variant(String, String, Vec<(GField, bool)>),
    Int(Num),
    Bool(bool),
    Wild,
}

/// A step of a place from its root binding: an index into an array of a length, or a field.
#[derive(Clone, Debug)]
enum PStep {
    Index(u32),
    Field(String),
}

/// A binary operator, by its precedence (`grammar.md`, item 7).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    Or,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    BitOr,
    BitXor,
    BitAnd,
    Shl,
    Shr,
    Add,
    Sub,
    Mul,
    Div,
    Rem,
}

impl Op {
    fn text(self) -> &'static str {
        match self {
            Op::Or => "or",
            Op::And => "and",
            Op::Eq => "==",
            Op::Ne => "!=",
            Op::Lt => "<",
            Op::Le => "<=",
            Op::Gt => ">",
            Op::Ge => ">=",
            Op::BitOr => "|",
            Op::BitXor => "^",
            Op::BitAnd => "&",
            Op::Shl => "<<",
            Op::Shr => ">>",
            Op::Add => "+",
            Op::Sub => "-",
            Op::Mul => "*",
            Op::Div => "/",
            Op::Rem => "%",
        }
    }

    fn level(self) -> u8 {
        match self {
            Op::Or => 1,
            Op::And => 2,
            Op::Eq | Op::Ne | Op::Lt | Op::Le | Op::Gt | Op::Ge => 4,
            Op::BitOr => 5,
            Op::BitXor => 6,
            Op::BitAnd => 7,
            Op::Shl | Op::Shr => 8,
            Op::Add | Op::Sub => 9,
            Op::Mul | Op::Div | Op::Rem => 10,
        }
    }
}

const NOT: u8 = 3;
const COMPARISON: u8 = 4;
const UNARY: u8 = 11;
const POSTFIX: u8 = 12;
const PRIMARY: u8 = 13;

/// An expression, printed with as few parentheses as the grammar's precedence allows.
#[derive(Clone, Debug)]
enum E {
    Lit(String),
    Name(String),
    Index(Box<E>, Box<E>),
    Len(Box<E>),
    /// A struct's field.
    Field(Box<E>, String),
    /// A struct built with its fields, in the order of its declaration.
    Construct(String, Vec<(String, E)>),
    /// A variant of an enum built, `Name.A` or `Name.B(field: value, ...)`.
    Variant(String, String, Vec<(String, E)>),
    /// A `match` that gives a value: its scrutinee, and each arm's pattern and value.
    Match(Box<E>, Vec<(String, E)>),
    Call(String, Vec<(bool, E)>),
    Neg(Box<E>),
    BitNot(Box<E>),
    Not(Box<E>),
    Bin(Op, Box<E>, Box<E>),
    If(Box<E>, Box<E>, Box<E>),
    Array(Vec<E>),
    Repeat(Box<E>, u32),
    Builtin(&'static str, String),
    /// `return` with a value, as a branch of an `if` or an arm of a `match` in a function's
    /// expression body: the branch leaves the function.
    Return(Box<E>),
    /// `break` or `continue`, as a branch of an `if` inside a loop: the branch leaves the round.
    Leave(&'static str),
    /// A bit operation of literals alone (`Gen::literal_bits`), with the type it was written in,
    /// which the generator believes its literals take there. It prints as its expression,
    /// between marks the module's text is stripped of (`unmarked`), so that the span and type of
    /// each are known (`Program::bits`) for the check of what the checker gives them
    /// (`literals_as_written`).
    Bits(Box<E>, IntT),
}

/// The marks around a bit operation of literals alone in an expression's text (`E::Bits`): before
/// it, the name of the type it was written in, then its text, then the end. Characters of
/// Unicode's private use area, which no generated program holds otherwise.
const MARK_OPEN: char = '\u{E000}';
const MARK_TYPE: char = '\u{E001}';
const MARK_CLOSE: char = '\u{E002}';

/// `text` stripped of its marks (`E::Bits`), and the span in the stripped text of each marked bit
/// operation of literals alone, with the name of the type it was written in.
fn unmarked(text: &str) -> (String, Vec<(Range<usize>, String)>) {
    let mut out = String::with_capacity(text.len());
    let mut open: Vec<(usize, String)> = Vec::new();
    let mut spans = Vec::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            MARK_OPEN => {
                let name: String = chars.by_ref().take_while(|&c| c != MARK_TYPE).collect();
                open.push((out.len(), name));
            }
            MARK_CLOSE => {
                if let Some((start, name)) = open.pop() {
                    spans.push((start..out.len(), name));
                }
            }
            c => out.push(c),
        }
    }
    (out, spans)
}

impl E {
    fn bin(op: Op, a: E, b: E) -> E {
        E::Bin(op, Box::new(a), Box::new(b))
    }

    fn name(n: &str) -> E {
        E::Name(n.to_string())
    }

    fn num(n: Num) -> E {
        let lit = E::Lit(n.mag.to_string());
        if n.neg {
            E::Neg(Box::new(lit))
        } else {
            lit
        }
    }

    fn level(&self) -> u8 {
        match self {
            E::If(..) | E::Match(..) | E::Return(_) => 0,
            E::Bin(op, ..) => op.level(),
            E::Not(_) => NOT,
            E::Neg(_) | E::BitNot(_) => UNARY,
            E::Bits(x, _) => x.level(),
            E::Index(..) | E::Len(_) | E::Field(..) => POSTFIX,
            _ => PRIMARY,
        }
    }

    fn print(&self, min: u8, out: &mut String) {
        if self.level() < min {
            out.push('(');
            self.print(0, out);
            out.push(')');
            return;
        }
        match self {
            E::Lit(s) | E::Name(s) => out.push_str(s),
            E::Index(b, i) => {
                b.print(POSTFIX, out);
                out.push('[');
                i.print(0, out);
                out.push(']');
            }
            E::Len(b) => {
                b.print(POSTFIX, out);
                out.push_str(".len");
            }
            E::Field(b, name) => {
                b.print(POSTFIX, out);
                out.push('.');
                out.push_str(name);
            }
            E::Construct(name, fields) => {
                out.push_str(name);
                out.push('(');
                for (k, (f, v)) in fields.iter().enumerate() {
                    if k > 0 {
                        out.push_str(", ");
                    }
                    out.push_str(f);
                    out.push_str(": ");
                    v.print(0, out);
                }
                out.push(')');
            }
            E::Variant(name, variant, fields) => {
                out.push_str(name);
                out.push('.');
                out.push_str(variant);
                if !fields.is_empty() {
                    out.push('(');
                    for (k, (f, v)) in fields.iter().enumerate() {
                        if k > 0 {
                            out.push_str(", ");
                        }
                        out.push_str(f);
                        out.push_str(": ");
                        v.print(0, out);
                    }
                    out.push(')');
                }
            }
            // One arm per line: inside the braces a newline ends an arm, wherever it stands.
            E::Match(s, arms) => {
                out.push_str("match ");
                s.print(1, out);
                out.push_str(" {");
                for (p, v) in arms {
                    out.push_str("\n  ");
                    out.push_str(p);
                    out.push_str(" => ");
                    // An arm holds an expression or a block, and `return` is a statement.
                    if let E::Return(_) = v {
                        out.push_str("{ ");
                        v.print(0, out);
                        out.push_str(" }");
                    } else {
                        v.print(0, out);
                    }
                }
                out.push_str("\n}");
            }
            E::Call(f, args) => {
                out.push_str(f);
                out.push('(');
                for (k, (is_mut, a)) in args.iter().enumerate() {
                    if k > 0 {
                        out.push_str(", ");
                    }
                    if *is_mut {
                        out.push_str("mut ");
                    }
                    a.print(0, out);
                }
                out.push(')');
            }
            E::Neg(x) | E::BitNot(x) => {
                out.push(if matches!(self, E::Neg(_)) { '-' } else { '~' });
                // `- -x` would read as one token to a reader, if not to the lexer.
                let min = match x.bare() {
                    E::Neg(_) | E::BitNot(_) => PRIMARY,
                    _ => UNARY,
                };
                x.print(min, out);
            }
            // Inside any parentheses its level put around it, as the parser's span of it is.
            E::Bits(x, t) => {
                out.push(MARK_OPEN);
                out.push_str(t.name);
                out.push(MARK_TYPE);
                x.print(min, out);
                out.push(MARK_CLOSE);
            }
            E::Not(x) => {
                out.push_str("not ");
                x.print(NOT, out);
            }
            E::Bin(op, a, b) => {
                let l = op.level();
                let (left, right) = if l == COMPARISON {
                    (l + 1, l + 1)
                } else {
                    (l, l + 1)
                };
                a.print(left, out);
                out.push(' ');
                out.push_str(op.text());
                out.push(' ');
                b.print(right, out);
            }
            E::If(c, a, b) => {
                out.push_str("if ");
                c.print(1, out);
                out.push_str(" { ");
                a.print(0, out);
                out.push_str(" } else { ");
                b.print(0, out);
                out.push_str(" }");
            }
            E::Array(items) => {
                out.push('[');
                for (k, e) in items.iter().enumerate() {
                    if k > 0 {
                        out.push_str(", ");
                    }
                    e.print(0, out);
                }
                out.push(']');
            }
            E::Repeat(v, n) => {
                out.push('[');
                v.print(0, out);
                out.push_str(&format!("; {}]", n));
            }
            E::Builtin(f, reason) => out.push_str(&format!("{}(\"{}\")", f, reason)),
            E::Return(v) => {
                out.push_str("return ");
                v.print(0, out);
            }
            E::Leave(keyword) => out.push_str(keyword),
        }
    }

    /// Its text, as a program holds it.
    fn text(&self) -> String {
        unmarked(&self.marked()).0
    }

    /// Its text with the marks of its bit operations of literals alone (`E::Bits`), which the
    /// module's text is stripped of once their spans are read.
    fn marked(&self) -> String {
        let mut s = String::new();
        self.print(0, &mut s);
        s
    }

    /// The expression a wrapper of the generator's own stands for: itself but for `E::Bits`.
    fn bare(&self) -> &E {
        match self {
            E::Bits(x, _) => x.bare(),
            other => other,
        }
    }

    /// Its text where a statement's header holds it, before the `{` of a block: the condition
    /// of an `if`, a `while` or a `guard`, and what a `match` reads. An `if` or a `match` there
    /// stands in parentheses, as it does as an operand (`E0115`).
    /// Its text where a statement's header holds it, with its marks ([`E::marked`]).
    fn header_marked(&self) -> String {
        let mut s = String::new();
        self.print(1, &mut s);
        s
    }
}

/// What the operands of an integer expression have in common, which decides its type
/// (`core-calculus.md` item 5): one integer type, literals alone, or several types, with the
/// smallest standard type that holds them all, if there is one, as the checker keeps it
/// (`types.rs`, `Int`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Cls {
    One(IntT),
    Lit,
    Mixed(Option<IntT>),
}

/// The standard types from the smallest: the order in which the checker looks for the type
/// that holds two others.
const BY_SIZE: [IntT; 11] = [
    INTS[0], INTS[6], INTS[1], INTS[7], INTS[2], INTS[8], INTS[3], INTS[5], INTS[9], INTS[4],
    INTS[10],
];

impl Cls {
    fn join(self, o: Cls) -> Cls {
        match (self, o) {
            (Cls::Lit, x) | (x, Cls::Lit) => x,
            (Cls::One(a), Cls::One(b)) if a == b => Cls::One(a),
            (a, b) => Cls::Mixed(a.holder().zip(b.holder()).and_then(|(a, b)| {
                if a.holds(b) {
                    Some(a)
                } else if b.holds(a) {
                    Some(b)
                } else {
                    BY_SIZE.iter().copied().find(|t| t.holds(a) && t.holds(b))
                }
            })),
        }
    }

    /// The smallest standard type that holds this class's values, if there is one.
    fn holder(self) -> Option<IntT> {
        match self {
            Cls::Lit => Some(I64),
            Cls::One(t) => Some(t),
            Cls::Mixed(t) => t,
        }
    }

    /// The 128-bit type that makes an operation on this operand checked at the operator: its
    /// one type, or the type that holds its several.
    fn wide(self) -> Option<IntT> {
        match self {
            Cls::One(t) | Cls::Mixed(Some(t)) if t.bits == 128 => Some(t),
            _ => None,
        }
    }

    /// Whether arithmetic may join an operand of this class and one of `o`: not one taken as
    /// `i128` and one taken as `u128`, which no type holds and `E0222` rejects
    /// (`core-calculus.md`, item 4). Every place that writes arithmetic of two operands whose
    /// types it did not choose together asks this: an expression of a body, a compound assignment,
    /// whose place counts as its type, a clause and a guard.
    fn adds_to(self, o: Cls) -> bool {
        self.wide().zip(o.wide()).is_none_or(|(a, b)| a == b)
    }
}

/// An integer expression, with its operands' type and its static range.
#[derive(Clone, Debug)]
struct G {
    e: E,
    cls: Cls,
    r: R,
    /// Its value, when it reads no binding and the generator can tell it.
    k: Option<Num>,
    /// The type its bit operations of literals alone were written in ([`Gen::literal_bits`]),
    /// while the expression around them may still give their literals another
    /// (`core-calculus.md`, item 5): a literal takes the type of the smallest expression around
    /// it that has one, which arithmetic and unary `-` carry up to the operands they join, and a
    /// bit operation, a shift or `~` of a typed operand ends. None when it has none open.
    lit: Option<IntT>,
}

/// What an integer expression must be: any integer, or one whose operands all have one type,
/// as a bit operation's, a shift's left operand and `~`'s need.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Want {
    Any,
    Exact(IntT),
}

/// How much of M1 a program uses (see the module's documentation).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Plain,
    Guarded,
    Refined,
}

impl Mode {
    pub const ALL: [Mode; 3] = [Mode::Plain, Mode::Guarded, Mode::Refined];

    /// The mode of the program a seed generates: the three in turn.
    pub fn of(seed: u64) -> Mode {
        Mode::ALL[(seed % 3) as usize]
    }
}

/// A generated program.
#[derive(Clone, Debug)]
pub struct Program {
    pub seed: u64,
    pub mode: Mode,
    pub text: String,
    /// Each function's name, with where its text lies in `text` and what it is.
    pub functions: Vec<(String, Range<usize>, Written)>,
    /// Each bit operation of literals alone the generator wrote (`E::Bits`), with where it lies
    /// in `text` and the type it was written in (`literals_as_written`).
    pub bits: Vec<(Range<usize>, IntT)>,
    /// The functions generated to have a fact proven that relates two values ([`Gen::relates`]),
    /// by their index in `functions`: each holds at most the variables Tier 1 relates, or is
    /// generated again ([`checked`]).
    pub relating: Vec<usize>,
}

/// What a function of a generated program is ([`Program::functions`]), which decides whether it
/// is generated again and whether [`Regenerated`] counts it among the functions written, the
/// share every bar of generating again is taken of. Each is recorded where the function is
/// written ([`Gen::module`]), so the count is of the program, not of a record beside it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Written {
    /// One of the program's own functions, `f` and its place, which come first: generated again
    /// where refused, and counted.
    Own,
    /// The function whose arrays meet in one shape (`meeting_arrays`), from a source of its own:
    /// never generated again, and not counted.
    Meeting,
    /// The function of values that leave in an operand (`leaving_values`), or the one of operands
    /// of no type (`leaving_operands`), each from a source of its own: never generated again, and
    /// not counted.
    Leaving,
    /// The function of a refinement beside operands whose exact results are wide
    /// (`refined_ranges`), from a source of its own: never generated again, and not counted.
    Ranged,
    /// A function of the recursion the stack budget ends (`deep_recursion`), from a source of its
    /// own: never generated again, and not counted.
    Deep,
    /// One of the two routed functions a refined program ends with ([`routed_name`]): generated
    /// again where refused, and counted.
    Routed,
    /// A function a loop's conjunct calls, `pin` and its place: never generated again, and not
    /// counted.
    Helper,
}

impl Program {
    /// How many of its functions are `kind`.
    pub fn count_of(&self, kind: Written) -> usize {
        self.functions.iter().filter(|(_, _, k)| *k == kind).count()
    }
}

/// The program `seed` generates, the same on every platform.
pub fn program(seed: u64) -> Program {
    generated(seed, &[])
}

/// The program of `seed` whose function `k` has the body of its attempt `attempts[k]`, the
/// first one where none is given: every attempt keeps the function's signature.
pub fn generated(seed: u64, attempts: &[u32]) -> Program {
    let mode = Mode::of(seed);
    let mut g = Gen::new(seed, mode);
    g.attempts = attempts.to_vec();
    let (text, functions, bits) = g.module();
    Program {
        seed,
        mode,
        text,
        functions,
        bits,
        relating: g.relating,
    }
}

/// The random source of function `index` of the program of `seed`: `part` 0 for its signature,
/// which every attempt shares, and `1 + attempt` for its body.
fn stream(seed: u64, index: usize, part: u64) -> Rng {
    let mut r = Rng::new(seed ^ 0xD6E8_FEB8_6659_FD93_u64.wrapping_mul(index as u64 + 1));
    r.0 ^= part.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    r.next();
    r
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Val,
    Var,
    Param,
    MutParam,
    /// A loop's counter, which only the loop's first statement changes.
    Counter,
    /// A name a `match` pattern binds to a field of a variant's payload, which nothing changes.
    Pattern,
}

#[derive(Clone, Debug)]
struct Binding {
    name: String,
    ty: Ty,
    kind: Kind,
    /// A refinement with literal bounds, which is the range Tier 1 and `E0222` take for it.
    range: Option<R>,
    /// What a run can know of an integer's value where generation stands, as Tier 1 follows
    /// it: its initializer's range, an assignment's, and what a `guard` or a loop leaves of
    /// it. None for no more than its type and refinement say. Only what a narrowing may take and
    /// whether a condition holds read it ([`Gen::fact`], [`Gen::truth`]): nothing that must be
    /// proven rests on it.
    known: Option<R>,
    /// The refinement of its elements, with literal bounds, when a pattern binds it to a field
    /// that is an array of refined integers: a `match` on one of its elements covers that
    /// range (`core-calculus.md`, item 14).
    elements: Option<R>,
    read: bool,
    assigned: bool,
}

/// A refinement bound of a parameter.
#[derive(Clone, Debug)]
enum Bnd {
    Lit(Num),
    Name(usize),
    Len(usize),
}

#[derive(Clone, Debug)]
struct Refine {
    lo: Bnd,
    hi: Bnd,
    inclusive: bool,
}

#[derive(Clone, Debug)]
struct Param {
    name: String,
    is_mut: bool,
    ty: Ty,
    refine: Option<Refine>,
}

impl Param {
    /// The values the calls from outside pass it (`calls`): those of its integer type, or of its
    /// refinement when both bounds are literals; none for one of another type or refined by
    /// another parameter, whose values the generator does not know. These are the values a
    /// routed function's clauses see, since it writes no `requires` of the fragment before them
    /// and no other function calls it (`Gen::function`).
    fn domain(&self) -> Option<R> {
        match (&self.ty, &self.refine) {
            (Ty::Int(t), None) => Some(t.range()),
            (Ty::Int(_), Some(_)) => self.literal_range(),
            _ => None,
        }
    }

    /// The range its refinement gives it when both bounds are literals.
    fn literal_range(&self) -> Option<R> {
        let r = self.refine.as_ref()?;
        match (&r.lo, &r.hi) {
            (Bnd::Lit(lo), Bnd::Lit(hi)) => Some(R {
                lo: *lo,
                hi: if r.inclusive {
                    *hi
                } else {
                    hi.sub(Num::small(1))?
                },
            }),
            _ => None,
        }
    }
}

/// What a function is to the routing of its clauses outside the Tier-1 fragment (`Gen::function`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role {
    /// One of a program's own functions, which routes none.
    Own,
    /// The routed function the program calls, private: the routed function called from outside
    /// calls it, passing its own parameters through, so that a callee's routed clauses meet
    /// Tier 1's call sites, MIR's checks at a call site and a trap passed back to the caller.
    Called,
    /// The routed function called from outside, public, which ends a refined program and calls
    /// the one the program calls.
    Entry,
}

/// The routed function the program calls, as the routed function called from outside calls it
/// (`Role::Called`): its name and the types of its parameters, each an integer.
#[derive(Clone, Debug)]
struct Callee {
    name: String,
    params: Vec<IntT>,
    /// Whether it gives a result, which the call discards.
    returns: bool,
    /// Whether its `requires` fails on a parameter's lowest value, which its caller then passes it.
    fails: bool,
}

/// Where a routed clause over a name splits (`Gen::holding`): an `if` at `k`, the name above it one
/// way and not above it the other; a `match`'s expression arm at `arm`, its block arm at every
/// other value; and the value it fails on, if any, which that way then says only the name is not.
#[derive(Clone, Copy, Debug)]
struct Split {
    k: Num,
    arm: Num,
    fails_on: Option<Num>,
}

impl Split {
    /// Across the values `r` a parameter is passed, `r.lo < r.hi`: the `if` at their middle, so that
    /// the call of every lowest value takes one way and the call of every highest the other, and
    /// random ones either (`function_calls`); the `match`'s arm at the lowest, which the first call
    /// passes; and with `fails`, failing on the lowest, the arm at the highest instead.
    fn across(r: R, fails: bool) -> Split {
        let half = r.hi.sub(r.lo).map_or(0, |s| s.mag / 2);
        let k = r.lo.add(Num::new(false, half)).unwrap_or(r.lo);
        Split {
            k,
            arm: if fails { r.hi } else { r.lo },
            fails_on: fails.then_some(r.lo),
        }
    }
}

/// A `requires` clause over parameters: `a op c`, `a op b`, `a + b <= c` or `a < b.len`.
#[derive(Clone, Debug)]
enum Req {
    /// `a op c`.
    Bound(usize, Op, Num),
    /// `a op b`.
    Order(usize, Op, usize),
    /// `a + b <= c`.
    Sum(usize, usize, Num),
    /// `a < b.len`.
    Below(usize, usize),
}

impl Sig {
    /// For each parameter, the parameters a `requires` or a refinement bound relates it to:
    /// `a op b`, `a + b <= c`, and a bound that names another parameter.
    fn related(&self) -> Vec<Vec<usize>> {
        let mut out = vec![Vec::new(); self.params.len()];
        let mut pair = |a: usize, b: usize| {
            out[a].push(b);
            out[b].push(a);
        };
        for r in &self.requires {
            match *r {
                Req::Order(a, _, b) | Req::Sum(a, b, _) => pair(a, b),
                Req::Bound(..) | Req::Below(..) => {}
            }
        }
        for (k, p) in self.params.iter().enumerate() {
            for b in p.refine.iter().flat_map(|r| [&r.lo, &r.hi]) {
                match b {
                    Bnd::Name(i) => pair(k, *i),
                    Bnd::Lit(_) | Bnd::Len(_) => {}
                }
            }
        }
        out
    }
}

/// A function's signature as its callers see it, with the work a call does at most.
#[derive(Clone, Debug)]
struct Sig {
    name: String,
    params: Vec<Param>,
    ret: Option<Ty>,
    /// The literal range of its result, from a refinement or `ensures`.
    ret_range: Option<R>,
    requires: Vec<Req>,
    cost: u64,
}

#[derive(Clone, Debug)]
enum S {
    /// A binding, with the type it states, or none when it takes its initializer's.
    Bind(usize, Option<String>, E),
    Assign(E, &'static str, E),
    Discard(E),
    Expr(E),
    If(E, Block, Option<Block>),
    /// A `match` statement: its scrutinee, and each arm's pattern and block.
    Match(E, Vec<(String, Block)>),
    While(E, Vec<String>, Block),
    Guard(E, Block),
    Return(Option<E>),
    Break,
    Continue,
}

impl S {
    /// Whether control never goes past it.
    fn leaves(&self) -> bool {
        matches!(
            self,
            S::Return(_) | S::Break | S::Continue | S::Expr(E::Builtin(..))
        )
    }
}

#[derive(Clone, Debug, Default)]
struct Block {
    stmts: Vec<S>,
    tail: Option<E>,
}

/// A function's body: `= expression` or a block.
enum Body {
    Expr(E),
    Block(Block),
}

/// The most work, in statements run, one call of a generated function may do.
const COST_BUDGET: u64 = 4_000;

/// How often, in percent, a loop gets a conjunct or a guard that is no candidate
/// ([`Gen::no_candidate`]).
const NO_CANDIDATE_CHANCE: u64 = 25;

/// The conditions to `guard` before the statement being generated, and what the calls and
/// assignments generated so far in it change. Operands and arguments are evaluated left to
/// right (`core-calculus.md`, item 10), and the generator writes a statement's expressions in
/// that order, so an operand generated now reads what those calls left: a `guard` written
/// before the statement states the value before them, and states nothing of what the operand
/// reads. A condition is added only through [`Hoisted::state`] and [`Hoisted::state_at`],
/// which refuse such a one, and [`Hoisted::own`], a `guard` statement's own condition; the
/// fields are private to this module, so no route of the generator adds one otherwise.
/// [`Hoisted::state_at`] refuses a condition that reads a binding none of the operands it is
/// given reads, so an operand left out of them fails closed.
///
/// Held by review only: that every write of a binding in a statement whose conditions are
/// hoisted is recorded by [`Hoisted::change`], as a call's `mut` arguments
/// ([`Gen::arguments`]) and an assignment ([`Gen::assign`]) are. The generator's other
/// writes are statements of their own, written where nothing is pending: a loop's step, the
/// first statements of a block a loop with no candidate holds, the compound of a binding
/// declared for it, and an array of no type assigned to a place, whose value leaves.
mod hoisted {
    use super::{names, Binding, Gen, E};

    /// A point of the statement being generated: the calls evaluated before it. Only
    /// [`Hoisted::now`] makes one.
    #[derive(Clone, Copy)]
    pub(super) struct Pos(usize);

    pub(super) struct Hoisted {
        conds: Vec<E>,
        /// The bindings the calls and assignments generated so far in the statement change,
        /// in the order they are evaluated.
        changed: Vec<usize>,
    }

    impl Hoisted {
        pub(super) fn new() -> Hoisted {
            Hoisted {
                conds: Vec::new(),
                changed: Vec::new(),
            }
        }

        /// The point the generator is at: what it generates now is evaluated after every call
        /// generated so far.
        pub(super) fn now(&self) -> Pos {
            Pos(self.changed.len())
        }

        /// Adds `c`, a condition of an operand generated now. Whether it was added: where it
        /// was not, the caller writes what needs no `guard` instead.
        #[must_use]
        pub(super) fn state(&mut self, c: E, binds: &[Binding]) -> bool {
            let names = self.names(self.changed.len(), binds);
            if Gen::reads_any(&c, &names) {
                return false;
            }
            self.conds.push(c);
            true
        }

        /// Adds `c`, a condition over the operands `reads`, each generated at its point:
        /// refused where one of them reads a binding a call evaluated before it changes, and
        /// where `c` reads a binding none of them reads, whose point is not known.
        #[must_use]
        pub(super) fn state_at(&mut self, c: E, reads: &[(&E, Pos)], binds: &[Binding]) -> bool {
            let unlisted = |n: &str| !reads.iter().any(|&(e, _)| names(e, &|m| m == n));
            if names(&c, &unlisted) {
                return false;
            }
            for &(e, Pos(n)) in reads {
                if Gen::reads_any(e, &self.names(n, binds)) {
                    return false;
                }
            }
            self.conds.push(c);
            true
        }

        /// Adds the condition of a `guard` statement, which is the statement itself, written
        /// after every call it holds.
        pub(super) fn own(&mut self, c: E) {
            self.conds.push(c);
        }

        /// Records that what is evaluated from now on reads binding `id` changed.
        pub(super) fn change(&mut self, id: usize) {
            self.changed.push(id);
        }

        /// The bindings changed so far.
        pub(super) fn changed(&self) -> &[usize] {
            &self.changed
        }

        fn names(&self, n: usize, binds: &[Binding]) -> Vec<String> {
            self.changed[..n]
                .iter()
                .map(|&id| binds[id].name.clone())
                .collect()
        }

        pub(super) fn mark(&self) -> (usize, usize) {
            (self.conds.len(), self.changed.len())
        }

        pub(super) fn restore(&mut self, (conds, changed): (usize, usize)) {
            self.conds.truncate(conds);
            self.changed.truncate(changed);
        }

        /// The statements of a block come after the calls of the statement it stands in: what
        /// they changed, which the statement goes on with after the block.
        pub(super) fn enter(&mut self) -> Vec<usize> {
            std::mem::take(&mut self.changed)
        }

        pub(super) fn leave(&mut self, outer: Vec<usize>) {
            self.changed = outer;
        }

        /// The conditions, written before the statement, and the names of the bindings the
        /// statement changes; the next statement comes after all of it.
        pub(super) fn flush(&mut self, binds: &[Binding]) -> (Vec<E>, Vec<String>) {
            let names = self.names(self.changed.len(), binds);
            self.changed.clear();
            (std::mem::take(&mut self.conds), names)
        }
    }

    impl std::ops::Deref for Hoisted {
        type Target = [E];

        fn deref(&self) -> &[E] {
            &self.conds
        }
    }
}

use hoisted::{Hoisted, Pos};

/// What `Gen::mark` saves.
struct Mark {
    seen: Vec<(bool, bool)>,
    pending: (usize, usize),
    cost: u64,
    recursed: bool,
    doomed: bool,
}

struct Gen {
    rng: Rng,
    mode: Mode,
    /// The structs declared so far.
    structs: Vec<GStruct>,
    /// The enums declared so far.
    enums: Vec<GEnum>,
    /// The roots of the places a `match` reads, which nothing in any of its arms changes
    /// (`core-calculus.md`, item 14).
    frozen: Vec<usize>,
    /// Whether an integer expression being generated divides by a divisor known to be zero.
    zero_divisor: bool,
    /// Whether the statement being generated is known never to reach its end: it holds an
    /// operation written to trap, an index at its array's length, a zero divisor or a shift
    /// by its type's width, or a `guard` no value passes. Nothing after it in its block
    /// would ever run, so nothing is written there ([`Gen::block`]).
    doomed: bool,
    /// The program's seed, which with a function's index gives the function its random sources.
    seed: u64,
    /// Which attempt at its body each function takes, the first where none is given.
    attempts: Vec<u32>,
    /// The range of the integers each array literal being generated holds so far, the innermost
    /// last: those of the literals nested in one another are kept in one machine type together
    /// (`E0222`). A value that is no literal starts one of its own, which nothing reads.
    hulls: Vec<Option<R>>,
    sigs: Vec<Sig>,
    /// The function being generated, which may call itself once when it has a measure.
    current: Option<Sig>,
    /// The depth bound of the function's recursion, when it recurses.
    recursion: Option<u64>,
    /// Whether the function being generated is written to stay small ([`Gen::relates`]).
    small: bool,
    recursed: bool,
    binds: Vec<Binding>,
    scopes: Vec<Vec<usize>>,
    /// Bindings no expression may read now: the roots of a call's `mut` arguments.
    exclude: Vec<usize>,
    /// Conditions to `guard` before the statement being generated, and what the statement
    /// changes so far ([`Hoisted`]).
    pending: Hoisted,
    /// Index expressions that stay below a bound: loop counters inside their loops, and
    /// parameters a `requires` bounds.
    safe: Vec<(E, u128)>,
    loops: u32,
    mult: u64,
    cost: u64,
    no_calls: bool,
    /// How many conditions the expression being written stands in: inside one, no call passes a
    /// place `mut`, since a condition changes nothing (`core-calculus.md`, item 10).
    pure: u32,
    names: usize,
    /// The stream of the rules added to a function's body since the first, so that one leaves
    /// what every other rule writes as it was: each attempt at a body has its own.
    rules: Rng,
    /// The stream of the loop conjuncts and guards that are no candidates ([`Gen::no_candidate`]),
    /// apart from `rules`, so that the rules on it write what they wrote before.
    no_candidates: Rng,
    /// The stream of the right sides of compound assignments that mix a 128-bit type with the
    /// place's narrower one ([`Gen::mixed_side`]), apart from `rng`, so that every other
    /// program and statement is written as it was before the rule.
    mixed_sides: Rng,
    /// The stream of the checked operations of an operand beyond the type they are checked
    /// against ([`Gen::beyond_check`]), apart from `rng`, so that a body that holds none draws
    /// from `rng` as it did before the rule.
    beyond: Rng,
    /// The functions those conjuncts call, written after the module's own.
    helpers: Vec<String>,
    /// The bindings those conjuncts declare so far, which name each.
    helper_bindings: usize,
    /// Whether the function being generated routes its clauses outside the Tier-1 fragment, by
    /// `@checked` or `@prove`, so that its loops may write such an invariant and measure
    /// ([`Gen::holding`], [`Gen::measure`]).
    routed: bool,
    /// The functions generated so far that relate two values ([`Gen::relates`]), by their index
    /// among the program's functions.
    relating: Vec<usize>,
    /// The routed function the program calls, once it is written, for the routed function called
    /// from outside to call ([`Role::Called`]).
    callee: Option<Callee>,
}

impl Gen {
    fn new(seed: u64, mode: Mode) -> Gen {
        Gen {
            rng: Rng::new(seed),
            seed,
            attempts: Vec::new(),
            zero_divisor: false,
            doomed: false,
            mode,
            structs: Vec::new(),
            enums: Vec::new(),
            frozen: Vec::new(),
            hulls: Vec::new(),
            sigs: Vec::new(),
            current: None,
            recursion: None,
            small: false,
            recursed: false,
            binds: Vec::new(),
            scopes: Vec::new(),
            exclude: Vec::new(),
            pending: Hoisted::new(),
            safe: Vec::new(),
            loops: 0,
            mult: 1,
            cost: 0,
            no_calls: false,
            pure: 0,
            names: 0,
            rules: Rng::new(seed),
            no_candidates: Rng::new(seed),
            mixed_sides: Rng::new(seed),
            beyond: Rng::new(seed),
            helpers: Vec::new(),
            helper_bindings: 0,
            routed: false,
            relating: Vec::new(),
            callee: None,
        }
    }

    /// The module's text, each function's name and range, and each bit operation of literals
    /// alone with its range and the type it was written in (`Program::bits`).
    #[allow(clippy::type_complexity)]
    fn module(
        &mut self,
    ) -> (
        String,
        Vec<(String, Range<usize>, Written)>,
        Vec<(Range<usize>, IntT)>,
    ) {
        let mut out = String::from("module generated\n");
        // Structs and enums first, each holding only those declared before it, so none contains
        // itself.
        if self.rng.chance(70) {
            for _ in 0..1 + self.rng.below(4) as usize {
                let text = if self.rng.chance(45) {
                    self.enum_decl(self.enums.len())
                } else {
                    self.struct_decl(self.structs.len())
                };
                out.push('\n');
                out.push_str(&text);
            }
        }
        // What the module decides of its functions comes first: each function then has random
        // sources of its own, so that one can be generated again and leave the others as they
        // are.
        let count = 1 + self.rng.below(5) as usize;
        let public: Vec<bool> = (0..count)
            .map(|k| k + 1 == count || self.rng.chance(50))
            .collect();
        let mut functions = Vec::new();
        let mut bits = Vec::new();
        for (k, public) in public.into_iter().enumerate() {
            // A function's text holds the marks of its bit operations of literals alone, which
            // give each one's span here, and nothing else does (`E::Bits`).
            let (text, marked) = unmarked(&self.function(k, public, Role::Own));
            out.push('\n');
            let start = out.len();
            out.push_str(&text);
            functions.push((format!("f{}", k), start..out.len(), Written::Own));
            bits.extend(marked.into_iter().filter_map(|(at, name)| {
                Some((start + at.start..start + at.end, IntT::named(&name)?))
            }));
        }
        // Now and then arrays that meet in one shape, from a random source of its own too, before
        // the recursion, which ends a program, and named past its two functions
        // (`meeting_arrays`).
        let mut rng = stream(self.seed, count, 1);
        if rng.chance(MEETING_CHANCE) {
            let (name, text) = meeting_arrays(&mut rng, count + 2);
            out.push('\n');
            let start = out.len();
            out.push_str(&text);
            functions.push((name, start..out.len(), Written::Meeting));
        }
        // Now and then a recursion the stack budget ends, from a random source of its own, so
        // that the functions above stay as they are (`deep_recursion`).
        let mut rng = stream(self.seed, count, 0);
        if rng.chance(DEEP_CHANCE) {
            for (name, text) in deep_recursion(&mut rng, count) {
                out.push('\n');
                let start = out.len();
                out.push_str(&text);
                functions.push((name, start..out.len(), Written::Deep));
            }
        }
        // A refined program ends with two routed functions (`Gen::function`), written after every
        // function the program calls and from random sources of their own, so that every function
        // above stays as it is: the one the program calls, private, and the one called from outside,
        // public, which calls it. Each is named apart from the functions before it, whose names
        // follow their places.
        if self.mode == Mode::Refined {
            for role in [Role::Called, Role::Entry] {
                let k = functions.len();
                let (text, marked) = unmarked(&self.function(k, role == Role::Entry, role));
                out.push('\n');
                let start = out.len();
                out.push_str(&text);
                functions.push((routed_name(k), start..out.len(), Written::Routed));
                bits.extend(marked.into_iter().filter_map(|(at, name)| {
                    Some((start + at.start..start + at.end, IntT::named(&name)?))
                }));
            }
            self.callee = None;
        }
        // The functions the loops' conjuncts call, which no other function is generated with.
        for (k, text) in std::mem::take(&mut self.helpers).into_iter().enumerate() {
            out.push('\n');
            let start = out.len();
            out.push_str(&text);
            functions.push((format!("pin{}", k), start..out.len(), Written::Helper));
        }
        // Now and then values that leave in an operand, from a random source of its own too,
        // written last, so that every function before it stays as it is, and named past the
        // meeting arrays (`leaving_values`).
        let mut rng = stream(self.seed, count, 2);
        if rng.chance(LEAVING_CHANCE) {
            let (name, text) = leaving_values(&mut rng, count + 3);
            out.push('\n');
            let start = out.len();
            out.push_str(&text);
            functions.push((name, start..out.len(), Written::Leaving));
        }
        // And now and then operands of no type under the operators, from another source of its
        // own, written after them (`leaving_operands`).
        let mut rng = stream(self.seed, count, 3);
        if rng.chance(LEAVING_CHANCE) {
            let (name, text) = leaving_operands(&mut rng, count + 4);
            out.push('\n');
            let start = out.len();
            out.push_str(&text);
            functions.push((name, start..out.len(), Written::Leaving));
        }
        // And now and then, in a refined program, a refinement beside operands whose exact results
        // are wide, from another source of its own, written after them (`refined_ranges`).
        let mut rng = stream(self.seed, count, 4);
        if self.mode == Mode::Refined && rng.chance(RANGED_CHANCE) {
            let (name, text) = refined_ranges(&mut rng, count + 5);
            out.push('\n');
            let start = out.len();
            out.push_str(&text);
            functions.push((name, start..out.len(), Written::Ranged));
        }
        (out, functions, bits)
    }

    // ---------------------------------------------------------------- structs

    /// A struct of one to four fields, and its declaration's text.
    fn struct_decl(&mut self, k: usize) -> String {
        let name = format!("S{}", k);
        let mut fields = Vec::new();
        for j in 0..1 + self.rng.below(4) as usize {
            let f = self.field(format!("x{}", j));
            fields.push(f);
        }
        let mut out = String::new();
        if self.rng.chance(50) {
            out.push_str("pub ");
        }
        out.push_str(&format!("struct {} {{\n", name));
        for f in &fields {
            let p = if f.is_pub { "pub " } else { "" };
            out.push_str(&format!("  {}{}\n", p, field_text(f)));
        }
        out.push_str("}\n");
        self.structs.push(GStruct { name, fields });
        out
    }

    /// An enum of one to five variants, each holding nothing or a payload of one to three
    /// fields, and its declaration's text.
    fn enum_decl(&mut self, k: usize) -> String {
        let name = format!("E{}", k);
        let mut variants = Vec::new();
        for j in 0..1 + self.rng.below(5) as usize {
            let mut fields = Vec::new();
            if self.rng.chance(55) {
                for i in 0..1 + self.rng.below(3) as usize {
                    let mut f = self.field(format!("y{}", i));
                    f.is_pub = false;
                    fields.push(f);
                }
            }
            variants.push((format!("V{}", j), fields));
        }
        let mut out = String::new();
        if self.rng.chance(50) {
            out.push_str("pub ");
        }
        out.push_str(&format!("enum {} {{\n", name));
        for (v, fields) in &variants {
            if fields.is_empty() {
                out.push_str(&format!("  {}\n", v));
            } else {
                let payload: Vec<String> = fields.iter().map(field_text).collect();
                out.push_str(&format!("  {}({})\n", v, payload.join(", ")));
            }
        }
        out.push_str("}\n");
        self.enums.push(GEnum { name, variants });
        out
    }

    /// A field of a struct or of a payload: its type, and in a `Refined` program now and then a
    /// refinement of an integer, or of each element of an array of integers.
    fn field(&mut self, name: String) -> GField {
        let ty = self.field_ty();
        let int = match &ty {
            Ty::Int(t) => Some(*t),
            Ty::Array(_, e) => match **e {
                Ty::Int(t) => Some(t),
                _ => None,
            },
            _ => None,
        };
        let refine = match int {
            Some(t) if self.mode == Mode::Refined && self.rng.chance(40) => {
                let lo = self.value_in(R {
                    lo: t.min().max(Num::small(-50)),
                    hi: t.max().min(Num::small(50)),
                });
                let width = Num::new(false, u128::from(self.rng.below(100)));
                Some(R {
                    lo,
                    hi: lo.add(width).map_or(t.max(), |h| h.min(t.max())),
                })
            }
            _ => None,
        };
        // An exclusive end where one past the last value fits the type.
        let exclusive = match (int, refine) {
            (Some(t), Some(r)) => r.hi < t.max() && self.rng.chance(50),
            _ => false,
        };
        GField {
            name,
            ty,
            refine,
            exclusive,
            is_pub: self.rng.chance(30),
        }
    }

    /// A field's type: an integer, a `bool`, a small array, or a struct or an enum declared
    /// before.
    fn field_ty(&mut self) -> Ty {
        let structs = self.structs.len() as u64;
        let enums = self.enums.len() as u64;
        match self.rng.below(100) {
            0..=54 => Ty::Int(self.int_ty()),
            55..=66 => Ty::Bool,
            67..=79 => {
                let n = 1 + self.rng.below(4) as u32;
                let elem = if self.rng.chance(70) {
                    Ty::Int(self.int_ty())
                } else {
                    Ty::Bool
                };
                Ty::Array(n, Box::new(elem))
            }
            80..=84 if structs > 0 => {
                let k = self.rng.below(structs) as usize;
                let n = 1 + self.rng.below(3) as u32;
                Ty::Array(n, Box::new(Ty::Struct(self.structs[k].name.clone())))
            }
            85..=91 if enums > 0 => {
                let k = self.rng.below(enums) as usize;
                Ty::Enum(self.enums[k].name.clone())
            }
            _ if structs > 0 => {
                let k = self.rng.below(structs) as usize;
                Ty::Struct(self.structs[k].name.clone())
            }
            _ => Ty::Int(self.int_ty()),
        }
    }

    /// The variants of enum `name`, each with its payload's fields.
    fn variants_of(&self, name: &str) -> Vec<(String, Vec<GField>)> {
        self.enums
            .iter()
            .find(|e| e.name == name)
            .map_or_else(Vec::new, |e| e.variants.clone())
    }

    /// A variant of enum `name` built, its payload's values each landing in its field's type, a
    /// refined field's inside its refinement.
    fn variant(&mut self, name: &str, depth: u32) -> E {
        let variants = self.variants_of(name);
        let (v, fields) = self.rng.pick(&variants).clone();
        let mut values = Vec::new();
        for f in fields {
            let x = match (&f.ty, f.refine) {
                (Ty::Int(_), Some(r)) => self.refined_value(r),
                (Ty::Array(n, _), Some(r)) => self.refined_array(*n, r),
                (ty, _) => self.value(ty, depth + 1),
            };
            values.push((f.name, x));
        }
        E::Variant(name.to_string(), v, values)
    }

    /// A value of enum `name`: a binding's, a call's, a part of another value, or a new one.
    fn enum_value(&mut self, name: &str, depth: u32) -> E {
        let want = Ty::Enum(name.to_string());
        match self.rng.below(100) {
            0..=29 => match self.part(&|t: &Ty| *t == want, false) {
                Some((e, _)) => e,
                None => self.variant(name, depth),
            },
            30..=44 => match self.call(depth, |t| *t == want) {
                Some((e, _)) => e,
                None => self.variant(name, depth),
            },
            _ => self.variant(name, depth),
        }
    }

    // ---------------------------------------------------------------- `match`

    /// The patterns of a `match` on a value of `ty`, exhaustive and each one reached: every
    /// variant of an enum once, in some order, binding some of its payload's fields; `true` and
    /// `false`; or distinct literals of an integer's `range`, its type's or its refinement's,
    /// then `_` unless they cover it; an 8-bit type is covered whole `whole` times in a
    /// hundred. `None` for a type a `match` does not read.
    fn patterns(&mut self, ty: &Ty, range: Option<R>, whole: u64) -> Option<Vec<Pat>> {
        match ty {
            Ty::Enum(name) => {
                let mut variants = self.variants_of(name);
                if self.rng.chance(40) {
                    variants.reverse();
                }
                Some(
                    variants
                        .into_iter()
                        .map(|(v, fields)| {
                            let fields = fields
                                .into_iter()
                                .map(|f| (f, self.rng.chance(70)))
                                .collect();
                            Pat::Variant(name.clone(), v, fields)
                        })
                        .collect(),
                )
            }
            Ty::Bool => {
                let first = self.rng.chance(50);
                Some(vec![Pat::Bool(first), Pat::Bool(!first)])
            }
            Ty::Int(_) => {
                let r = range?;
                let span = r.hi.sub(r.lo).map_or(u128::MAX, |s| s.mag);
                // A small range covered by its literals alone, now and then, and an 8-bit type
                // too, which a scrutinee is narrowed into ([`match-scrutinee-narrowing`]).
                if (span < 4 && self.rng.chance(60))
                    || (span == 255 && !self.relates() && self.rng.chance(whole))
                {
                    let mut out = Vec::new();
                    let mut n = r.lo;
                    while n <= r.hi {
                        out.push(Pat::Int(n));
                        n = n.add(Num::small(1))?;
                    }
                    if self.rng.chance(30) {
                        out.reverse();
                    }
                    return Some(out);
                }
                let mut seen: Vec<Num> = Vec::new();
                for _ in 0..1 + self.rng.below(4) {
                    let n = match self.rng.below(10) {
                        0 => r.lo,
                        1 => r.hi,
                        _ => self.value_in(r),
                    };
                    if !seen.contains(&n) {
                        seen.push(n);
                    }
                }
                // `_` stands only where the literals leave a value for it (`E0230`).
                let covered = u128::try_from(seen.len()).is_ok_and(|n| n > span);
                let mut out: Vec<Pat> = seen.into_iter().map(Pat::Int).collect();
                if !covered {
                    out.push(Pat::Wild);
                }
                Some(out)
            }
            Ty::Array(..) | Ty::Struct(_) => None,
        }
    }

    /// A scrutinee of type `ty` and the range of integers its patterns take: a value of an enum
    /// or of `bool`, or an integer of one type, a refined binding's name now and then, whose
    /// refinement bounds the literals.
    fn scrutinee(&mut self, ty: &Ty, depth: u32) -> Option<(E, Option<R>)> {
        // Now and then what a call that changes a place gives, which the arms then read as the
        // call left it. A call's result has its type's range, refined or not. Not for a `bool`,
        // whose `match` decides as an `if` does and whose scrutinee changes nothing. 80 in a
        // hundred, as [`Gen::read_ty`] says why.
        if self.rng.chance(80) && *ty != Ty::Bool {
            if let Some((e, _)) = self.call_of(depth + 1, |t| t == ty, true) {
                let range = match ty {
                    Ty::Int(t) => Some(t.range()),
                    Ty::Bool | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) => None,
                };
                return Some((e, range));
            }
        }
        match ty {
            Ty::Enum(name) => Some((self.enum_value(name, depth + 1), None)),
            // A `match` on a `bool` decides as an `if` does, and its scrutinee changes nothing.
            Ty::Bool => Some((self.condition(depth + 1), None)),
            Ty::Int(t) => {
                // A binding whose refinement has literal bounds: the literals cover its range.
                let refined: Vec<usize> = self
                    .visible()
                    .into_iter()
                    .filter(|&id| {
                        matches!(self.binds[id].ty, Ty::Int(_)) && self.binds[id].range.is_some()
                    })
                    .collect();
                if !refined.is_empty() && self.rng.chance(50) {
                    let id = *self.rng.pick(&refined);
                    let r = self.binds[id].range?;
                    return Some((self.read(id), Some(r)));
                }
                // An arithmetic scrutinee is narrowed into its type, which Tier 1 must prove
                // ([`match-scrutinee-narrowing`]): one whose static range lies within the type,
                // or of a 128-bit type, checked at its operator; now and then an `if` of two
                // such; tried a few times, or a binding of the type read.
                if self.rng.chance(20) {
                    let m = self.mark();
                    let c = self.condition(depth + 1);
                    match (
                        self.int_scrutinee(*t, depth + 1),
                        self.int_scrutinee(*t, depth + 1),
                    ) {
                        (Some((a, ua)), Some((b, ub))) if ua == ub => {
                            let e = E::If(Box::new(c), Box::new(a), Box::new(b));
                            return Some((e, Some(ua.range())));
                        }
                        _ => self.restore(m),
                    }
                }
                if let Some((e, u)) = self.int_scrutinee(*t, depth + 1) {
                    let r = self.declared_range(&e).unwrap_or(u.range());
                    return Some((e, Some(r)));
                }
                let names: Vec<usize> = self
                    .visible()
                    .into_iter()
                    .filter(|&id| self.binds[id].ty == Ty::Int(*t))
                    .collect();
                if names.is_empty() {
                    return None;
                }
                let id = *self.rng.pick(&names);
                let e = self.read(id);
                let r = self.declared_range(&e).unwrap_or(t.range());
                Some((e, Some(r)))
            }
            Ty::Array(..) | Ty::Struct(_) => None,
        }
    }

    /// The refinement the checker reads `e` with, when `e` is a place that declares one with
    /// literal bounds: a binding's, a field's, or an element's of a field whose elements are
    /// refined. A `match` on such a place covers that range, not its type's
    /// (`core-calculus.md`, item 14).
    fn declared_range(&self, e: &E) -> Option<R> {
        let id = self.root(e)?;
        match e {
            E::Name(_) => self.binds[id].range,
            _ => self.place_refine(id, e),
        }
    }

    /// An integer expression of type `t`, or of literals alone, that a `match` can read: one
    /// whose static range lies within its type, or of a 128-bit type, which its operators check
    /// (`core-calculus.md`, item 4); and its type. Tried a few times.
    fn int_scrutinee(&mut self, t: IntT, depth: u32) -> Option<(E, IntT)> {
        for _ in 0..6 {
            let m = self.mark();
            self.zero_divisor = false;
            let g = self.int_expr(Want::Exact(t), depth);
            let u = match g.cls {
                Cls::One(u) if Self::closed(&g, false) => u,
                Cls::Lit if Self::closed(&g, false) => I64,
                Cls::One(_) | Cls::Lit | Cls::Mixed(_) => {
                    self.restore(m);
                    continue;
                }
            };
            let range = u.range();
            // A division by a divisor known to be zero always traps, and Tier 1 knows of its
            // quotient only that it is no larger than the dividend, of either sign: not that it
            // lies within the type, which a `match` needs proven.
            if (u.bits == 128 || (range.lo <= g.r.lo && g.r.hi <= range.hi)) && !self.zero_divisor {
                return Some((g.e, u));
            }
            self.restore(m);
        }
        None
    }

    /// The type a `match` reads: an enum when the program declares one, else a `bool` or an
    /// integer.
    fn read_ty(&mut self) -> Ty {
        // Now and then the type a function with a `mut` parameter gives, so that a call of it
        // can be what the `match` reads ([`Gen::scrutinee`]): 30 in a hundred, where 15 were
        // before Tier 1 refused an operation that always traps, whose functions written again
        // took most such `match`es with them.
        if self.rng.chance(30) {
            let given: Vec<Ty> = self
                .sigs
                .iter()
                .filter(|s| s.params.iter().any(|p| p.is_mut))
                .filter_map(|s| s.ret.clone())
                .filter(|t| matches!(t, Ty::Enum(_) | Ty::Bool | Ty::Int(_)))
                .collect();
            if !given.is_empty() {
                return self.rng.pick(&given).clone();
            }
        }
        let roll = self.rng.below(100);
        if !self.enums.is_empty() && roll < 55 {
            let k = self.rng.below(self.enums.len() as u64) as usize;
            return Ty::Enum(self.enums[k].name.clone());
        }
        if roll < 75 {
            Ty::Bool
        } else {
            Ty::Int(self.int_ty())
        }
    }

    /// The binding at the root of a place `e` names, if it is one.
    fn root(&self, e: &E) -> Option<usize> {
        match e {
            E::Name(n) => self
                .visible()
                .into_iter()
                .rev()
                .find(|&id| self.binds[id].name == *n),
            // An array's length is read from the array, which a `match` on it then freezes.
            E::Index(b, _) | E::Field(b, _) | E::Len(b) => self.root(b),
            _ => None,
        }
    }

    /// Declares the names pattern `p` binds, in the arm's scope, which the caller pushed: each
    /// a read-only binding of its field's type and refinement.
    fn bind_pattern(&mut self, p: &Pat) -> Vec<Option<usize>> {
        let Pat::Variant(_, _, fields) = p else {
            return Vec::new();
        };
        fields
            .iter()
            .map(|(f, binds)| {
                binds.then(|| {
                    let name = self.fresh("q");
                    let (range, elements) = match (&f.ty, f.refine) {
                        (Ty::Int(_), r) => (r, None),
                        (Ty::Array(_, inner), r) if matches!(**inner, Ty::Int(_)) => (None, r),
                        _ => (None, None),
                    };
                    let id = self.declare(name, f.ty.clone(), Kind::Pattern, range);
                    self.binds[id].elements = elements;
                    id
                })
            })
            .collect()
    }

    /// A pattern's text, once its arm is generated: a field whose binding nobody read is `_`.
    fn pattern_text(&self, p: &Pat, ids: &[Option<usize>]) -> String {
        match p {
            Pat::Variant(e, v, fields) => {
                if fields.is_empty() {
                    return format!("{}.{}", e, v);
                }
                let parts: Vec<String> = fields
                    .iter()
                    .zip(ids)
                    .map(|((f, _), id)| match id {
                        Some(id) if self.binds[*id].read => {
                            format!("{}: {}", f.name, self.binds[*id].name)
                        }
                        _ => format!("{}: _", f.name),
                    })
                    .collect();
                format!("{}.{}({})", e, v, parts.join(", "))
            }
            Pat::Int(n) => {
                if n.neg {
                    format!("-{}", n.mag)
                } else {
                    format!("{}", n.mag)
                }
            }
            Pat::Bool(b) => b.to_string(),
            Pat::Wild => String::from("_"),
        }
    }

    /// Whether `e` reads a name of `names`.
    fn reads_any(e: &E, names: &[String]) -> bool {
        let sub = |x: &E| Gen::reads_any(x, names);
        match e {
            E::Name(n) => names.contains(n),
            E::Lit(_) | E::Builtin(..) => false,
            E::Index(a, b) | E::Bin(_, a, b) => sub(a) || sub(b),
            E::Len(x)
            | E::Field(x, _)
            | E::Neg(x)
            | E::BitNot(x)
            | E::Not(x)
            | E::Repeat(x, _)
            | E::Bits(x, _) => sub(x),
            E::Construct(_, fields) | E::Variant(_, _, fields) => {
                fields.iter().any(|(_, x)| sub(x))
            }
            E::Call(_, args) => args.iter().any(|(_, x)| sub(x)),
            E::If(c, a, b) => sub(c) || sub(a) || sub(b),
            E::Array(items) => items.iter().any(sub),
            E::Match(s, arms) => sub(s) || arms.iter().any(|(_, x)| sub(x)),
            E::Return(x) => sub(x),
            E::Leave(_) => false,
        }
    }

    /// Makes, now and then, one branch of an `if` or one arm of a `match` in the expression
    /// body `e` leave the function by `return`, with a value of its result type `t`: an arm
    /// that binds no name, and another branch or arm still gives a value. Now and then every
    /// branch or arm leaves, and the `if` or `match` gives no value, wherever it stands: an
    /// operand, an argument, an element or the body itself (`core-calculus.md`, item 6).
    fn returns_in(&mut self, e: &mut E, t: &Ty) {
        match e {
            E::If(c, a, b) => {
                self.returns_in(c, t);
                // A branch that reads a pattern's binding stays: its pattern is written already,
                // and would bind a name nothing reads any more (`E0218`).
                let free = (!reads_pattern(a), !reads_pattern(b));
                if (free.0 || free.1) && self.rng.chance(25) {
                    let v = E::Return(Box::new(self.value(t, 1)));
                    if free.0 && free.1 && self.rng.chance(30) {
                        **a = v;
                        **b = E::Return(Box::new(self.value(t, 1)));
                    } else if free.0 && (!free.1 || self.rng.chance(50)) {
                        **a = v;
                    } else {
                        **b = v;
                    }
                    return;
                }
                self.returns_in(a, t);
                self.returns_in(b, t);
            }
            E::Match(s, arms) => {
                self.returns_in(s, t);
                let free: Vec<usize> = (0..arms.len())
                    .filter(|&k| binds_nothing(&arms[k].0) && !reads_pattern(&arms[k].1))
                    .collect();
                if arms.len() > 1 && !free.is_empty() && self.rng.chance(25) {
                    if free.len() == arms.len() && self.rng.chance(30) {
                        for arm in arms.iter_mut() {
                            arm.1 = E::Return(Box::new(self.value(t, 1)));
                        }
                    } else {
                        let k = *self.rng.pick(&free);
                        arms[k].1 = E::Return(Box::new(self.value(t, 1)));
                    }
                    return;
                }
                for (_, x) in arms.iter_mut() {
                    self.returns_in(x, t);
                }
            }
            E::Index(a, b) | E::Bin(_, a, b) => {
                self.returns_in(a, t);
                self.returns_in(b, t);
            }
            E::Len(x)
            | E::Field(x, _)
            | E::Neg(x)
            | E::BitNot(x)
            | E::Not(x)
            | E::Repeat(x, _)
            | E::Bits(x, _) => self.returns_in(x, t),
            E::Construct(_, fields) | E::Variant(_, _, fields) => {
                for (_, x) in fields.iter_mut() {
                    self.returns_in(x, t);
                }
            }
            E::Call(_, args) => {
                for (_, x) in args.iter_mut() {
                    self.returns_in(x, t);
                }
            }
            E::Array(items) => {
                for x in items.iter_mut() {
                    self.returns_in(x, t);
                }
            }
            E::Lit(_) | E::Name(_) | E::Builtin(..) | E::Return(_) | E::Leave(_) => {}
        }
    }

    /// A `match` that gives a value of `ty`, its arms expressions; an integer `match` takes the
    /// hull of its arms' ranges, which must lie within one 128-bit type (`E0222`). An arm whose
    /// value needs a `guard` on a name its pattern binds, which only a block could hold, gives
    /// a default value instead. `None` when no such `match` comes of it.
    fn match_value(&mut self, ty: &Ty, depth: u32) -> Option<(E, Option<R>)> {
        // Now and then an 8-bit type, which literals alone can cover, each arm a leaf
        // ([`MAX_FULL_ARMS`]). Half the time it reads an arithmetic value, which it narrows into
        // its type and covers whole without `_` ([`match-scrutinee-narrowing`]), as the matches
        // nested in the arms of such a match mostly did.
        let eight = self.rng.chance(12);
        let read = if eight {
            Ty::Int(*self.rng.pick(&[INTS[0], INTS[6]]))
        } else {
            self.read_ty()
        };
        let arithmetic = match &read {
            Ty::Int(t) if eight && self.rng.chance(50) => self
                .int_scrutinee(*t, depth + 1)
                .map(|(e, u)| (self.declared_range(&e).unwrap_or(u.range()), e)),
            _ => None,
        };
        let (s, range) = match arithmetic {
            Some((r, e)) => (e, Some(r)),
            None => self.scrutinee(&read, depth)?,
        };
        let pats = self.patterns(&read, range, 75)?;
        let root = self.root(&s);
        let mut arms = Vec::new();
        let mut hull: Option<R> = None;
        let leaves = pats.len() > MAX_FULL_ARMS;
        for p in &pats {
            self.scopes.push(Vec::new());
            let ids = self.bind_pattern(p);
            let frozen = self.frozen.len();
            if let Some(r) = root {
                self.frozen.push(r);
            }
            let names: Vec<String> = ids
                .iter()
                .flatten()
                .map(|&id| self.binds[id].name.clone())
                .collect();
            let m = self.mark();
            let (mut v, mut r) = match ty {
                Ty::Int(t) if leaves => {
                    let n = self.value_in(t.range());
                    (self.literal(n, None), Some(R::point(n)))
                }
                _ if leaves => (self.default_of(ty, None), None),
                // An integer arm whose static range the generator knows, for the hull.
                Ty::Int(t) => {
                    let (e, r) = self.narrowed_range(*t, depth + 1);
                    (e, Some(r))
                }
                _ => (self.full(ty, depth + 1), None),
            };
            if self.pending[m.pending.0..]
                .iter()
                .any(|c| Gen::reads_any(c, &names))
            {
                self.restore(m);
                v = self.default_of(ty, None);
                r = match ty {
                    Ty::Int(_) => Some(R::point(Num::ZERO)),
                    _ => None,
                };
            }
            self.frozen.truncate(frozen);
            self.scopes.pop();
            if let Some(r) = r {
                hull = Some(hull.map_or(r, |h| h.hull(r)));
            }
            arms.push((self.pattern_text(p, &ids), v));
        }
        if hull.is_some_and(|h| !h.fits()) {
            return None;
        }
        Some((E::Match(Box::new(s), arms), hull))
    }

    /// `x % k` for a name `x` that is never negative, and its range, which Tier 1 proves: none
    /// where `x` is declared to lie wholly near the end of `i128`. Tier 1's domain holds no lower
    /// bound there, so it knows no sign of `x`, nor of the remainder. This dodge waits on the
    /// register's `valuations-past-the-domain`, and goes when that entry closes.
    fn proven_rest(&mut self, k: u128) -> Option<(E, R)> {
        let (x, declared, t) = self.int_name(None, true)?;
        if t.signed && declared.lo > Self::held() {
            return None;
        }
        let range = R {
            lo: Num::ZERO,
            hi: Num::new(false, k - 1),
        };
        Some((E::bin(Op::Rem, x, E::Lit(k.to_string())), range))
    }

    /// A bound Tier 1's domain holds, with room to double it.
    fn held() -> Num {
        Num::new(false, (mente_sema::octagon::BIG / 4).unsigned_abs())
    }

    /// A binding of a small refined range, `val q: u8[0..k] = x % k` ([`Gen::proven_rest`]), for
    /// a `match` whose literals cover its refinement.
    fn small_refined(&mut self) -> Option<(S, usize, R)> {
        let k = 2 + self.rng.below(3) as u128;
        let (init, r) = self.proven_rest(k)?;
        let name = self.fresh("v");
        let id = self.declare(name, Ty::Int(U8), Kind::Val, Some(r));
        Some((S::Bind(id, Some(format!("u8[0..{}]", k)), init), id, r))
    }

    /// A `match` statement, its arms blocks of statements.
    fn match_statement(&mut self, depth: u32) -> Vec<S> {
        let read = self.read_ty();
        let mut first = Vec::new();
        // In a `Refined` program now and then a refined binding, which literals cover.
        let refined = match (&read, self.mode) {
            (Ty::Int(_), Mode::Refined) if self.rng.chance(40) => self.small_refined(),
            _ => None,
        };
        let scrutinee = match refined {
            Some((bind, id, r)) => {
                first.push(bind);
                Some((self.read(id), Some(r)))
            }
            None => self.scrutinee(&read, depth),
        };
        let Some((s, range)) = scrutinee else {
            return Vec::new();
        };
        let Some(pats) = self.patterns(&read, range, 40) else {
            return Vec::new();
        };
        let mut out = self.flush();
        out.extend(first);
        let root = self.root(&s);
        let mut arms = Vec::new();
        for p in &pats {
            self.scopes.push(Vec::new());
            let ids = self.bind_pattern(p);
            let frozen = self.frozen.len();
            if let Some(r) = root {
                self.frozen.push(r);
            }
            let body = if pats.len() > MAX_FULL_ARMS {
                // A leaf ([`MAX_FULL_ARMS`]): a discard of a literal.
                let n = self.value_in(R {
                    lo: Num::ZERO,
                    hi: Num::small(255),
                });
                Block {
                    stmts: vec![S::Discard(self.literal(n, None))],
                    tail: None,
                }
            } else {
                self.block(depth + 1, None, Vec::new(), None)
            };
            self.frozen.truncate(frozen);
            self.scopes.pop();
            arms.push((self.pattern_text(p, &ids), body));
        }
        out.push(S::Match(s, arms));
        out
    }

    fn fields_of(&self, name: &str) -> Vec<GField> {
        self.structs
            .iter()
            .find(|s| s.name == name)
            .map_or_else(Vec::new, |s| s.fields.clone())
    }

    /// A struct built field by field, each value landing in its field's type, a refined
    /// field's inside its refinement.
    fn construct(&mut self, name: &str, depth: u32) -> E {
        let mut fields = Vec::new();
        for f in self.fields_of(name) {
            let v = match (&f.ty, f.refine) {
                (Ty::Int(_), Some(r)) => self.refined_value(r),
                (Ty::Array(n, _), Some(r)) => self.refined_array(*n, r),
                (ty, _) => self.value(ty, depth + 1),
            };
            fields.push((f.name, v));
        }
        E::Construct(name.to_string(), fields)
    }

    /// An array of `n` values Tier 1 proves inside `r`: one repeated, or each its own.
    fn refined_array(&mut self, n: u32, r: R) -> E {
        if n > 0 && n <= 4 && self.rng.chance(50) {
            let m = self.mark();
            let items: Vec<E> = (0..n).map(|_| self.refined_value(r)).collect();
            // Names of integer types no one 128-bit type holds together cannot share a
            // literal, whatever a `guard` says of their values (`E0222`).
            let hull = items
                .iter()
                .filter_map(|e| self.static_range(e))
                .reduce(R::hull);
            if hull.is_none_or(R::fits) {
                return E::Array(items);
            }
            self.restore(m);
        }
        E::Repeat(Box::new(self.refined_value(r)), n)
    }

    /// The range `E0222` takes for `e`, when it is a literal or a name: the literal's value,
    /// and the name's own declared refinement or its type's range (`wide.rs`, `declared`).
    fn static_range(&self, e: &E) -> Option<R> {
        if let Some(k) = constant(e) {
            return Some(R::point(k));
        }
        let E::Name(_) = e else { return None };
        let id = self.root(e)?;
        let Ty::Int(t) = self.binds[id].ty else {
            return None;
        };
        Some(match self.binds[id].kind {
            Kind::Pattern => t.range(),
            Kind::Val | Kind::Var | Kind::Param | Kind::MutParam | Kind::Counter => {
                self.binds[id].range.unwrap_or(t.range())
            }
        })
    }

    /// A value Tier 1 proves inside `r`: a literal, or now and then a name guarded into it.
    fn refined_value(&mut self, r: R) -> E {
        if self.rng.chance(30) {
            let m = self.mark();
            if let Some((x, xr, t)) = self.int_name(None, false) {
                // The guard's literals take the type of `x` (`core-calculus.md`, item 5), and
                // one outside it is an error (`E0233`): the guard states the part of `r` that
                // type holds, and a name whose type holds none of `r` is not used.
                if let Some(r) = r.meet(t.range()) {
                    let inside = r.lo <= xr.lo && xr.hi <= r.hi;
                    if inside
                        || self.state(E::bin(
                            Op::And,
                            E::bin(Op::Ge, x.clone(), E::num(r.lo)),
                            E::bin(Op::Le, x.clone(), E::num(r.hi)),
                        ))
                    {
                        return x;
                    }
                }
                self.restore(m);
            }
        }
        let n = self.value_in(r);
        E::num(n)
    }

    /// A value of struct `name`: a binding's, a call's, a part of another value, or a new one.
    fn struct_value(&mut self, name: &str, depth: u32) -> E {
        let want = Ty::Struct(name.to_string());
        let names: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| self.binds[id].ty == want)
            .collect();
        match self.rng.below(100) {
            0..=29 if !names.is_empty() => {
                let id = *self.rng.pick(&names);
                self.read(id)
            }
            30..=44 => match self.call(depth, |t| *t == want) {
                Some((e, _)) => e,
                None => self.construct(name, depth),
            },
            45..=59 => match self.part(&|t: &Ty| *t == want, true) {
                Some((e, _)) => e,
                None => self.construct(name, depth),
            },
            _ => self.construct(name, depth),
        }
    }

    /// Whether a value of `ty` holds a part `want` accepts, itself or through non-empty arrays
    /// and fields.
    fn reaches(&self, ty: &Ty, want: &dyn Fn(&Ty) -> bool) -> bool {
        want(ty)
            || match ty {
                Ty::Array(n, inner) => *n > 0 && self.reaches(inner, want),
                Ty::Struct(s) => self.fields_of(s).iter().any(|f| self.reaches(&f.ty, want)),
                _ => false,
            }
    }

    /// A part of a visible binding that `want` accepts, down through indexes and fields, with
    /// its type; one below the binding itself when `below`. The binding counts as read.
    fn part(&mut self, want: &dyn Fn(&Ty) -> bool, below: bool) -> Option<(E, Ty)> {
        let ids: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| {
                let ty = &self.binds[id].ty;
                let inner = match ty {
                    Ty::Array(n, inner) => *n > 0 && self.reaches(inner, want),
                    Ty::Struct(s) => self.fields_of(s).iter().any(|f| self.reaches(&f.ty, want)),
                    _ => false,
                };
                inner || (!below && want(ty))
            })
            .collect();
        if ids.is_empty() {
            return None;
        }
        let id = *self.rng.pick(&ids);
        let mut e = self.read(id);
        let mut ty = self.binds[id].ty.clone();
        let mut first = below;
        loop {
            let deeper = match &ty {
                Ty::Array(n, inner) => *n > 0 && self.reaches(inner, want),
                Ty::Struct(s) => self.fields_of(s).iter().any(|f| self.reaches(&f.ty, want)),
                _ => false,
            };
            if want(&ty) && !first && (!deeper || self.rng.chance(50)) {
                return Some((e, ty));
            }
            first = false;
            match ty.clone() {
                Ty::Array(n, inner) if deeper => {
                    // Into an array of structs, now and then by an index that may change it.
                    let call = matches!(*inner, Ty::Struct(_)) && self.rng.chance(60);
                    let i = match call.then(|| self.index_call()).flatten() {
                        Some(c) => E::bin(Op::Rem, c, E::Lit(n.to_string())),
                        None => self.index(n),
                    };
                    e = E::Index(Box::new(e), Box::new(i));
                    ty = *inner;
                }
                Ty::Struct(s) if deeper => {
                    let options: Vec<GField> = self
                        .fields_of(&s)
                        .into_iter()
                        .filter(|f| self.reaches(&f.ty, want))
                        .collect();
                    let f = self.rng.pick(&options).clone();
                    e = E::Field(Box::new(e), f.name);
                    ty = f.ty;
                }
                _ => return want(&ty).then_some((e, ty)),
            }
        }
    }

    /// A value of type `t` that lands anywhere it goes: zero, `false`, or a refinement's least.
    fn default_of(&self, t: &Ty, range: Option<R>) -> E {
        match t {
            Ty::Int(_) => E::num(range.map_or(Num::ZERO, |r| r.lo)),
            Ty::Bool => E::Lit("false".into()),
            // A refinement of an array is its elements'.
            Ty::Array(n, e) => E::Repeat(Box::new(self.default_of(e, range)), *n),
            Ty::Struct(name) => E::Construct(
                name.clone(),
                self.fields_of(name)
                    .into_iter()
                    .map(|f| {
                        let v = self.default_of(&f.ty, f.refine);
                        (f.name, v)
                    })
                    .collect(),
            ),
            // The first variant, its payload at its defaults.
            Ty::Enum(name) => {
                let variants = self.variants_of(name);
                let Some((v, fields)) = variants.first() else {
                    return E::Lit("false".into());
                };
                E::Variant(
                    name.clone(),
                    v.clone(),
                    fields
                        .iter()
                        .map(|f| (f.name.clone(), self.default_of(&f.ty, f.refine)))
                        .collect(),
                )
            }
        }
    }

    // ---------------------------------------------------------------- types and literals

    fn int_ty(&mut self) -> IntT {
        // The 128-bit types are rarer: their operations are checked at every operator.
        *self.rng.pick(&[
            INTS[0], INTS[0], INTS[1], INTS[2], INTS[3], INTS[4], INTS[5], INTS[5], INTS[6],
            INTS[6], INTS[7], INTS[8], INTS[8], INTS[9], INTS[10],
        ])
    }

    fn ty(&mut self, depth: u32) -> Ty {
        if !self.structs.is_empty() && self.rng.chance(15) {
            let k = self.rng.below(self.structs.len() as u64) as usize;
            return Ty::Struct(self.structs[k].name.clone());
        }
        if !self.enums.is_empty() && self.rng.chance(15) {
            let k = self.rng.below(self.enums.len() as u64) as usize;
            return Ty::Enum(self.enums[k].name.clone());
        }
        match self.rng.below(100) {
            0..=69 => Ty::Int(self.int_ty()),
            70..=84 => Ty::Bool,
            _ if depth >= 2 => Ty::Int(self.int_ty()),
            _ => {
                let n = if self.rng.chance(4) {
                    0
                } else {
                    1 + self.rng.below(5) as u32
                };
                let elem = self.ty(depth + 1);
                // Arrays of structs are often of two, as the functions that change them take.
                let n = if matches!(elem, Ty::Struct(_)) && self.rng.chance(60) {
                    2
                } else {
                    n
                };
                Ty::Array(n, Box::new(elem))
            }
        }
    }

    /// A value in `r`, small ones and the extremes most often.
    fn value_in(&mut self, r: R) -> Num {
        let pick = match self.rng.below(10) {
            0..=4 => Num::small(*self.rng.pick(&[0, 1, 2, 3, 4, 5, 7, 8, 10, 16, 31, 100])),
            5 => Num::small(-(self.rng.below(10) as i64)),
            6 => r.lo,
            7 => r.hi,
            _ => {
                let span = r.hi.sub(r.lo).map_or(u128::MAX, |s| s.mag);
                let off = match span.checked_add(1) {
                    Some(m) => self.rng.u128() % m,
                    None => self.rng.u128(),
                };
                r.lo.add(Num::new(false, off)).unwrap_or(r.lo)
            }
        };
        pick.clamp(r.lo, r.hi)
    }

    /// A literal of value `n`, written in one of the forms the lexer reads, with `t`'s suffix.
    fn literal(&mut self, n: Num, suffix: Option<IntT>) -> E {
        let digits = match self.rng.below(20) {
            0 | 1 => format!("0x{:X}", n.mag),
            2 => format!("0b{:b}", n.mag),
            3 if n.mag >= 1000 => {
                let s = n.mag.to_string();
                let mut out = String::new();
                for (k, c) in s.chars().enumerate() {
                    if k > 0 && (s.len() - k).is_multiple_of(3) {
                        out.push('_');
                    }
                    out.push(c);
                }
                out
            }
            _ => n.mag.to_string(),
        };
        let lit = E::Lit(match suffix {
            Some(t) => format!("{}_{}", digits, t.name),
            None => digits,
        });
        if n.neg {
            E::Neg(Box::new(lit))
        } else {
            lit
        }
    }

    fn fresh(&mut self, prefix: &str) -> String {
        self.names += 1;
        format!("{}{}", prefix, self.names)
    }

    fn declare(&mut self, name: String, ty: Ty, kind: Kind, range: Option<R>) -> usize {
        self.binds.push(Binding {
            name,
            ty,
            kind,
            range,
            known: None,
            elements: None,
            read: false,
            assigned: false,
        });
        let id = self.binds.len() - 1;
        self.scopes.last_mut().expect("a scope").push(id);
        id
    }

    /// The bindings an expression may read here.
    fn visible(&self) -> Vec<usize> {
        self.scopes
            .iter()
            .flatten()
            .copied()
            .filter(|id| !self.exclude.contains(id))
            .collect()
    }

    fn read(&mut self, id: usize) -> E {
        self.binds[id].read = true;
        E::name(&self.binds[id].name)
    }

    fn guarded(&self) -> bool {
        self.mode != Mode::Plain
    }

    /// What an attempt changes, so that an attempt given up leaves no trace: a binding it read
    /// but that no statement reads would otherwise go undiscarded (`E0218`).
    fn mark(&self) -> Mark {
        Mark {
            seen: self.binds.iter().map(|b| (b.read, b.assigned)).collect(),
            pending: self.pending.mark(),
            cost: self.cost,
            recursed: self.recursed,
            doomed: self.doomed,
        }
    }

    fn restore(&mut self, m: Mark) {
        for (b, (read, assigned)) in self.binds.iter_mut().zip(m.seen) {
            b.read = read;
            b.assigned = assigned;
        }
        self.pending.restore(m.pending);
        self.cost = m.cost;
        self.recursed = m.recursed;
        self.doomed = m.doomed;
    }

    // ---------------------------------------------------------------- integer expressions

    fn int_expr(&mut self, want: Want, depth: u32) -> G {
        for _ in 0..6 {
            let m = self.mark();
            if let Some(g) = self.try_int_expr(want, depth) {
                return g;
            }
            self.restore(m);
        }
        self.int_leaf(want)
    }

    fn try_int_expr(&mut self, want: Want, depth: u32) -> Option<G> {
        if depth >= 3 || self.rng.chance(30 + 10 * u64::from(depth)) {
            return Some(self.int_leaf(want));
        }
        match self.rng.below(100) {
            0..=39 => self.arith(want, depth),
            40..=51 => self.bits(want, depth),
            52..=61 => self.shift(want, depth),
            62..=68 => self.negation(want, depth),
            69..=80 => self.int_call(want, depth),
            81..=83 if want == Want::Any => self.edge(false, depth),
            _ => Some(self.int_leaf(want)),
        }
    }

    /// Now and then `v` plus a 128-bit literal, as the right side of a compound assignment to a
    /// narrower place, `y -= x + 1_u128`: an operation with a 128-bit operand, checked at the
    /// operator at the right side's span, beside the right side's own check, which Tier 1 once
    /// proved away (`docs/escapes/compound-check-hidden-by-its-right-side.md`). Its own stream
    /// decides, and the literal is written in decimal, so the rule draws nothing from `rng`.
    fn mixed_side(&mut self, v: G) -> G {
        if v.cls.wide().is_some() || !self.mixed_sides.chance(12) {
            return v;
        }
        let w = if self.mixed_sides.chance(50) {
            INTS[4]
        } else {
            INTS[10]
        };
        let n = Num::new(false, u128::from(self.mixed_sides.below(4)));
        let wide = G {
            lit: None,
            e: E::Lit(format!("{}_{}", n.mag, w.name)),
            cls: Cls::One(w),
            r: R::point(n),
            k: Some(n),
        };
        Self::combined(Op::Add, v.clone(), wide).unwrap_or(v)
    }

    fn arith(&mut self, want: Want, depth: u32) -> Option<G> {
        let op = *self.rng.pick(&[
            Op::Add,
            Op::Add,
            Op::Sub,
            Op::Sub,
            Op::Mul,
            Op::Div,
            Op::Rem,
        ]);
        let inner = match want {
            Want::Exact(t) => Want::Exact(t),
            Want::Any if self.rng.chance(40) => Want::Exact(self.int_ty()),
            Want::Any => Want::Any,
        };
        let a = self.int_expr(inner, depth + 1);
        let b = match inner {
            Want::Exact(t) if a.cls == Cls::One(t) && self.rng.chance(6) => self.literal_bits(t),
            Want::Exact(t) if self.rng.chance(30) => {
                let n = self.value_in(t.range());
                G {
                    lit: None,
                    e: E::num(n),
                    cls: Cls::Lit,
                    r: R::point(n),
                    k: Some(n),
                }
            }
            _ => self.int_expr(inner, depth + 1),
        };
        let b = if matches!(op, Op::Div | Op::Rem) {
            let alone = a.cls == Cls::Lit;
            self.divisor(b, alone)
        } else {
            b
        };
        Self::combined(op, a, b)
    }

    /// `a op b` for an arithmetic `op`, with its operands' type, its static range and its
    /// value; none when the range might leave 128 bits, or when one operand is taken as `i128`
    /// and the other as `u128`, which `E0222` rejects (`core-calculus.md`, item 4), and none
    /// when a bit operation of literals alone inside was written in another type than the
    /// operands now joined give its literals ([`Gen::joined_lit`]).
    fn combined(op: Op, a: G, b: G) -> Option<G> {
        let cls = a.cls.join(b.cls);
        let lit = Self::joined_lit(cls, a.lit, b.lit)?;
        if !a.cls.adds_to(b.cls) {
            return None;
        }
        let wide = a.cls.wide().or(b.cls.wide());
        let r = match wide {
            Some(t) => t.range(),
            // The operands meet the value in one machine type, so they must fit it with it.
            None => arithmetic(op, a.r, b.r).filter(|r| r.hull(a.r).hull(b.r).fits())?,
        };
        let k = match (a.k, b.k) {
            (Some(x), Some(y)) => {
                fold(op, x, y).filter(|v| wide.is_none_or(|t| t.range().holds(*v)))
            }
            _ => None,
        };
        Some(G {
            lit,
            e: E::bin(op, a.e, b.e),
            cls,
            r,
            k,
        })
    }

    /// Where operands of the joined class `cls` meet, with bit operations of literals alone
    /// written in `a` and `b` open among them: the type those were written in, none when none
    /// is open. `None` when it is not the one the literals take there, `cls`'s holder, or when
    /// two were written in two types: the checker would give their literals another type, so
    /// that the operation works in it, is refused (`E0212`, `E0222`) or has another value
    /// (`core-calculus.md`, item 5), none of which the generator models.
    fn joined_lit(cls: Cls, a: Option<IntT>, b: Option<IntT>) -> Option<Option<IntT>> {
        let lit = match (a, b) {
            (None, x) | (x, None) => x,
            (Some(x), Some(y)) if x == y => Some(x),
            (Some(_), Some(_)) => return None,
        };
        match lit {
            Some(t) if cls.holder() != Some(t) => None,
            Some(_) | None => Some(lit),
        }
    }

    /// Whether `g`'s bit operations of literals alone take the type they were written in where
    /// it stands (`core-calculus.md`, item 5). A value with operands of a type gives them that
    /// type wherever it stands, its class's holder: as a whole value, and as a branch of an
    /// `if`, an arm of a `match` or an element of an array literal (`joined`), whose join gives
    /// a type only to a value of literals alone. Such a value, as a whole value, takes `i64`;
    /// joined, it takes the type of the values beside it, which the generator writes after it
    /// or apart from it, so it may hold none there. `literals_as_written` holds the rule.
    fn closed(g: &G, joined: bool) -> bool {
        match (g.lit, g.cls) {
            (None, _) => true,
            (Some(_), Cls::Lit) if joined => false,
            (Some(t), cls) => cls.holder() == Some(t),
        }
    }

    /// Whether `x`'s bit operations of literals alone, compared with `other`, take the type they
    /// were written in (`core-calculus.md`, item 5): a side of literals alone takes the other
    /// side's type (`Gen::taken`), `i64` beside literals alone too, and a side with operands of
    /// a type keeps its own (`Gen::closed`). `literals_as_written` holds the rule.
    fn compared_as_written(x: &G, other: &G) -> bool {
        match (x.lit, x.cls) {
            (None, _) => true,
            (Some(t), Cls::Lit) => Self::taken(other.cls) == Some(t),
            (Some(_), Cls::One(_) | Cls::Mixed(_)) => Self::closed(x, false),
        }
    }

    /// A bit operation, a shift or `~` over literals alone, written where its literals take
    /// the type `t` (`core-calculus.md`, item 5): beside an operand of type `t`, or, for
    /// `i64`, where no operand gives one. Each literal is one `t` holds, so the operation
    /// works in `t` without a trap; its static range is the type's, and its value is known.
    fn literal_bits(&mut self, t: IntT) -> G {
        let within = R {
            lo: Num::ZERO,
            hi: t.max(),
        };
        let n = self.value_in(within);
        let m = self.value_in(within);
        let (e, v) = match self.rng.below(5) {
            0 | 1 => {
                let e = E::BitNot(Box::new(self.literal(n, None)));
                (e, unbits(t, !bits(t, n)))
            }
            2 => {
                let op = *self.rng.pick(&[Op::BitAnd, Op::BitOr, Op::BitXor]);
                let (x, y) = (bits(t, n), bits(t, m));
                let v = match op {
                    Op::BitAnd => x & y,
                    Op::BitOr => x | y,
                    _ => x ^ y,
                };
                let e = E::bin(op, self.literal(n, None), self.literal(m, None));
                (e, unbits(t, v))
            }
            3 => {
                // `~n & m`: the complement takes the type the whole operation does.
                let not = E::BitNot(Box::new(self.literal(n, None)));
                let e = E::bin(Op::BitAnd, not, self.literal(m, None));
                (e, unbits(t, !bits(t, n) & bits(t, m)))
            }
            _ => {
                // `1 << k`, up to the type's highest bit an unsigned value has, or the one
                // below its sign.
                let most = t.bits - u32::from(t.signed) - 1;
                let k = self.rng.below(u64::from(most) + 1) as u32;
                let e = E::bin(Op::Shl, E::Lit("1".into()), E::Lit(k.to_string()));
                (e, Num::new(false, 1 << k))
            }
        };
        G {
            lit: Some(t),
            e: E::Bits(Box::new(e), t),
            cls: Cls::Lit,
            r: t.range(),
            k: Some(v),
        }
    }

    /// A bit operation over literals alone as the whole value of a place of type `t`: the
    /// place gives the literals no type, so the operation works in `i64` and its value is
    /// narrowed into `t` (`core-calculus.md`, item 5). One whose `i64` value `t` holds,
    /// tried a few times, since one it does not hold always traps there (`E0508`).
    fn literal_bits_into(&mut self, t: IntT) -> Option<E> {
        for _ in 0..4 {
            let g = self.literal_bits(I64);
            if g.k.is_some_and(|v| t.range().holds(v)) {
                return Some(g.e);
            }
        }
        None
    }

    /// The type the literals of an operand take beside one of class `cls` in a comparison or an
    /// operation (`core-calculus.md`, item 5): its type, or `i64` where it has none; none
    /// beside integers no standard type holds, which give a literal no type (`E0212` for one
    /// whose value depends on a type).
    fn taken(cls: Cls) -> Option<IntT> {
        match cls {
            Cls::One(t) | Cls::Mixed(Some(t)) => Some(t),
            Cls::Lit => Some(I64),
            Cls::Mixed(None) => None,
        }
    }

    /// A literal operand to compare with `a`, or none for another expression: a value in the
    /// type `a` gives its literals and in `a`'s range where they meet, and now and then
    /// literals alone under a bit operation in that type. Beside integers no standard type holds,
    /// which give a literal no type, only a plain value of `a`'s range, compared exactly: a bit
    /// operation there would be `E0212`.
    fn literal_beside(&mut self, a: &G) -> Option<G> {
        if self.rng.chance(50) {
            let range = match Self::taken(a.cls) {
                Some(t) => a.r.meet(t.range()).unwrap_or(t.range()),
                None => a.r,
            };
            let n = self.value_in(range);
            return Some(G {
                lit: None,
                e: self.literal(n, None),
                cls: Cls::Lit,
                r: R::point(n),
                k: Some(n),
            });
        }
        if self.rng.chance(8) {
            // Literals alone under a bit operation, in the type of the operand beside.
            return Self::taken(a.cls).map(|t| self.literal_bits(t));
        }
        None
    }

    /// The operand `x` of a comparison beside `other`: itself, or, when it is literals alone
    /// whose value lies outside the type it takes from `other`, a literal within that type,
    /// since a compared literal outside it is an error (`E0233`). A literal value that is not
    /// known is replaced too.
    fn compared(&mut self, x: G, other: &G) -> G {
        // Beside integers no standard type holds a literal is compared exactly.
        let Some(t) = Self::taken(other.cls) else {
            return x;
        };
        if x.cls != Cls::Lit || x.k.is_some_and(|v| t.range().holds(v)) {
            return x;
        }
        let n = self.value_in(t.range());
        G {
            lit: None,
            e: self.literal(n, None),
            cls: Cls::Lit,
            r: R::point(n),
            k: Some(n),
        }
    }

    /// A name of an integer binding narrower than 128 bits, or a literal: an operand that
    /// evaluates nothing else.
    fn plain_operand(&mut self) -> G {
        let narrow: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| {
                matches!(self.binds[id].ty, Ty::Int(t) if t.bits < 128)
                    && self.binds[id].kind != Kind::Pattern
            })
            .collect();
        if narrow.is_empty() || self.rng.chance(25) {
            return self.int_literal(Want::Any);
        }
        let id = *self.rng.pick(&narrow);
        let Ty::Int(t) = self.binds[id].ty else {
            return self.int_literal(Want::Any);
        };
        G {
            lit: None,
            e: self.read(id),
            cls: Cls::One(t),
            r: self.binds[id].range.unwrap_or(t.range()),
            k: None,
        }
    }

    /// An operand near 2^62, 2^63 or 2^64, on either side of zero: a literal, a small name
    /// added to one or taken from one, or a binding refined there. The product of two lies
    /// around the limit of Tier 1's domain, about 2^125
    /// (`ghost-contracts-and-totality.md`, item 4): at 2^124, half the limit, where the
    /// octagon's constants end; at the limit itself, from either side; at 2^126 and 2^127,
    /// wholly past it; and just below 2^128.
    fn near_edge(&mut self) -> G {
        // A binding whose refinement lies there already.
        let there: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| {
                matches!(self.binds[id].ty, Ty::Int(t) if t.bits < 128)
                    && self.binds[id].range.is_some_and(|r| {
                        r.lo.mag.min(r.hi.mag) >= EDGE_OPERAND && r.lo.neg == r.hi.neg
                    })
            })
            .collect();
        if !there.is_empty() && self.rng.chance(50) {
            let id = *self.rng.pick(&there);
            if let (Ty::Int(t), Some(r)) = (self.binds[id].ty.clone(), self.binds[id].range) {
                return G {
                    lit: None,
                    e: self.read(id),
                    cls: Cls::One(t),
                    r,
                    k: None,
                };
            }
        }
        let power = 1u128 << *self.rng.pick(&[62u32, 62, 63, 63, 63, 64]);
        let base = match self.rng.below(4) {
            0 => power - 1,
            1 if power < 1 << 64 => power + 1,
            _ if power < 1 << 64 => power,
            _ => power - 1,
        };
        let literal = Num::new(false, base);
        let lit = G {
            lit: None,
            e: E::Lit(base.to_string()),
            cls: Cls::Lit,
            r: R::point(literal),
            k: Some(literal),
        };
        let small: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| {
                matches!(self.binds[id].ty, Ty::Int(t) if t.bits <= 32)
                    && self.binds[id].kind != Kind::Pattern
            })
            .collect();
        let g = if !small.is_empty() && self.rng.chance(55) {
            let id = *self.rng.pick(&small);
            let name = match self.binds[id].ty {
                Ty::Int(t) => G {
                    lit: None,
                    e: E::name(&self.binds[id].name),
                    cls: Cls::One(t),
                    r: self.binds[id].range.unwrap_or(t.range()),
                    k: None,
                },
                _ => return lit,
            };
            let sum = if self.rng.chance(70) {
                Self::combined(Op::Add, name, lit.clone())
            } else {
                Self::combined(Op::Sub, lit.clone(), name)
            };
            // The name is read only where the sum holds it.
            match sum {
                Some(sum) => {
                    self.binds[id].read = true;
                    sum
                }
                None => lit,
            }
        } else {
            lit
        };
        if self.rng.chance(20) {
            let r = R {
                lo: g.r.hi.negated(),
                hi: g.r.lo.negated(),
            };
            if r.hull(g.r).fits() {
                return G {
                    lit: None,
                    e: E::Neg(Box::new(g.e)),
                    cls: g.cls,
                    r,
                    k: g.k.map(Num::negated),
                };
            }
        }
        g
    }

    /// An expression at the edge of Tier 1's domain: the product of two operands
    /// [`Gen::near_edge`] gives, of which Tier 1 holds a bound weakened to the nearest it has,
    /// then divided, reduced or subtracted, on either side of the operator, by another such
    /// product now and then; and half the time under a dividend, where the value is small
    /// again and an index or a narrow type may take it. `plain` keeps the other operands to
    /// names and literals, as an index needs.
    fn edge(&mut self, plain: bool, depth: u32) -> Option<G> {
        let (a, b) = (self.near_edge(), self.near_edge());
        let product = Self::combined(Op::Mul, a, b)?;
        let op = *self
            .rng
            .pick(&[Op::Div, Op::Div, Op::Sub, Op::Sub, Op::Rem]);
        let other = if self.rng.chance(30) {
            let (c, d) = (self.near_edge(), self.near_edge());
            Self::combined(Op::Mul, c, d)?
        } else if plain {
            self.plain_operand()
        } else {
            self.int_expr(Want::Any, depth + 1)
        };
        let (x, y) = if self.rng.chance(70) {
            (product, other)
        } else {
            (other, product)
        };
        let y = if matches!(op, Op::Div | Op::Rem) {
            let alone = x.cls == Cls::Lit;
            self.divisor(y, alone)
        } else {
            y
        };
        let g = Self::combined(op, x, y)?;
        if !self.rng.chance(50) {
            return Some(g);
        }
        let over = if plain {
            self.plain_operand()
        } else {
            self.int_expr(Want::Any, depth + 1)
        };
        let alone = over.cls == Cls::Lit;
        let under = self.divisor(g, alone);
        Self::combined(*self.rng.pick(&[Op::Div, Op::Div, Op::Rem]), over, under)
    }

    /// A divisor: one that is always zero becomes one most of the time, and always beside a
    /// dividend of literals alone, `alone`, since a division of literals alone by zero is an
    /// error (`E0234`); a name is guarded positive in the modes with guards.
    fn divisor(&mut self, b: G, alone: bool) -> G {
        // Zero as written, or as a run knows it: `16 % x` after `guard x <= 1`.
        let zero = b.r == R::point(Num::ZERO)
            || b.k == Some(Num::ZERO)
            || self.fact(&b.e) == Some(R::point(Num::ZERO));
        if zero && !(alone && b.cls == Cls::Lit) && !self.rng.chance(80) {
            self.zero_divisor = true;
            self.doomed = true;
            return b;
        }
        if zero {
            let one = G {
                lit: None,
                e: E::Lit("1".into()),
                cls: Cls::Lit,
                r: R::point(Num::small(1)),
                k: Some(Num::small(1)),
            };
            // What names nothing is replaced. What names a binding, as `x - x` and
            // `xs.len - 3` do, keeps its reads and has one added, or a binding only it read
            // would be left unread (`E0218`); where that sum might leave 128 bits (`E0222`),
            // the divisor stays as it is, zero.
            if !names(&b.e, &|_| true) {
                return one;
            }
            return match Self::combined(Op::Add, b.clone(), one) {
                Some(sum) => sum,
                None => {
                    self.zero_divisor = true;
                    self.doomed = true;
                    b
                }
            };
        }
        if let (E::Name(_), true) = (&b.e, self.guarded() && self.rng.chance(70)) {
            let positive = !b.r.lo.neg || self.rng.chance(60);
            let op = if positive { Op::Gt } else { Op::Lt };
            // A name an earlier call of the statement changed goes unguarded, as a third of
            // them do.
            let _ = self.state(E::bin(op, b.e.clone(), E::Lit("0".into())));
        }
        b
    }

    fn bits(&mut self, want: Want, depth: u32) -> Option<G> {
        let t = match want {
            Want::Exact(t) => t,
            Want::Any => self.int_ty(),
        };
        let op = *self.rng.pick(&[Op::BitAnd, Op::BitOr, Op::BitXor]);
        let a = self.int_expr(Want::Exact(t), depth + 1);
        let (b, kb) = if self.rng.chance(35) {
            let n = self.value_in(R {
                lo: if t.signed { Num::small(-8) } else { Num::ZERO },
                hi: t.max(),
            });
            (self.literal(n, None), Some(n))
        } else if a.cls == Cls::One(t) && self.rng.chance(15) {
            // Literals alone under a bit operation of their own, beside an operand of a type.
            let b = self.literal_bits(t);
            (b.e, b.k)
        } else {
            let b = self.int_expr(Want::Exact(t), depth + 1);
            (b.e, b.k)
        };
        let k = match (a.k, kb) {
            (Some(x), Some(y)) if t.range().holds(x) && t.range().holds(y) => {
                let (x, y) = (bits(t, x), bits(t, y));
                Some(unbits(
                    t,
                    match op {
                        Op::BitAnd => x & y,
                        Op::BitOr => x | y,
                        _ => x ^ y,
                    },
                ))
            }
            _ => None,
        };
        Some(G {
            lit: None,
            e: E::bin(op, a.e, b),
            cls: Cls::One(t),
            r: t.range(),
            k,
        })
    }

    fn shift(&mut self, want: Want, depth: u32) -> Option<G> {
        let t = match want {
            Want::Exact(t) => t,
            Want::Any => self.int_ty(),
        };
        // Now and then, in a 128-bit type, a literal that fits 64 bits shifted right by 64 or
        // more: the amount is valid for the type and reaches past the bits the value is kept
        // in, where the value is 0, or -1 for a negative one.
        if t.bits == 128 && self.rng.chance(25) {
            let x = match (t.signed, self.rng.below(4)) {
                (true, 0) => Num::new(true, 1 << 63),
                (true, 1) => Num::small(-(1 + self.rng.below(9) as i64)),
                (_, 2) => Num::new(false, u128::from(u64::MAX)),
                _ => Num::small(1 + self.rng.below(9) as i64),
            };
            let k = 64 + self.rng.below(64);
            return Some(G {
                lit: None,
                e: E::bin(Op::Shr, self.literal(x, Some(t)), E::Lit(k.to_string())),
                cls: Cls::One(t),
                r: t.range(),
                k: Some(if x.neg { Num::small(-1) } else { Num::ZERO }),
            });
        }
        let op = if self.rng.chance(50) {
            Op::Shl
        } else {
            Op::Shr
        };
        let a = self.int_expr(Want::Exact(t), depth + 1);
        let width = u128::from(t.bits);
        let mut amount = None;
        let k = match self.rng.below(10) {
            0..=5 => {
                let n = if self.rng.chance(5) {
                    self.doomed = true;
                    width + self.rng.below(2) as u128
                } else {
                    u128::from(self.rng.next()) % width
                };
                amount = Some(n);
                self.literal(Num::new(false, n), None)
            }
            6..=8 => match self.int_name(None, false) {
                Some((e, r, _)) => {
                    if self.guarded() && self.rng.chance(80) && self.bound_guard(&e, r, width - 1) {
                        e
                    } else if !r.lo.neg && self.rng.chance(60) {
                        E::bin(Op::Rem, e, E::Lit(width.to_string()))
                    } else {
                        e
                    }
                }
                None => E::Lit("1".into()),
            },
            _ => {
                let k = self.int_expr(Want::Any, depth + 1);
                if k.r.magnitude() > 1 << 64 || !Self::closed(&k, false) {
                    return None;
                }
                k.e
            }
        };
        // `x << k` is `x * 2^k` narrowed to `x`'s type; `x >> k` rounds toward negative infinity.
        let value = match (a.k, amount) {
            (Some(x), Some(n)) if n < width && t.range().holds(x) => {
                let p = Num::new(false, 1u128 << n);
                match op {
                    Op::Shl => x.mul(p).filter(|v| t.range().holds(*v)),
                    _ => {
                        let q = Num::new(x.neg, x.mag >> n);
                        Some(if x.neg && x.mag % (1u128 << n) != 0 {
                            q.sub(Num::small(1))?
                        } else {
                            q
                        })
                    }
                }
            }
            _ => None,
        };
        Some(G {
            lit: None,
            e: E::bin(op, a.e, k),
            cls: Cls::One(t),
            r: t.range(),
            k: value,
        })
    }

    /// `guard` that `e`, an integer of range `r`, lies in `0 ..= max`.
    /// Whether it was stated ([`Gen::state`]).
    #[must_use]
    fn bound_guard(&mut self, e: &E, r: R, max: u128) -> bool {
        let below = E::bin(Op::Le, e.clone(), E::Lit(max.to_string()));
        self.state(if r.lo.neg {
            E::bin(
                Op::And,
                E::bin(Op::Ge, e.clone(), E::Lit("0".into())),
                below,
            )
        } else {
            below
        })
    }

    fn negation(&mut self, want: Want, depth: u32) -> Option<G> {
        let complement = match want {
            Want::Exact(t) => self.rng.chance(40).then_some(t),
            Want::Any => self.rng.chance(20).then(|| self.int_ty()),
        };
        if let Some(t) = complement {
            let a = self.int_expr(Want::Exact(t), depth + 1);
            let k =
                a.k.filter(|x| t.range().holds(*x))
                    .map(|x| unbits(t, !bits(t, x)));
            return Some(G {
                lit: None,
                e: E::BitNot(Box::new(a.e)),
                cls: Cls::One(t),
                r: t.range(),
                k,
            });
        }
        let a = self.int_expr(want, depth + 1);
        let r = match a.cls.wide() {
            Some(t) => t.range(),
            None => R {
                lo: a.r.hi.negated(),
                hi: a.r.lo.negated(),
            },
        };
        let literal = matches!(a.e, E::Lit(_));
        if !r.fits() || !(literal || a.cls.wide().is_some() || r.hull(a.r).fits()) {
            return None;
        }
        let wide = a.cls.wide();
        let k =
            a.k.map(Num::negated)
                .filter(|v| wide.is_none_or(|t| t.range().holds(*v)));
        Some(G {
            lit: a.lit,
            e: E::Neg(Box::new(a.e)),
            cls: a.cls,
            r,
            k,
        })
    }

    fn int_call(&mut self, want: Want, depth: u32) -> Option<G> {
        let (e, ty) = self.call(depth, |ty| match (ty, want) {
            (Ty::Int(t), Want::Exact(w)) => *t == w,
            (Ty::Int(_), Want::Any) => true,
            _ => false,
        })?;
        let Ty::Int(t) = ty else { return None };
        Some(G {
            lit: None,
            e,
            cls: Cls::One(t),
            r: t.range(),
            k: None,
        })
    }

    /// A name of an integer binding, of type `t` when one is given and of a range without
    /// negative values when `non_negative`, with its range and type. It counts as read.
    fn int_name(&mut self, t: Option<IntT>, non_negative: bool) -> Option<(E, R, IntT)> {
        let ids: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| match &self.binds[id].ty {
                Ty::Int(u) => {
                    let r = self.binds[id].range.unwrap_or(u.range());
                    t.is_none_or(|t| t == *u) && !(non_negative && r.lo.neg)
                }
                _ => false,
            })
            .collect();
        if ids.is_empty() {
            return None;
        }
        let id = *self.rng.pick(&ids);
        let Ty::Int(u) = self.binds[id].ty else {
            return None;
        };
        let r = self.binds[id].range.unwrap_or(u.range());
        Some((self.read(id), r, u))
    }

    fn int_leaf(&mut self, want: Want) -> G {
        let exact = match want {
            Want::Exact(t) => Some(t),
            Want::Any => None,
        };
        let roll = self.rng.below(100);
        if roll < 50 {
            if let Some((e, r, t)) = self.int_name(exact, false) {
                // The range `E0222` takes for a name is its own declared refinement's, which a
                // pattern's binding has none of: its field's refinement is a fact for Tier 1
                // alone (`wide.rs`, `declared`).
                let pattern = self
                    .root(&e)
                    .is_some_and(|id| self.binds[id].kind == Kind::Pattern);
                return G {
                    lit: None,
                    e,
                    cls: Cls::One(t),
                    r: if pattern { t.range() } else { r },
                    k: None,
                };
            }
        } else if roll < 75 {
            if let Some(g) = self.element(want) {
                return g;
            }
        } else if roll < 80 && exact.is_none_or(|t| t == USIZE) {
            let arrays: Vec<(usize, u32)> = self
                .visible()
                .into_iter()
                .filter_map(|id| match self.binds[id].ty {
                    Ty::Array(n, _) => Some((id, n)),
                    _ => None,
                })
                .collect();
            if !arrays.is_empty() {
                let (id, n) = *self.rng.pick(&arrays);
                let base = self.read(id);
                let len = Num::new(false, u128::from(n));
                return G {
                    lit: None,
                    e: E::Len(Box::new(base)),
                    cls: Cls::One(USIZE),
                    r: R::point(len),
                    k: Some(len),
                };
            }
        }
        self.int_literal(want)
    }

    fn int_literal(&mut self, want: Want) -> G {
        match want {
            Want::Exact(t) => {
                let n = self.value_in(R {
                    lo: Num::ZERO,
                    hi: t.max(),
                });
                G {
                    lit: None,
                    e: self.literal(n, Some(t)),
                    cls: Cls::One(t),
                    r: R::point(n),
                    k: Some(n),
                }
            }
            Want::Any => {
                let t = self.int_ty();
                let n = self.value_in(t.range());
                G {
                    lit: None,
                    e: self.literal(n, None),
                    cls: Cls::Lit,
                    r: R::point(n),
                    k: Some(n),
                }
            }
        }
    }

    /// An element of an array binding or a field of a struct, down through both, to an
    /// integer of the type `want` asks for. Its range is its type's, which `E0222` takes for a
    /// field, refined or not.
    fn element(&mut self, want: Want) -> Option<G> {
        let accept = |t: &Ty| match t {
            Ty::Int(u) => !matches!(want, Want::Exact(w) if w != *u),
            _ => false,
        };
        let (e, ty) = self.part(&accept, true)?;
        let Ty::Int(t) = ty else { return None };
        Some(G {
            lit: None,
            e,
            cls: Cls::One(t),
            r: t.range(),
            k: None,
        })
    }

    /// An index into an array of length `n`: in range most of the time, by a literal, a loop's
    /// counter, a remainder or a guarded name.
    fn index(&mut self, n: u32) -> E {
        let n = u128::from(n);
        let safe: Vec<E> = self
            .safe
            .iter()
            .filter(|(_, max)| *max < n)
            .map(|(e, _)| e.clone())
            .collect();
        match self.rng.below(100) {
            _ if n == 0 => E::Lit("0".into()),
            0..=34 if !safe.is_empty() => self.rng.pick(&safe).clone(),
            0..=44 => {
                let k = u128::from(self.rng.next()) % n;
                E::Lit(k.to_string())
            }
            45..=79 => match self.int_name(None, false) {
                Some((e, r, _)) => {
                    // An index left unguarded, as some are, is checked where it runs.
                    if self.guarded() && self.rng.chance(85) {
                        let _ = self.bound_guard(&e, r, n - 1);
                    }
                    if !self.guarded() && !r.lo.neg && self.rng.chance(40) {
                        E::bin(Op::Rem, e, E::Lit(n.to_string()))
                    } else {
                        e
                    }
                }
                None => E::Lit("0".into()),
            },
            80..=89 => match self.int_name(None, true) {
                Some((e, ..)) => E::bin(Op::Rem, e, E::Lit(n.to_string())),
                None => E::Lit((n - 1).to_string()),
            },
            90..=95 => match self.index_call() {
                Some(e) => E::bin(Op::Rem, e, E::Lit(n.to_string())),
                None => E::Lit((n - 1).to_string()),
            },
            // A value computed at the edge of Tier 1's domain that may lie within the array.
            96..=97 => {
                let within = R {
                    lo: Num::ZERO,
                    hi: Num::new(false, n - 1),
                };
                for _ in 0..4 {
                    let m = self.mark();
                    match self.edge(true, 3) {
                        Some(g) if g.r.meets(within) && g.k.is_none_or(|v| within.holds(v)) => {
                            return g.e;
                        }
                        _ => self.restore(m),
                    }
                }
                E::Lit((n - 1).to_string())
            }
            _ => {
                self.doomed = true;
                E::Lit(n.to_string())
            }
        }
    }

    /// A call whose result is an integer, for an index, which traps where it is negative: one
    /// with `mut` arguments may change the array it indexes, which is read as it was before the index is evaluated
    /// (`core-calculus.md`, items 10 and 12). Its own arguments make no further calls. None
    /// inside a condition, which changes nothing.
    fn index_call(&mut self) -> Option<E> {
        if self.no_calls || self.pure > 0 {
            return None;
        }
        let options: Vec<Sig> = self
            .sigs
            .iter()
            .filter(|s| matches!(s.ret, Some(Ty::Int(_))))
            .filter(|s| s.params.iter().any(|p| p.is_mut))
            .filter(|s| self.cost + self.mult * s.cost <= COST_BUDGET)
            .cloned()
            .collect();
        if options.is_empty() {
            return None;
        }
        let sig = self.rng.pick(&options).clone();
        let m = self.mark();
        self.no_calls = true;
        let e = self.arguments(&sig, false, 2);
        self.no_calls = false;
        match e {
            Some(e) => {
                self.cost += self.mult * sig.cost;
                Some(e)
            }
            None => {
                self.restore(m);
                None
            }
        }
    }

    // ---------------------------------------------------------------- other expressions

    /// A condition (`core-calculus.md`, item 10), the condition of an `if` or a `guard`, a
    /// `bool` scrutinee or an operand of `and` or `or`: a `bool` expression that changes
    /// nothing, so that no call in it, at any depth, passes a place `mut`. The clauses the
    /// generator writes compare names and literals alone.
    fn condition(&mut self, depth: u32) -> E {
        self.pure += 1;
        let c = self.bool_expr(depth);
        self.pure -= 1;
        c
    }

    fn bool_expr(&mut self, depth: u32) -> E {
        if depth >= 3 || self.rng.chance(25 + 15 * u64::from(depth)) {
            return self.bool_leaf();
        }
        match self.rng.below(100) {
            0..=44 => {
                let op = *self
                    .rng
                    .pick(&[Op::Eq, Op::Ne, Op::Lt, Op::Le, Op::Gt, Op::Ge]);
                let m = self.mark();
                let (a, b) = if self.rng.chance(6) {
                    // Now and then literals alone first, under a bit operation in a type
                    // chosen before the other side is written, which gives them its type: in
                    // that type, or in one of its own, which the rule below refuses where it is
                    // another.
                    let t = self.int_ty();
                    let a = self.literal_bits(t);
                    let want = if self.rng.chance(50) {
                        Want::Exact(t)
                    } else {
                        Want::Any
                    };
                    (a, self.int_expr(want, depth + 1))
                } else {
                    let a = self.int_expr(Want::Any, depth + 1);
                    let b = match self.literal_beside(&a) {
                        Some(b) => b,
                        None => self.int_expr(Want::Any, depth + 1),
                    };
                    (a, b)
                };
                // `compared` keeps an operand's class, so `b` is compared beside `a`'s.
                let a = self.compared(a, &b);
                let b = self.compared(b, &a);
                // A side of literals alone takes the other's type, and a typed side keeps its
                // own (`Gen::compared_as_written`).
                if !Self::compared_as_written(&a, &b) || !Self::compared_as_written(&b, &a) {
                    self.restore(m);
                    return self.bool_leaf();
                }
                // Now and then the literal, or what stands there, on the left.
                if self.rng.chance(30) {
                    E::bin(turned(op), b.e, a.e)
                } else {
                    E::bin(op, a.e, b.e)
                }
            }
            // The operands of `and` and `or` change nothing (`core-calculus.md`, item 10).
            45..=59 => {
                let op = if self.rng.chance(50) { Op::And } else { Op::Or };
                let a = self.condition(depth + 1);
                let b = self.condition(depth + 1);
                E::bin(op, a, b)
            }
            60..=69 => E::Not(Box::new(self.bool_expr(depth + 1))),
            70..=74 => {
                let op = if self.rng.chance(50) { Op::Eq } else { Op::Ne };
                let a = self.bool_expr(depth + 1);
                let b = self.bool_expr(depth + 1);
                E::bin(op, a, b)
            }
            75..=86 => match self.call(depth, |t| *t == Ty::Bool) {
                Some((e, _)) => e,
                None => self.bool_leaf(),
            },
            _ => self.bool_leaf(),
        }
    }

    fn bool_leaf(&mut self) -> E {
        if self.rng.chance(75) {
            if let Some((e, _)) = self.part(&|t: &Ty| *t == Ty::Bool, false) {
                return e;
            }
        }
        E::Lit(if self.rng.chance(50) { "true" } else { "false" }.into())
    }

    /// A value of type `ty`, for a place of that type.
    fn value(&mut self, ty: &Ty, depth: u32) -> E {
        match ty {
            Ty::Int(t) => self.narrowed(*t, depth),
            Ty::Bool => self.bool_expr(depth),
            Ty::Array(n, elem) => self.array(*n, elem, depth),
            Ty::Struct(name) => self.struct_value(name, depth),
            Ty::Enum(name) => self.enum_value(name, depth),
        }
    }

    /// What a run can know of the integer binding `id`, of type `t`, where generation stands:
    /// what was followed of it, within its refinement or its type.
    fn known_range(&self, id: usize, t: IntT) -> R {
        let base = self.binds[id].range.unwrap_or(t.range());
        self.binds[id]
            .known
            .and_then(|k| k.meet(base))
            .unwrap_or(base)
    }

    /// What the generator knows the condition `e` gives where it runs, from its literals and the
    /// ranges it knows ([`Gen::fact`]): true or false where it holds either way, none otherwise.
    fn truth(&self, e: &E) -> Option<bool> {
        match e {
            E::Lit(text) if text == "true" => Some(true),
            E::Lit(text) if text == "false" => Some(false),
            E::Not(x) => self.truth(x).map(|b| !b),
            E::Bin(Op::And, a, b) => match (self.truth(a), self.truth(b)) {
                (Some(false), _) | (_, Some(false)) => Some(false),
                (Some(true), Some(true)) => Some(true),
                _ => None,
            },
            E::Bin(Op::Or, a, b) => match (self.truth(a), self.truth(b)) {
                (Some(true), _) | (_, Some(true)) => Some(true),
                (Some(false), Some(false)) => Some(false),
                _ => None,
            },
            E::Bin(op @ (Op::Lt | Op::Le | Op::Gt | Op::Ge | Op::Eq | Op::Ne), a, b) => {
                compared(*op, self.fact(a)?, self.fact(b)?)
            }
            _ => None,
        }
    }

    /// What a run can know of the integer `e` gives, as Tier 1 follows it: a literal's value, a
    /// name's range where it stands, the sums, differences, products and negations of those,
    /// one shifted left by a literal, and a quotient of two that are never negative. None for
    /// anything else, of which the generator knows its static range alone.
    fn fact(&self, e: &E) -> Option<R> {
        match e {
            E::Lit(text) => literal_value(text).map(R::point),
            E::Name(_) => {
                let id = self.root(e)?;
                match self.binds[id].ty {
                    Ty::Int(t) => Some(self.known_range(id, t)),
                    _ => None,
                }
            }
            E::Neg(x) => {
                let r = self.fact(x)?;
                Some(R {
                    lo: r.hi.negated(),
                    hi: r.lo.negated(),
                })
            }
            E::Bin(op @ (Op::Add | Op::Sub | Op::Mul), a, b) => {
                arithmetic(*op, self.fact(a)?, self.fact(b)?)
            }
            // `x << k` is `x * 2^k`, where it does not trap.
            E::Bits(x, _) => self.fact(x),
            E::Bin(Op::Shl, a, k) => {
                let k = u32::try_from(constant(k).filter(|k| !k.neg)?.mag).ok()?;
                let power = Num::new(false, 1u128.checked_shl(k)?);
                arithmetic(Op::Mul, self.fact(a)?, R::point(power))
            }
            // A quotient, its divisor never zero where the division runs.
            E::Bin(Op::Div, a, b) => quotient(self.fact(a)?, self.fact(b)?),
            // A remainder: smaller in magnitude than its divisor's greatest, no larger than
            // its dividend, and of its dividend's sign. None by a divisor that is zero alone.
            E::Bin(Op::Rem, a, b) => {
                let (a, b) = (self.fact(a)?, self.fact(b)?);
                let most = b.magnitude().checked_sub(1)?.min(a.magnitude());
                Some(R {
                    lo: Num::new(a.lo.neg, if a.lo.neg { most } else { 0 }),
                    hi: Num::new(false, if a.hi.neg { 0 } else { most }),
                })
            }
            _ => None,
        }
    }

    /// Whether `e` may land in `t`: nothing a run can know of it places it wholly outside the
    /// type, where its narrowing would always trap and Tier 1 refuse it (`E0508`). A value
    /// that may trap or may not is what the comparison of the paths is for, and stays.
    fn may_fit(&self, e: &E, t: IntT) -> bool {
        self.fact(e).is_none_or(|f| f.meets(t.range()))
    }

    /// What binding `id` holds once `init` initializes it: what a run can know of `init`,
    /// within the binding's type.
    fn initialized(&mut self, id: usize, init: &E) {
        if let Ty::Int(t) = self.binds[id].ty {
            self.binds[id].known = self.fact(init).and_then(|f| f.meet(t.range()));
        }
    }

    /// Takes what a `guard` on `c` leaves of the names it bounds by a literal: `x < k`,
    /// `k <= x` and the like, and those joined by `and`.
    fn learn(&mut self, c: &E) {
        let E::Bin(op, a, b) = c else { return };
        if *op == Op::And {
            self.learn(a);
            self.learn(b);
            return;
        }
        // `x op k`, or `k op x` turned round.
        let (x, op, k) = match (constant(a), constant(b)) {
            (None, Some(k)) => (a, *op, k),
            (Some(k), None) => {
                let turned = match op {
                    Op::Lt => Op::Gt,
                    Op::Le => Op::Ge,
                    Op::Gt => Op::Lt,
                    Op::Ge => Op::Le,
                    other => *other,
                };
                (b, turned, k)
            }
            _ => return,
        };
        let E::Name(_) = &**x else { return };
        let Some(id) = self.root(x) else { return };
        let Ty::Int(t) = self.binds[id].ty else {
            return;
        };
        let now = self.known_range(id, t);
        let one = Num::small(1);
        let bound = match op {
            Op::Lt => k.sub(one).map(|hi| R { lo: now.lo, hi }),
            Op::Le => Some(R { lo: now.lo, hi: k }),
            Op::Gt => k.add(one).map(|lo| R { lo, hi: now.hi }),
            Op::Ge => Some(R { lo: k, hi: now.hi }),
            Op::Eq => Some(R::point(k)),
            _ => None,
        };
        // A `guard` no value passes leaves nothing to know: what follows it never runs.
        match bound.and_then(|b| now.meet(b)) {
            Some(r) => self.binds[id].known = Some(r),
            None => self.doomed = true,
        }
    }

    /// An integer expression whose static range meets `t`'s, since one wholly outside it would
    /// always trap where it lands (`E0508`), as a whole value ([`Gen::closed`]).
    fn narrowed(&mut self, t: IntT, depth: u32) -> E {
        self.narrowed_value(t, depth, false).0
    }

    /// [`Gen::narrowed`], with the expression's static range, as one of values that join: a
    /// branch, an arm or an element ([`Gen::closed`]).
    fn narrowed_range(&mut self, t: IntT, depth: u32) -> (E, R) {
        self.narrowed_value(t, depth, true)
    }

    /// [`Gen::narrowed_range`], `joined` or as a whole value.
    fn narrowed_value(&mut self, t: IntT, depth: u32, joined: bool) -> (E, R) {
        let g = self.narrowed_g(t, depth, joined);
        (g.e, g.r)
    }

    /// [`Gen::narrowed_value`], with the operands' type of what it generates.
    fn narrowed_g(&mut self, t: IntT, depth: u32, joined: bool) -> G {
        // Now and then a value computed at the edge of Tier 1's domain.
        let edge = self.rng.chance(6);
        for _ in 0..6 {
            let mut m = self.mark();
            let tried = if edge { self.edge(false, depth) } else { None };
            let g = match tried {
                Some(g) => g,
                None => {
                    // What the attempt read, it no longer reads.
                    self.restore(m);
                    m = self.mark();
                    self.int_expr(Want::Any, depth)
                }
            };
            if g.r.meets(t.range())
                && g.k.is_none_or(|v| t.range().holds(v))
                && Self::closed(&g, joined)
                && self.may_fit(&g.e, t)
            {
                return g;
            }
            self.restore(m);
        }
        let n = self.value_in(t.range());
        G {
            e: self.literal(n, None),
            cls: Cls::Lit,
            r: R::point(n),
            k: Some(n),
            lit: None,
        }
    }

    /// Whether the integers `items` of an array literal fit the literal's own type: where they
    /// have one integer type, the literal narrows each into it as it is built
    /// (`core-calculus.md`, item 4), a literal among them taking it too, so one wholly outside it
    /// would always trap there (`E0508`); integers of different types, or literals alone, are
    /// kept exact until the literal lands in its place, which each already meets.
    fn own_type_fits(&self, items: &[G]) -> bool {
        let Some(first) = items.first() else {
            return true;
        };
        match items.iter().skip(1).fold(first.cls, |c, g| c.join(g.cls)) {
            Cls::One(l) => items.iter().all(|g| {
                g.r.meets(l.range())
                    && g.k.is_none_or(|v| l.range().holds(v))
                    && self.may_fit(&g.e, l)
            }),
            Cls::Lit | Cls::Mixed(_) => true,
        }
    }

    fn array(&mut self, n: u32, elem: &Ty, depth: u32) -> E {
        // What this value's own parts hold, such as a call's arguments, is nothing to the array
        // literal around it; the value itself is, with the range of the integers it gives.
        let (e, hull) = self.apart(|g| g.array_value(n, elem, depth));
        if let (Some(top), Some(r)) = (self.hulls.last_mut(), hull) {
            *top = Some(top.map_or(r, |h| h.hull(r)));
        }
        e
    }

    /// What `f` generates, apart from the array literal being generated around it.
    fn apart<T>(&mut self, f: impl FnOnce(&mut Gen) -> T) -> T {
        self.hulls.push(None);
        let v = f(self);
        self.hulls.pop();
        v
    }

    /// A value of `[n]elem`, with the range of the integers it gives an array literal that
    /// holds it: a literal's own hull, and for any other array the range of its own element
    /// type, which may be another integer type than `elem` (`wide.rs`, `leaves`).
    fn array_value(&mut self, n: u32, elem: &Ty, depth: u32) -> (E, Option<R>) {
        let want = Ty::Array(n, Box::new(elem.clone()));
        let names: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| flows(&self.binds[id].ty, &want))
            .collect();
        match self.rng.below(100) {
            0..=39 if !names.is_empty() => {
                let id = *self.rng.pick(&names);
                let typed = leaf_range(&self.binds[id].ty);
                (self.read(id), typed)
            }
            40..=49 => match self.call(depth, |t| flows(t, &want)) {
                Some((e, ty)) => (e, leaf_range(&ty)),
                None => self.array_literal(n, elem, depth),
            },
            50..=59 => {
                // An element of a nested array.
                let outer: Vec<(usize, u32)> = self
                    .visible()
                    .into_iter()
                    .filter_map(|id| match &self.binds[id].ty {
                        Ty::Array(m, inner) if flows(inner, &want) => Some((id, *m)),
                        _ => None,
                    })
                    .collect();
                match outer.as_slice() {
                    [] => self.array_literal(n, elem, depth),
                    _ => {
                        let (id, m) = *self.rng.pick(&outer);
                        let typed = leaf_range(&self.binds[id].ty);
                        let base = self.read(id);
                        let i = self.index(m);
                        (E::Index(Box::new(base), Box::new(i)), typed)
                    }
                }
            }
            _ => self.array_literal(n, elem, depth),
        }
    }

    /// An array literal of `n` values of type `elem`, with the hull of the ranges of the
    /// integers it holds, through the literals nested in it; none for an array of no integers.
    /// Integers of different types are kept exact in one machine type until the array lands,
    /// those of nested literals together, so their hull must lie within `u128` or within `i128`
    /// (`E0222`); elements whose hull does not are generated again, and then a repeat of one
    /// value stands in.
    fn array_literal(&mut self, n: u32, elem: &Ty, depth: u32) -> (E, Option<R>) {
        let repeat = n == 0 || self.rng.chance(30);
        match elem {
            Ty::Int(t) if !repeat => {
                for _ in 0..4 {
                    let m = self.mark();
                    let items: Vec<G> =
                        self.apart(|g| (0..n).map(|_| g.narrowed_g(*t, depth + 1, true)).collect());
                    let hull = items.iter().skip(1).fold(items[0].r, |h, g| h.hull(g.r));
                    if hull.fits() && self.own_type_fits(&items) {
                        let items = items.into_iter().map(|g| g.e).collect();
                        return (E::Array(items), Some(hull));
                    }
                    self.restore(m);
                }
            }
            Ty::Array(..) if !repeat => {
                for _ in 0..4 {
                    let m = self.mark();
                    let (items, hull) = self.elements(n, elem, depth);
                    if hull.is_none_or(|h| h.fits()) {
                        return (E::Array(items), hull);
                    }
                    self.restore(m);
                }
            }
            Ty::Struct(_) | Ty::Enum(_) | Ty::Bool if !repeat => {
                let (items, _) = self.elements(n, elem, depth);
                return (E::Array(items), None);
            }
            Ty::Int(_) | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) | Ty::Bool => {}
        }
        // One value repeated: its integers fit a machine type by themselves.
        match elem {
            Ty::Int(t) => {
                let m = self.mark();
                let g = self.apart(|g| g.narrowed_g(*t, depth + 1, true));
                if self.own_type_fits(std::slice::from_ref(&g)) {
                    return (E::Repeat(Box::new(g.e), n), Some(g.r));
                }
                // A literal in its place's type, which a repeat keeps exact until it lands.
                self.restore(m);
                let k = self.value_in(t.range());
                (
                    E::Repeat(Box::new(self.literal(k, None)), n),
                    Some(R::point(k)),
                )
            }
            Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) | Ty::Bool => {
                let (mut items, hull) = self.elements(1, elem, depth);
                (E::Repeat(Box::new(items.remove(0)), n), hull)
            }
        }
    }

    /// `n` values of type `elem`, with the hull of the ranges of the integers the arrays among
    /// them give.
    fn elements(&mut self, n: u32, elem: &Ty, depth: u32) -> (Vec<E>, Option<R>) {
        self.hulls.push(None);
        let items = (0..n).map(|_| self.value(elem, depth + 1)).collect();
        let hull = self.hulls.pop().flatten();
        (items, leaf_range(elem).and(hull))
    }

    /// A value of type `ty` in a place a full expression stands: sometimes an `if`.
    ///
    /// An integer `if` takes the hull of its branches' ranges, which must lie within `u128` or
    /// within `i128` (`E0222`), so branches whose hull does not are generated again.
    fn full(&mut self, ty: &Ty, depth: u32) -> E {
        // Now and then a `match`, its arms meeting as an `if`'s branches do.
        if !matches!(ty, Ty::Array(..)) && depth < 3 && self.rng.chance(12) {
            let m = self.mark();
            if let Some((e, _)) = self.match_value(ty, depth) {
                return e;
            }
            self.restore(m);
        }
        if !matches!(ty, Ty::Array(..)) && self.rng.chance(10) {
            let m = self.mark();
            let c = self.condition(depth + 1);
            let (a, b, hull) = match ty {
                Ty::Int(t) => {
                    let (a, ra) = self.narrowed_range(*t, depth + 1);
                    let (b, rb) = self.narrowed_range(*t, depth + 1);
                    (a, b, ra.hull(rb))
                }
                _ => (
                    self.value(ty, depth + 1),
                    self.value(ty, depth + 1),
                    R::point(Num::ZERO),
                ),
            };
            if hull.fits() {
                return E::If(Box::new(c), Box::new(a), Box::new(b));
            }
            self.restore(m);
        }
        self.value(ty, depth)
    }

    /// A call of a function defined before, or of this one when it recurses, whose result type
    /// `fits`, within the cost budget; its arguments narrow into its parameters, a `mut` one is a
    /// place of its type exactly, and what its contracts need is guarded before the statement.
    fn call(&mut self, depth: u32, fits: impl Fn(&Ty) -> bool) -> Option<(E, Ty)> {
        self.call_of(depth, fits, false)
    }

    /// [`Gen::call`], of a function with a `mut` parameter alone when `changes`.
    fn call_of(
        &mut self,
        depth: u32,
        fits: impl Fn(&Ty) -> bool,
        changes: bool,
    ) -> Option<(E, Ty)> {
        if self.no_calls || depth >= 3 {
            return None;
        }
        // Inside a condition, which changes nothing, no call passes a place `mut`.
        let pure = self.pure > 0;
        let wanted = |s: &Sig| {
            let passes_mut = s.params.iter().any(|p| p.is_mut);
            s.ret.as_ref().is_some_and(&fits) && (!changes || passes_mut) && !(pure && passes_mut)
        };
        let mut options: Vec<Sig> = self
            .sigs
            .iter()
            .filter(|s| wanted(s))
            .filter(|s| self.cost + self.mult * s.cost <= COST_BUDGET)
            .cloned()
            .collect();
        let recursive = match (&self.current, self.recursion) {
            (Some(s), Some(_)) if !self.recursed && self.loops == 0 => wanted(s).then(|| s.clone()),
            _ => None,
        };
        if let Some(s) = &recursive {
            if self.rng.chance(50) {
                options.clear();
            }
            options.push(s.clone());
        }
        if options.is_empty() {
            return None;
        }
        // A function that stays small calls, more often than not, a function that relates two
        // of its parameters when there is one: only there may the arguments be two names.
        let relating: Vec<Sig> = options
            .iter()
            .filter(|s| s.related().iter().any(|r| !r.is_empty()))
            .cloned()
            .collect();
        if self.relates() && !relating.is_empty() && self.rng.chance(85) {
            options = relating;
        }
        let sig = self.rng.pick(&options).clone();
        let is_self = recursive.as_ref().is_some_and(|s| s.name == sig.name);
        let m = self.mark();
        let Some(e) = self.arguments(&sig, is_self, depth) else {
            self.restore(m);
            return None;
        };
        if is_self {
            self.recursed = true;
        } else {
            self.cost += self.mult * sig.cost;
        }
        Some((e, sig.ret.clone()?))
    }

    /// A call of `sig` with its arguments, or `None` when no place fits a `mut` parameter.
    fn arguments(&mut self, sig: &Sig, is_self: bool, depth: u32) -> Option<E> {
        let saved = self.exclude.len();
        let m = self.mark();
        // The roots of the `mut` places are chosen first, so that no other argument reads
        // them; each place's path, an index call among its steps, is generated at its own
        // position, so that the arguments are generated in the order they are evaluated.
        let mut places: Vec<Option<(usize, Vec<PStep>)>> = vec![None; sig.params.len()];
        for (k, p) in sig.params.iter().enumerate() {
            if p.is_mut {
                let Some((id, steps)) = self.place_choice(Some(&p.ty)) else {
                    self.exclude.truncate(saved);
                    return None;
                };
                self.exclude.push(id);
                places[k] = Some((id, steps));
            }
        }
        for &id in &self.exclude[saved..] {
            self.binds[id].assigned = true;
            self.binds[id].known = None;
        }
        let mut args: Vec<(bool, E)> = Vec::new();
        // Arguments a refinement bound or a `requires` names are names or literals, so that a
        // guard can state what the call needs of them.
        let mut simple: Vec<bool> = vec![false; sig.params.len()];
        for r in &sig.requires {
            match *r {
                Req::Bound(a, ..) => simple[a] = true,
                Req::Order(a, _, b) | Req::Sum(a, b, _) | Req::Below(a, b) => {
                    simple[a] = true;
                    simple[b] = true;
                }
            }
        }
        for p in &sig.params {
            if let Some(r) = &p.refine {
                for b in [&r.lo, &r.hi] {
                    if let Bnd::Name(i) | Bnd::Len(i) = b {
                        simple[*i] = true;
                    }
                }
            }
        }
        // The parameters a refinement bound or a `requires` relates to each one: its
        // arguments are two values the call must be proven to relate.
        let related = sig.related();
        let relates = self.relates();
        // The most an argument may be that a `requires` adds to another: a literal above it
        // never meets the clause, and one near the limit of a 128-bit type makes the sum the
        // guard states leave 128 bits (`E0222`).
        let mut most: Vec<Option<Num>> = vec![None; sig.params.len()];
        for r in &sig.requires {
            if let Req::Sum(a, b, c) = *r {
                for k in [a, b] {
                    most[k] = Some(most[k].map_or(c, |m| m.min(c)));
                }
            }
        }
        // What a guard compares each argument as: an operand of the parameter's type, of the
        // type of the name passed, or a literal of a value.
        let mut operands: Vec<(Cls, Option<Num>)> = Vec::new();
        // For each argument, the calls of the statement evaluated before it.
        let mut before: Vec<Pos> = Vec::new();
        for (k, p) in sig.params.iter().enumerate() {
            before.push(self.pending.now());
            let typed = match &p.ty {
                Ty::Int(t) => Cls::One(*t),
                // No guard compares an argument of another type.
                Ty::Bool | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) => Cls::Mixed(None),
            };
            if let Some((id, steps)) = places[k].take() {
                let place = self.place_at(id, steps);
                args.push((true, place));
                operands.push((typed, None));
                continue;
            }
            let (e, operand) = if is_self && k == 0 {
                (
                    E::bin(Op::Sub, E::name(&p.name), E::Lit("1".into())),
                    (typed, None),
                )
            } else if p.refine.is_some() || simple[k] {
                let literal = p.refine.as_ref().and_then(|r| match (&r.lo, &r.hi) {
                    (Bnd::Lit(lo), Bnd::Lit(hi)) if r.inclusive => Some(R { lo: *lo, hi: *hi }),
                    (Bnd::Lit(lo), Bnd::Lit(hi)) => Some(R {
                        lo: *lo,
                        hi: hi.sub(Num::small(1))?,
                    }),
                    _ => None,
                });
                let literal = literal.or(match (&p.ty, most[k]) {
                    (Ty::Int(t), Some(c)) => t.range().meet(R {
                        lo: Num::ZERO,
                        hi: c,
                    }),
                    _ => None,
                });
                // The arguments before this one that it is related to, which name a binding.
                let named: Vec<&E> = related[k]
                    .iter()
                    .filter(|&&j| j < k)
                    .map(|&j| &args[j].1)
                    .filter(|a| names(a, &|_| true))
                    .collect();
                // Tier 1 relates two names only in a function that stays within the
                // variables it relates ([`Gen::relates`]); past them it holds each one's
                // bounds alone, which prove a name against a literal and nothing of two
                // names. And it holds no sum of a name with itself, `n + n`, in any function.
                // So an argument related to a name is a literal in a function that may grow,
                // and is another name than that one in a function that stays small. This
                // dodge waits on the register's `valuations-past-the-domain`, and goes when that
                // entry closes.
                let m = self.mark();
                // A guard states what the call needs of this argument, so it names no binding
                // an earlier call of the statement changed ([`Gen::changed`]).
                let hidden = self.exclude.len();
                let changed = self.pending.changed().to_vec();
                self.exclude.extend(changed);
                // Where two names may be related, a related argument is a name whenever one
                // is in scope.
                let name = match (&p.ty, relates && !related[k].is_empty()) {
                    (Ty::Int(_), true) => self
                        .int_name(None, false)
                        .map(|(e, _, t)| (e, (Cls::One(t), None))),
                    _ => None,
                };
                let (e, operand) = match name {
                    Some(named) => named,
                    None => self.simple(&p.ty, literal),
                };
                self.exclude.truncate(hidden);
                let again = named
                    .iter()
                    .any(|a| !relates || names(a, &|n| names(&e, &|x| x == n)));
                match (&p.ty, again) {
                    (Ty::Int(t), true) => {
                        // The name is not read after all. A literal near the least value
                        // the parameter takes meets what relates it to a name most often.
                        self.restore(m);
                        let all = literal.unwrap_or(t.range());
                        let least = match p.refine.as_ref().map(|r| &r.lo) {
                            Some(Bnd::Lit(lo)) => *lo,
                            Some(Bnd::Name(_) | Bnd::Len(_)) | None => Num::ZERO,
                        };
                        let few = least
                            .add(Num::small(3))
                            .and_then(|hi| all.meet(R { lo: least, hi }));
                        let n = self.value_in(few.unwrap_or(all));
                        (self.literal(n, None), (Cls::Lit, Some(n)))
                    }
                    _ => (e, operand),
                }
            } else {
                (self.value(&p.ty, depth + 1), (typed, None))
            };
            args.push((false, e));
            operands.push(operand);
        }
        let roots: Vec<usize> = self.exclude[saved..].to_vec();
        self.exclude.truncate(saved);
        // What the callee's refinements and `requires` need, stated over the arguments: a
        // condition over an argument that reads what a call evaluated before it changed is no
        // `guard`, and the call is not written. A later argument's call changes nothing the
        // earlier ones read, since each argument's value is taken where it is evaluated.

        let arg = |k: usize| {
            let (cls, value) = operands[k];
            (args[k].1.clone(), cls, value)
        };
        let lit = |n: Num| (E::num(n), Cls::Lit, Some(n));
        let len = |i: usize| match &sig.params[i].ty {
            Ty::Array(n, _) => lit(Num::small(i64::from(*n))),
            Ty::Int(_) | Ty::Bool | Ty::Struct(_) | Ty::Enum(_) => lit(Num::ZERO),
        };
        for (k, p) in sig.params.iter().enumerate() {
            let Some(r) = &p.refine else { continue };
            if is_self && k == 0 {
                continue;
            }
            let bound = |b: &Bnd| match b {
                Bnd::Lit(n) => lit(*n),
                Bnd::Name(i) => arg(*i),
                Bnd::Len(i) => len(*i),
            };
            let lo = self.stated(Op::Ge, arg(k), bound(&r.lo));
            let hi = self.stated(
                if r.inclusive { Op::Le } else { Op::Lt },
                arg(k),
                bound(&r.hi),
            );
            let mut read = vec![k];
            for b in [&r.lo, &r.hi] {
                if let Bnd::Name(i) = b {
                    read.push(*i);
                }
            }
            let read: Vec<(&E, Pos)> = read.iter().map(|&k| (&args[k].1, before[k])).collect();
            if !self
                .pending
                .state_at(E::bin(Op::And, lo, hi), &read, &self.binds)
            {
                self.restore(m);
                return None;
            }
        }
        for r in &sig.requires {
            let read = match *r {
                Req::Bound(a, ..) | Req::Below(a, _) => vec![a],
                Req::Order(a, _, b) | Req::Sum(a, b, _) => vec![a, b],
            };
            let e = match *r {
                Req::Bound(a, op, c) => self.stated(op, arg(a), lit(c)),
                Req::Order(a, op, b) => self.stated(op, arg(a), arg(b)),
                Req::Sum(a, b, c) => {
                    let ((x, xc, xk), (y, yc, yk)) = (arg(a), arg(b));
                    // No guard states the sum of an `i128` and a `u128` name.
                    if !xc.adds_to(yc) {
                        self.restore(m);
                        return None;
                    }
                    let sum = (
                        E::bin(Op::Add, x, y),
                        xc.join(yc),
                        xk.zip(yk).and_then(|(x, y)| x.add(y)),
                    );
                    self.stated(Op::Le, sum, lit(c))
                }
                Req::Below(a, b) => self.stated(Op::Lt, arg(a), len(b)),
            };
            let read: Vec<(&E, Pos)> = read.iter().map(|&k| (&args[k].1, before[k])).collect();
            if !self.pending.state_at(e, &read, &self.binds) {
                self.restore(m);
                return None;
            }
        }
        // The call changes what it passes `mut` once its arguments are evaluated.
        for id in roots {
            self.pending.change(id);
        }
        Some(E::Call(sig.name.clone(), args))
    }

    /// The comparison `x op y` a guard states, its meaning kept. Each operand is an expression,
    /// its class and, for literals alone, their value. A literal takes the type of the operand
    /// beside it, an `i64`'s beside literals alone (`core-calculus.md`, item 5), and one
    /// outside that type is an error (`E0233`): such a literal is written with the suffix of
    /// the smallest type that holds it, as the checker's fix of an equality writes it, and is
    /// then compared exactly. A suffix on one side gives a literal on the other its type, so
    /// that side is looked at again.
    fn stated(&mut self, op: Op, x: (E, Cls, Option<Num>), y: (E, Cls, Option<Num>)) -> E {
        let x = self.suffixed(x, y.1);
        let y = self.suffixed(y, x.1);
        let x = self.suffixed(x, y.1);
        E::bin(op, x.0, y.0)
    }

    /// The operand `x` of a comparison beside one of class `other`: itself, or, when it is a
    /// literal of a value outside the type it takes from `other`, that literal with a suffix
    /// ([`suffix_beside`]).
    fn suffixed(&mut self, x: (E, Cls, Option<Num>), other: Cls) -> (E, Cls, Option<Num>) {
        let (Cls::Lit, Some(n)) = (x.1, x.2) else {
            return x;
        };
        match suffix_beside(n, other) {
            Some(t) => (self.literal(n, Some(t)), Cls::One(t), Some(n)),
            None => x,
        }
    }

    /// An argument a guard can speak of, with what a guard compares it as: a name of a binding
    /// of an integer type, or a literal, in `literal` when it is given; anything else for other
    /// types.
    fn simple(&mut self, ty: &Ty, literal: Option<R>) -> (E, (Cls, Option<Num>)) {
        match ty {
            Ty::Int(t) => match self.rng.chance(75).then(|| self.int_name(None, false)) {
                Some(Some((e, _, u))) => (e, (Cls::One(u), None)),
                _ => {
                    let n = self.value_in(literal.unwrap_or(t.range()));
                    (E::num(n), (Cls::Lit, Some(n)))
                }
            },
            _ => (self.value(ty, 2), (Cls::Mixed(None), None)),
        }
    }

    /// A place of type `ty` exactly, or of any type: a `var` or a `mut` parameter, or an element
    /// or a field of one, down to four steps. A place for a `mut` argument, of a type given, is
    /// never a refined field, whose refinement the callee's value would have to be proven in on
    /// its way back. Returns its root binding.
    fn place(&mut self, ty: Option<&Ty>) -> Option<(usize, E)> {
        let (id, steps) = self.place_choice(ty)?;
        Some((id, self.place_at(id, steps)))
    }

    /// The root binding of a place of type `ty` ([`Gen::place`]), and the steps into it, the
    /// indexes of which are generated by [`Gen::place_at`] where the place is evaluated.
    fn place_choice(&mut self, ty: Option<&Ty>) -> Option<(usize, Vec<PStep>)> {
        let mut options: Vec<(usize, Vec<PStep>)> = Vec::new();
        for id in self.visible() {
            // A place a `match` arm reads, through what its pattern binds, stays as it is.
            if !matches!(self.binds[id].kind, Kind::Var | Kind::MutParam)
                || self.frozen.contains(&id)
            {
                continue;
            }
            // Each step into the binding gives a place.
            let mut todo: Vec<(Ty, Vec<PStep>, bool)> =
                vec![(self.binds[id].ty.clone(), Vec::new(), false)];
            while let Some((t, steps, refined)) = todo.pop() {
                if ty.is_none_or(|w| *w == t && !refined) {
                    options.push((id, steps.clone()));
                }
                if steps.len() >= 4 {
                    continue;
                }
                match &t {
                    Ty::Array(n, inner) if *n > 0 => {
                        let mut s = steps.clone();
                        s.push(PStep::Index(*n));
                        todo.push(((**inner).clone(), s, refined));
                    }
                    Ty::Struct(name) => {
                        for f in self.fields_of(name) {
                            let mut s = steps.clone();
                            s.push(PStep::Field(f.name.clone()));
                            todo.push((f.ty, s, f.refine.is_some()));
                        }
                    }
                    _ => {}
                }
            }
        }
        if options.is_empty() {
            return None;
        }
        Some(self.rng.pick(&options).clone())
    }

    /// The place of root `id` and `steps`, its indexes generated now.
    fn place_at(&mut self, id: usize, steps: Vec<PStep>) -> E {
        let mut e = E::name(&self.binds[id].name);
        self.exclude.push(id);
        for step in steps {
            e = match step {
                PStep::Index(n) => {
                    let i = self.index(n);
                    E::Index(Box::new(e), Box::new(i))
                }
                PStep::Field(f) => E::Field(Box::new(e), f),
            };
        }
        self.exclude.pop();
        e
    }

    fn place_ty(&self, id: usize, e: &E) -> Ty {
        match e {
            E::Index(b, _) => match self.place_ty(id, b) {
                Ty::Array(_, inner) => *inner,
                t => t,
            },
            E::Field(b, f) => match self.place_ty(id, b) {
                Ty::Struct(s) => self
                    .fields_of(&s)
                    .into_iter()
                    .find(|g| g.name == *f)
                    .map_or(Ty::Bool, |g| g.ty),
                t => t,
            },
            _ => self.binds[id].ty.clone(),
        }
    }

    /// The refinement of a field place, when it is one: of an integer field, or of an array
    /// field's elements, which an element of it has too.
    fn place_refine(&self, id: usize, e: &E) -> Option<R> {
        match e {
            E::Field(b, f) => {
                let Ty::Struct(s) = self.place_ty(id, b) else {
                    return None;
                };
                self.fields_of(&s)
                    .into_iter()
                    .find(|g| g.name == *f)
                    .and_then(|g| g.refine)
            }
            E::Index(b, _) => match (self.place_ty(id, b), &**b) {
                // An element of what a pattern bound to an array field, or of the field itself.
                (Ty::Array(_, inner), E::Name(_)) if matches!(*inner, Ty::Int(_)) => {
                    self.binds[id].elements
                }
                (Ty::Array(_, inner), _) if matches!(*inner, Ty::Int(_)) => {
                    self.place_refine(id, b)
                }
                _ => None,
            },
            _ => None,
        }
    }

    // ---------------------------------------------------------------- statements

    /// Adds `c`, a condition of an operand generated now, to the conditions to `guard` before
    /// the statement being generated ([`Hoisted::state`]).
    #[must_use]
    fn state(&mut self, c: E) -> bool {
        self.pending.state(c, &self.binds)
    }

    fn flush(&mut self) -> Vec<S> {
        // A condition holds past the statement only of the bindings the statement leaves as
        // they were: of one a call of it passes `mut` or it assigns, it held before.
        let (conds, changed) = self.pending.flush(&self.binds);
        conds
            .into_iter()
            .map(|c| {
                if !Gen::reads_any(&c, &changed) {
                    self.learn(&c);
                }
                let leave = self.leave();
                S::Guard(
                    c,
                    Block {
                        stmts: vec![leave],
                        tail: None,
                    },
                )
            })
            .collect()
    }

    /// A statement that leaves: the loop's next round or its end inside a loop, a return, or
    /// now and then a `todo` or an `unreachable`.
    fn leave(&mut self) -> S {
        let roll = self.rng.below(100);
        if self.loops > 0 && roll < 30 {
            return S::Continue;
        }
        if self.loops > 0 && roll < 50 {
            return S::Break;
        }
        match roll {
            95..=96 => S::Expr(E::Builtin("todo", "not handled".into())),
            97 => S::Expr(E::Builtin("unreachable", "ruled out".into())),
            _ => S::Return(self.current.as_ref().and_then(|s| s.ret.clone()).map(|t| {
                let r = self.current.as_ref().and_then(|s| s.ret_range);
                self.default_of(&t, r)
            })),
        }
    }

    /// A block of statements, the first ones given, ending with a value of type `value` when
    /// one is asked for; `clamp`, a function's contract on its result, binds the value first and
    /// returns a literal inside the contract unless a `guard` finds the value inside it too.
    fn block(&mut self, depth: u32, value: Option<&Ty>, first: Vec<S>, clamp: Option<R>) -> Block {
        let before: Vec<Option<R>> = self.binds.iter().map(|b| b.known).collect();
        // The statements of the block come after the calls of the statement it stands in, and
        // that statement goes on after it with what its own calls change.
        let changed = self.pending.enter();
        self.scopes.push(Vec::new());
        let mut stmts = first;
        let count = 1 + self.rng.below(if depth == 0 { 6 } else { 4 });
        let mut ended = false;
        // What dooms a statement of this block says nothing of the statement the block is in.
        let outside = self.doomed;
        for _ in 0..count {
            if self.cost > COST_BUDGET || (self.relates() && self.binds.len() >= RELATED) {
                break;
            }
            self.doomed = false;
            let s = self.statement(depth);
            ended = s.last().is_some_and(S::leaves);
            stmts.extend(s);
            // Nothing after a statement known never to reach its end would run.
            if ended || self.doomed {
                break;
            }
        }
        self.doomed = outside;
        let tail = match (ended, value) {
            (false, Some(ty)) => {
                let e = self.full(ty, 0);
                stmts.extend(self.flush());
                match clamp {
                    None => Some(e),
                    Some(r) => {
                        let name = self.fresh("v");
                        let id = self.declare(name.clone(), ty.clone(), Kind::Val, None);
                        self.binds[id].read = true;
                        stmts.push(S::Bind(id, Some(ty.to_string()), e));
                        let v = E::name(&name);
                        stmts.push(S::Guard(
                            E::bin(
                                Op::And,
                                E::bin(Op::Ge, v.clone(), E::num(r.lo)),
                                E::bin(Op::Le, v.clone(), E::num(r.hi)),
                            ),
                            Block {
                                stmts: vec![S::Return(Some(self.default_of(ty, Some(r))))],
                                tail: None,
                            },
                        ));
                        Some(v)
                    }
                }
            }
            _ => None,
        };
        self.close(&mut stmts, ended);
        self.pending.leave(changed);
        // Past the block a binding holds what it held before or what the block left in it, and
        // what a `guard` in the block told of it no longer holds.
        for (id, was) in before.into_iter().enumerate() {
            self.binds[id].known = match (was, self.binds[id].known) {
                (Some(a), Some(b)) => Some(a.hull(b)),
                _ => None,
            };
        }
        Block { stmts, tail }
    }

    /// Whether the function being generated may have to prove a fact that relates two values:
    /// its recursion's measure at the call against the one on entry, a loop's measure that
    /// holds an `if` or a `match` against the round's before ([`Gen::measure`]), which a routed
    /// function writes, or two names a call passes to parameters its callee relates
    /// ([`Gen::arguments`]). Tier 1 relates the values of a function of at most
    /// `RELATIONAL_LIMIT` variables, and keeps each one's bounds alone past that
    /// (`octagon.rs`), so such a function stays small, and one that does not is generated
    /// again ([`checked`]).
    fn relates(&self) -> bool {
        self.mode == Mode::Refined && (self.recursion.is_some() || self.small || self.routed)
    }

    /// Ends a scope: each binding of it nobody read is discarded on purpose before the block
    /// leaves, and a `var` nobody assigned becomes a `val` when it is printed.
    fn close(&mut self, stmts: &mut Vec<S>, ended: bool) {
        let ids = self.scopes.pop().unwrap_or_default();
        let at = if ended {
            stmts.len().saturating_sub(1)
        } else {
            stmts.len()
        };
        for id in ids.into_iter().rev() {
            // A pattern's binding nobody read is written `_` in its pattern instead.
            if !self.binds[id].read && !matches!(self.binds[id].kind, Kind::Param | Kind::Pattern) {
                self.binds[id].read = true;
                stmts.insert(at, S::Discard(E::name(&self.binds[id].name)));
            }
        }
    }

    fn statement(&mut self, depth: u32) -> Vec<S> {
        self.cost += self.mult;
        let m = self.mark();
        let roll = self.rng.below(101);
        let mut out = match roll {
            0..=29 => self.binding(depth),
            30..=49 => self.assignment(),
            50..=53 if depth < 3 => self.if_statement(depth),
            54..=58 if depth < 3 => self.match_statement(depth),
            59..=68 if depth < 3 && self.loops < 2 => self.loop_statement(depth),
            69..=76 => self.guard_statement(),
            77..=85 => self.call_statement(),
            86..=88 => {
                let ty = self.ty(1);
                let e = self.value(&ty, 1);
                let mut out = self.flush();
                out.push(S::Discard(e));
                out
            }
            89..=94 if depth > 0 => {
                // A function that returns an array is rarer than the other places of an array
                // of no type, so its return takes a share of its own.
                let leave = match self.leaving_return() {
                    Some(s) => s,
                    None => self.leave(),
                };
                let mut out = self.flush();
                out.push(leave);
                out
            }
            95..=96 if depth > 0 => self.leaving_binding(),
            97..=98 if depth > 0 => self.leaving_value(),
            99..=100 if depth > 0 => self.leaving_aggregate(),
            _ => self.binding(depth),
        };
        if out.is_empty() {
            self.restore(m);
            out = self.binding(depth);
        }
        out
    }

    /// `if c { return a } else { return b }`, a value whose every branch leaves, in a function
    /// with a result type; none in one without.
    fn leaving_if(&mut self) -> Option<E> {
        let t = self.current.as_ref().and_then(|s| s.ret.clone())?;
        let r = self.current.as_ref().and_then(|s| s.ret_range);
        let cond = self.condition(1);
        let a = E::Return(Box::new(self.default_of(&t, r)));
        let b = E::Return(Box::new(self.default_of(&t, r)));
        Some(E::If(Box::new(cond), Box::new(a), Box::new(b)))
    }

    /// Which bindings count as read, to compare with after a value is generated.
    /// Which bindings are read, and which assigned, so far.
    fn reads(&self) -> Vec<(bool, bool)> {
        self.binds.iter().map(|b| (b.read, b.assigned)).collect()
    }

    /// Takes back the reads and the assignments counted since `before` that `kept` and the
    /// pending guards do not hold: a part of a generated value was replaced, and a binding only
    /// that part read is still unread, so its scope discards it when it closes (`E0218`), and a
    /// `var` only a `mut` argument of that part assigned is still unassigned, so it is printed
    /// a `val` (`E0219`).
    fn forget_reads(&mut self, before: &[(bool, bool)], kept: &E) {
        for (id, &(read, assigned)) in before.iter().enumerate() {
            let name = [self.binds[id].name.clone()];
            if !read && self.binds[id].read {
                let held = Gen::reads_any(kept, &name)
                    || self.pending.iter().any(|c| Gen::reads_any(c, &name));
                if !held {
                    self.binds[id].read = false;
                }
            }
            if !assigned && self.binds[id].assigned && !passes_mut(kept, &name[0]) {
                self.binds[id].assigned = false;
            }
        }
    }

    /// A statement whose value holds a value whose every branch leaves, as an operand, an
    /// element or an argument, so that it leaves where it stands (`core-calculus.md`, item 6).
    fn leaving_value(&mut self) -> Vec<S> {
        let Some(leave) = self.leaving_if() else {
            return Vec::new();
        };
        // An argument comes up most: a call that takes one is not always there to write.
        let s = match self.rng.below(5) {
            0 => {
                let x = self.value(&Ty::Int(U8), 1);
                S::Discard(E::bin(Op::Add, x, leave))
            }
            1 if self.rng.chance(50) => S::Discard(E::Array(vec![leave])),
            1 => {
                let x = self.value(&Ty::Int(U8), 1);
                S::Discard(E::Array(vec![leave, x]))
            }
            _ => {
                let sigs: Vec<Sig> = self
                    .sigs
                    .iter()
                    .filter(|s| {
                        s.params.iter().any(|p| !p.is_mut)
                            && self.cost + self.mult * s.cost <= COST_BUDGET
                    })
                    .cloned()
                    .collect();
                if sigs.is_empty() {
                    return Vec::new();
                }
                let sig = self.rng.pick(&sigs).clone();
                let read = self.reads();
                let Some(E::Call(name, mut args)) = self.arguments(&sig, false, 0) else {
                    return Vec::new();
                };
                let Some(k) = sig.params.iter().position(|p| !p.is_mut) else {
                    return Vec::new();
                };
                // No argument names a place the call passes as `mut` (`E0207`), and the value
                // that leaves was generated before the call chose its places.
                let passed: Vec<String> = args
                    .iter()
                    .filter(|(is_mut, _)| *is_mut)
                    .filter_map(|(_, a)| self.root(a))
                    .map(|id| self.binds[id].name.clone())
                    .collect();
                if Gen::reads_any(&leave, &passed) {
                    return Vec::new();
                }
                args[k].1 = leave;
                self.cost += self.mult * sig.cost;
                let call = E::Call(name, args);
                self.forget_reads(&read, &call);
                match sig.ret {
                    Some(_) => S::Discard(call),
                    None => S::Expr(call),
                }
            }
        };
        let mut out = self.flush();
        out.push(s);
        out
    }

    /// An array of `n` elements of type `elem` of which each gives no value: `[leave]`,
    /// `[leave; n]`, or such an array of such arrays (`core-calculus.md`, item 6). None for no
    /// elements, whose array is the value `[]`, or in a function without a result type.
    fn no_type_array(&mut self, n: u32, elem: &Ty) -> Option<E> {
        if n == 0 {
            return None;
        }
        let x = match elem {
            Ty::Array(m, inner) if *m > 0 && self.rng.chance(30) => {
                self.no_type_array(*m, inner)?
            }
            _ => self.leaving_if()?,
        };
        Some(if n <= 3 && self.rng.chance(60) {
            E::Array(vec![x; n as usize])
        } else {
            E::Repeat(Box::new(x), n)
        })
    }

    /// Now and then, in a function that returns an array, `return [leave]`: an array of no type
    /// as a returned value (`core-calculus.md`, item 6).
    fn leaving_return(&mut self) -> Option<S> {
        let Some(Ty::Array(n, elem)) = self.current.as_ref().and_then(|s| s.ret.clone()) else {
            return None;
        };
        if n == 0 || !self.rng.chance(70) {
            return None;
        }
        Some(S::Return(Some(self.no_type_array(n, &elem)?)))
    }

    /// A statement that holds an array of no type where a value stands: as a returned value, an
    /// assigned value, a struct's or a variant's field, an element beside a value, or the value
    /// of a repeat of no copies, so that it leaves where it stands (`core-calculus.md`, item 6).
    fn leaving_aggregate(&mut self) -> Vec<S> {
        let Some(s) = self.aggregate_statement() else {
            return Vec::new();
        };
        let mut out = self.flush();
        out.push(s);
        out
    }

    /// The array types of at least one element that `t` holds, itself included, through arrays
    /// and struct fields, as deep as a place reaches.
    fn array_types(&self, t: &Ty, depth: usize, out: &mut Vec<Ty>) {
        if depth >= 4 {
            return;
        }
        match t {
            Ty::Array(n, inner) if *n > 0 => {
                out.push(t.clone());
                self.array_types(inner, depth + 1, out);
            }
            Ty::Struct(name) => {
                for f in self.fields_of(name) {
                    if f.refine.is_none() {
                        self.array_types(&f.ty, depth + 1, out);
                    }
                }
            }
            Ty::Array(..) | Ty::Int(_) | Ty::Bool | Ty::Enum(_) => {}
        }
    }

    /// The statement [`Gen::leaving_aggregate`] adds, at a position the function and its scope
    /// have: none in a function without a result type.
    fn aggregate_statement(&mut self) -> Option<S> {
        let array_field = |fields: &[GField]| -> Vec<usize> {
            (0..fields.len())
                .filter(|&k| matches!(fields[k].ty, Ty::Array(n, _) if n > 0))
                .collect()
        };
        self.current.as_ref().and_then(|s| s.ret.as_ref())?;
        let ret = self.current.as_ref().and_then(|s| s.ret.clone());
        // The array types of the places a statement may assign.
        let mut places = Vec::new();
        for id in self.visible() {
            if matches!(self.binds[id].kind, Kind::Var | Kind::MutParam)
                && !self.frozen.contains(&id)
            {
                self.array_types(&self.binds[id].ty.clone(), 0, &mut places);
            }
        }
        let has_field = self
            .structs
            .iter()
            .any(|s| !array_field(&s.fields).is_empty());
        let has_payload = self
            .enums
            .iter()
            .any(|e| e.variants.iter().any(|(_, f)| !array_field(f).is_empty()));
        // The places a function or a program must have a type for come up three times each,
        // since few have one; the two any function has, once.
        let kinds: Vec<u32> = [
            (matches!(ret, Some(Ty::Array(n, _)) if n > 0), 3),
            (!places.is_empty(), 3),
            (has_field, 3),
            (has_payload, 5),
            (true, 1),
            (true, 1),
        ]
        .iter()
        .enumerate()
        .filter(|(_, (on, _))| *on)
        .flat_map(|(k, (_, times))| std::iter::repeat_n(k as u32, *times))
        .collect();
        match *self.rng.pick(&kinds) {
            0 => {
                let Some(Ty::Array(n, elem)) = ret else {
                    return None;
                };
                Some(S::Return(Some(self.no_type_array(n, &elem)?)))
            }
            1 => {
                let t = self.rng.pick(&places).clone();
                let (id, place) = self.place(Some(&t))?;
                let Ty::Array(n, elem) = t else {
                    return None;
                };
                let value = self.no_type_array(n, &elem)?;
                self.binds[id].assigned = true;
                Some(S::Assign(place, "=", value))
            }
            2 => {
                let names: Vec<String> = self
                    .structs
                    .iter()
                    .filter(|s| !array_field(&s.fields).is_empty())
                    .map(|s| s.name.clone())
                    .collect();
                if names.is_empty() {
                    return None;
                }
                let name = self.rng.pick(&names).clone();
                let fields = self.fields_of(&name);
                let k = *self.rng.pick(&array_field(&fields));
                let Ty::Array(n, elem) = &fields[k].ty else {
                    return None;
                };
                let leave = self.no_type_array(*n, elem)?;
                let read = self.reads();
                let E::Construct(_, mut values) = self.construct(&name, 1) else {
                    return None;
                };
                values[k].1 = leave;
                let built = E::Construct(name, values);
                self.forget_reads(&read, &built);
                Some(S::Discard(built))
            }
            3 => {
                let variants: Vec<(String, String, Vec<GField>)> = self
                    .enums
                    .iter()
                    .flat_map(|e| {
                        e.variants
                            .iter()
                            .filter(|(_, fields)| !array_field(fields).is_empty())
                            .map(|(v, fields)| (e.name.clone(), v.clone(), fields.clone()))
                    })
                    .collect();
                if variants.is_empty() {
                    return None;
                }
                let (name, v, fields) = self.rng.pick(&variants).clone();
                let k = *self.rng.pick(&array_field(&fields));
                let mut values = Vec::new();
                for (j, f) in fields.iter().enumerate() {
                    let x = match (&f.ty, f.refine) {
                        (Ty::Array(n, elem), _) if j == k => self.no_type_array(*n, elem)?,
                        (Ty::Int(_), Some(r)) => self.refined_value(r),
                        (Ty::Array(n, _), Some(r)) => self.refined_array(*n, r),
                        (ty, _) => self.value(ty, 1),
                    };
                    values.push((f.name.clone(), x));
                }
                Some(S::Discard(E::Variant(name, v, values)))
            }
            4 => {
                // An array of no type beside arrays of a type: `[[x], [leave]]`.
                let n = 1 + self.rng.below(2) as u32;
                let inner = Ty::Array(n, Box::new(Ty::Int(U8)));
                let len = 1 + self.rng.below(3) as usize;
                let k = self.rng.below(len as u64) as usize;
                // The arrays of a type beside it share one machine type, as the elements of
                // any array literal do (`E0222`): the array of no type holds no integer.
                self.hulls.push(None);
                let mut items = Vec::new();
                for j in 0..len {
                    items.push(if j == k {
                        self.no_type_array(n, &Ty::Int(U8))
                    } else {
                        Some(self.value(&inner, 1))
                    });
                }
                let hull = self.hulls.pop().flatten();
                let items: Vec<E> = items.into_iter().collect::<Option<_>>()?;
                if hull.is_some_and(|h| !h.fits()) {
                    return None;
                }
                Some(S::Discard(E::Array(items)))
            }
            _ => {
                // A repeat of no copies evaluates its value once, and leaves where it does.
                let value = if self.rng.chance(50) {
                    self.leaving_if()?
                } else {
                    self.no_type_array(1, &Ty::Int(U8))?
                };
                let repeat = E::Repeat(Box::new(value), 0);
                Some(S::Discard(if self.rng.chance(50) {
                    E::Len(Box::new(repeat))
                } else {
                    repeat
                }))
            }
        }
    }

    /// `val v: T = if c { return a } else { return b }`, then a read of `v` that never runs: a
    /// binding whose initializer's every branch leaves, so that it has no value
    /// (`core-calculus.md`, item 6). None in a function without a result type.
    fn leaving_binding(&mut self) -> Vec<S> {
        let Some(init) = self.leaving_if() else {
            return Vec::new();
        };
        let ty = self.ty(1);
        let mut out = self.flush();
        let name = self.fresh("v");
        let id = self.declare(name.clone(), ty.clone(), Kind::Val, None);
        self.binds[id].read = true;
        out.push(S::Bind(id, Some(ty.to_string()), init));
        out.push(S::Discard(E::name(&name)));
        out
    }

    fn binding(&mut self, depth: u32) -> Vec<S> {
        if self.rng.chance(20) {
            let m = self.mark();
            if let Some((ty, init)) = self.inferred(depth) {
                let kind = if self.rng.chance(50) {
                    Kind::Var
                } else {
                    Kind::Val
                };
                let mut out = self.flush();
                let name = self.fresh("v");
                let id = self.declare(name, ty, kind, None);
                self.initialized(id, &init);
                out.push(S::Bind(id, None, init));
                return out;
            }
            self.restore(m);
        }
        let ty = self.ty(0);
        let mut range = None;
        let mut ty_text = ty.to_string();
        let m = self.mark();
        let init = match &ty {
            Ty::Int(t) if self.mode == Mode::Refined && self.rng.chance(35) => {
                match self.refined_init(*t) {
                    Some((e, r)) => {
                        ty_text = format!("{}[{}..={}]", t.name, r.lo, r.hi);
                        range = Some(r);
                        e
                    }
                    None => {
                        self.restore(m);
                        self.full(&ty, depth)
                    }
                }
            }
            // Literals alone under a bit operation, an `i64` that the binding's type holds.
            Ty::Int(t) if self.rng.chance(4) => match self.literal_bits_into(*t) {
                Some(e) => e,
                None => self.full(&ty, depth),
            },
            Ty::Int(t) if self.guarded() && self.rng.chance(30) => {
                match self.guarded_narrowing(*t) {
                    Some(e) => e,
                    None => {
                        self.restore(m);
                        self.full(&ty, depth)
                    }
                }
            }
            _ => self.full(&ty, depth),
        };
        let kind = if range.is_none() && self.rng.chance(50) {
            Kind::Var
        } else {
            Kind::Val
        };
        let mut out = self.flush();
        let name = self.fresh("v");
        let id = self.declare(name, ty, kind, range);
        self.initialized(id, &init);
        out.push(S::Bind(id, Some(ty_text), init));
        out
    }

    /// The initializer of a binding that states no type, with the type it takes
    /// (`core-calculus.md` item 5): its integer operands' one type, `i64` for literals alone, or
    /// `bool`. None when the operands have several types, which needs a stated type (`E0212`),
    /// or when the value cannot land in the type.
    fn inferred(&mut self, depth: u32) -> Option<(Ty, E)> {
        // Literals alone under a bit operation: a binding that states no type gives them
        // none, so they are an `i64`, and so is the binding.
        if self.rng.chance(4) {
            return Some((Ty::Int(I64), self.literal_bits(I64).e));
        }
        if self.rng.chance(25) {
            return Some((Ty::Bool, self.bool_expr(depth)));
        }
        if !self.structs.is_empty() && self.rng.chance(20) {
            let k = self.rng.below(self.structs.len() as u64) as usize;
            let name = self.structs[k].name.clone();
            return Some((Ty::Struct(name.clone()), self.construct(&name, depth)));
        }
        let g = self.int_expr(Want::Any, depth);
        let t = match g.cls {
            Cls::One(t) => t,
            Cls::Lit => I64,
            Cls::Mixed(_) => return None,
        };
        (g.r.meets(t.range())
            && g.k.is_none_or(|v| t.range().holds(v))
            && Self::closed(&g, false)
            && self.may_fit(&g.e, t))
        .then_some((Ty::Int(t), g.e))
    }

    /// `x + k` or `x - k`, guarded so that it fits `t`; no guard when `x`'s range already makes
    /// it fit.
    fn guarded_narrowing(&mut self, t: IntT) -> Option<E> {
        let (x, r, _) = self.int_name(None, false)?;
        let k = Num::new(false, 1 + u128::from(self.rng.below(20)));
        let (op, guard, limit) = if self.rng.chance(50) {
            (Op::Add, Op::Le, t.max().sub(k)?)
        } else {
            (Op::Sub, Op::Ge, t.min().add(k)?)
        };
        let fits = match op {
            Op::Add => r.hi <= limit,
            _ => r.lo >= limit,
        };
        if !fits && !self.state(E::bin(guard, x.clone(), E::num(limit))) {
            return None;
        }
        Some(E::bin(op, x, E::num(k)))
    }

    /// An initializer Tier 1 proves inside a refinement of `t`, and the refinement.
    fn refined_init(&mut self, t: IntT) -> Option<(E, R)> {
        match self.rng.below(3) {
            0 if !self.safe.is_empty() => {
                let (e, max) = self.rng.pick(&self.safe).clone();
                let r = R {
                    lo: Num::ZERO,
                    hi: Num::new(false, max),
                };
                (t.range().holds(r.hi)).then_some((e, r))
            }
            1 => {
                let k = 1 + u128::from(self.rng.below(16));
                self.proven_rest(k)
            }
            _ => {
                let (x, _, u) = self.int_name(None, false)?;
                // The guard's literals take the type of `x` (`core-calculus.md`, item 5), and
                // one outside it is an error (`E0233`): the range lies in both types, which
                // share 0 at least.
                let both = t.range().meet(u.range())?;
                let lo = self.value_in(both);
                let width = Num::new(false, u128::from(self.rng.below(200)));
                let hi = lo.add(width)?.min(both.hi);
                let guard = E::bin(
                    Op::And,
                    E::bin(Op::Ge, x.clone(), E::num(lo)),
                    E::bin(Op::Le, x.clone(), E::num(hi)),
                );
                self.state(guard).then_some((x, R { lo, hi }))
            }
        }
    }

    fn assignment(&mut self) -> Vec<S> {
        let Some((id, place)) = self.place(None) else {
            return Vec::new();
        };
        let ty = self.place_ty(id, &place);
        let refine = self.place_refine(id, &place);
        let (op, value) = match (&ty, refine) {
            // A refined field takes a value proven inside its refinement, and an array whose
            // elements are refined, elements proven so.
            (Ty::Int(_), Some(r)) => ("=", self.refined_value(r)),
            (Ty::Array(n, _), Some(r)) => ("=", self.refined_array(*n, r)),
            // Literals alone under a bit operation, an `i64` that the place's type holds.
            (Ty::Int(t), None) if self.rng.chance(5) => match self.literal_bits_into(*t) {
                Some(e) => ("=", e),
                None => return Vec::new(),
            },
            (Ty::Int(t), None) if self.rng.chance(50) => {
                let place_range = match &place {
                    E::Name(_) => self.binds[id].range.unwrap_or(t.range()),
                    _ => t.range(),
                };
                match self.rng.below(10) {
                    0..=5 => {
                        let op = *self
                            .rng
                            .pick(&[Op::Add, Op::Sub, Op::Mul, Op::Div, Op::Rem]);
                        let mut v = self.int_expr(Want::Any, 1);
                        if t.bits != 128 {
                            v = self.mixed_side(v);
                        }
                        if matches!(op, Op::Div | Op::Rem) {
                            v = self.divisor(v, false);
                        }
                        let fits = t.bits == 128
                            || v.cls.wide().is_some()
                            || arithmetic(op, place_range, v.r)
                                .is_some_and(|r| r.hull(place_range).hull(v.r).fits());
                        // A 128-bit place beside a value taken as the other 128-bit type is
                        // `E0222` (`core-calculus.md`, item 4): the place counts as its type.
                        let pair = !Cls::One(*t).adds_to(v.cls);
                        // `p op= v` is one expression of the place and the value, whose type
                        // their literals take (`Gen::joined_lit`).
                        let typed = Self::joined_lit(Cls::One(*t).join(v.cls), None, v.lit);
                        if !fits || pair || typed.is_none() {
                            return Vec::new();
                        }
                        (compound(op), v.e)
                    }
                    6..=7 => {
                        let op = *self.rng.pick(&[Op::BitAnd, Op::BitOr, Op::BitXor]);
                        (compound(op), self.int_expr(Want::Exact(*t), 1).e)
                    }
                    _ => {
                        let op = if self.rng.chance(50) {
                            Op::Shl
                        } else {
                            Op::Shr
                        };
                        let k = u128::from(self.rng.next()) % u128::from(t.bits);
                        (compound(op), E::Lit(k.to_string()))
                    }
                }
            }
            _ => ("=", self.full(&ty, 1)),
        };
        self.assign(id, place, &ty, op, value)
    }

    /// The assignment `place op value` to binding `id`, of type `ty`, its value generated, with
    /// the conditions its value needs before it; nothing where the value always traps.
    fn assign(&mut self, id: usize, place: E, ty: &Ty, op: &'static str, value: E) -> Vec<S> {
        if let (E::Name(_), Ty::Int(t)) = (&place, ty) {
            let now = self.known_range(id, *t);
            let then = match op {
                "=" => self.fact(&value),
                "+=" => self.fact(&value).and_then(|v| arithmetic(Op::Add, now, v)),
                "-=" => self.fact(&value).and_then(|v| arithmetic(Op::Sub, now, v)),
                "*=" => self.fact(&value).and_then(|v| arithmetic(Op::Mul, now, v)),
                "<<=" => constant(&value)
                    .and_then(|k| 1u128.checked_shl(u32::try_from(k.mag).ok()?))
                    .and_then(|p| arithmetic(Op::Mul, now, R::point(Num::new(false, p)))),
                _ => None,
            };
            // A value known to lie wholly outside the place's type always traps (`E0508`).
            if then.is_some_and(|r| !r.meets(t.range())) {
                return Vec::new();
            }
            self.binds[id].known = then.and_then(|r| r.meet(t.range()));
        }
        self.binds[id].assigned = true;
        // The place changes once the value is evaluated, after every condition of the value.
        self.pending.change(id);
        let mut out = self.flush();
        out.push(S::Assign(place, op, value));
        out
    }

    /// An `if`, now and then with `else if`s: each condition of the chain is generated first, so
    /// that what they need is guarded before the whole statement.
    fn if_statement(&mut self, depth: u32) -> Vec<S> {
        let mut conds = vec![self.condition(0)];
        while conds.len() < 4 && self.rng.chance(25) {
            conds.push(self.condition(0));
        }
        let mut out = self.flush();
        let mut els = self
            .rng
            .chance(50)
            .then(|| self.block(depth + 1, None, Vec::new(), None));
        while let Some(cond) = conds.pop() {
            let then = self.block(depth + 1, None, Vec::new(), None);
            let s = S::If(cond, then, els);
            if conds.is_empty() {
                out.push(s);
                break;
            }
            els = Some(Block {
                stmts: vec![s],
                tail: None,
            });
        }
        out
    }

    fn loop_statement(&mut self, depth: u32) -> Vec<S> {
        let up = self.rng.chance(70);
        let t = *self.rng.pick(&[
            INTS[0], INTS[1], INTS[2], INTS[3], INTS[5], INTS[5], INTS[6], INTS[7], INTS[8],
            INTS[9],
        ]);
        let bound: u64 = if self.rng.chance(5) {
            0
        } else {
            1 + self.rng.below(5)
        };
        if self.cost + self.mult * bound.max(1) * 4 > COST_BUDGET {
            return Vec::new();
        }
        // A condition beside the counter's, which reads no counter and calls nothing.
        let more = self.rng.chance(20).then(|| {
            self.no_calls = true;
            let more = self.bool_expr(1);
            self.no_calls = false;
            more
        });
        let name = self.fresh("c");
        let c = E::name(&name);
        let init = if up { 0 } else { bound };
        let id = self.declare(name, Ty::Int(t), Kind::Counter, None);
        self.binds[id].read = true;
        self.binds[id].assigned = true;
        let mut cond = if up {
            E::bin(Op::Lt, c.clone(), E::Lit(bound.to_string()))
        } else {
            E::bin(Op::Gt, c.clone(), E::Lit("0".into()))
        };
        if let Some(more) = more {
            cond = E::bin(Op::And, cond, more);
        }
        // Now and then a candidate that can trap, in the condition or as a guard of the body.
        let mut first = Vec::new();
        if let Some(trapping) = self.trapping_candidate() {
            if self.rules.chance(50) {
                cond = E::bin(Op::And, cond, trapping);
            } else {
                let leave = if self.rules.chance(50) {
                    S::Continue
                } else {
                    S::Break
                };
                first.push(S::Guard(
                    trapping,
                    Block {
                        stmts: vec![leave],
                        tail: None,
                    },
                ));
            }
        }
        let before = self.no_candidate(&mut cond, &mut first);
        let mut clauses = Vec::new();
        let invariant = self.mode == Mode::Refined && self.rng.chance(50);
        if self.mode == Mode::Refined {
            if invariant {
                // A signed counter needs its lower bound written: the loop's text gives none.
                clauses.push(if t.signed {
                    format!("invariant {0} >= 0 and {0} <= {1}", c.marked(), bound)
                } else {
                    format!("invariant {} <= {}", c.marked(), bound)
                });
            }
            // In a routed function, now and then an invariant outside the fragment on a loop with a
            // body, which may leave or trap, split between the counter's first value at a head and
            // its second, so that a run takes both ways where the loop goes round once.
            if self.routed && bound > 0 && self.rng.chance(50) {
                let (first, k) = if up { (0, 0) } else { (bound, bound - 1) };
                let split = Split {
                    k: Num::new(false, u128::from(k)),
                    arm: Num::new(false, u128::from(first)),
                    fails_on: None,
                };
                let held = self.holding(&c.marked(), split);
                clauses.push(format!("invariant {}", held));
            }
            if self.rng.chance(60) {
                clauses.push(if up {
                    format!("decreases {} - {}", bound, c.marked())
                } else {
                    format!("decreases {}", c.marked())
                });
            }
        }
        let mut out = self.flush();
        out.extend(before);
        out.push(S::Bind(
            id,
            Some(t.name.to_string()),
            E::Lit(init.to_string()),
        ));
        let step = S::Assign(c.clone(), if up { "+=" } else { "-=" }, E::Lit("1".into()));
        // After the step the counter lies in 1 ..= bound going up, 0 ..= bound - 1 going down, as
        // far as Tier 1 can tell: the loop's condition bounds it on one side only, its type or an
        // invariant on the other.
        let saved = self.safe.len();
        if bound > 0 && (invariant || (up && !t.signed)) {
            let max = u128::from(bound) - 1;
            if up {
                self.safe
                    .push((E::bin(Op::Sub, c.clone(), E::Lit("1".into())), max));
                self.safe.push((c.clone(), max + 1));
            } else {
                self.safe.push((c.clone(), max));
            }
        }
        self.loops += 1;
        let mult = self.mult;
        self.mult *= bound.max(1);
        // In the body, after the step, and then after the loop.
        let most = Num::new(false, u128::from(bound));
        let one = Num::small(1);
        self.binds[id].known = if up {
            Some(R { lo: one, hi: most })
        } else {
            most.sub(one).map(|hi| R { lo: Num::ZERO, hi })
        }
        .filter(|r| r.lo <= r.hi);
        first.insert(0, step);
        // A loop whose condition the generator knows is false on entry never runs, as Tier 1
        // knows too: after it the counter holds its first value, and every binding what it held
        // before the loop, whatever the body assigns. The body is written all the same.
        let body_known = self.binds[id].known;
        self.binds[id].known = Some(R::point(Num::new(false, u128::from(init))));
        let never = self.truth(&cond) == Some(false);
        let before: Vec<Option<R>> = self.binds.iter().map(|b| b.known).collect();
        self.binds[id].known = body_known;
        let body = self.block(depth + 1, None, first, None);
        if never {
            for (b, known) in self.binds.iter_mut().zip(before) {
                b.known = known;
            }
        } else {
            self.binds[id].known = Some(R {
                lo: Num::ZERO,
                hi: most,
            });
        }
        self.mult = mult;
        self.loops -= 1;
        self.safe.truncate(saved);
        out.push(S::While(cond, clauses, body));
        out
    }

    /// Now and then `k % x < k + 1` over an integer binding `x` in scope that nothing guards,
    /// no loop's counter: true wherever it does not trap, and trapping where `x` is 0. As a
    /// loop's candidate it holds only where its divisor is proven not 0 without it
    /// (`ghost-contracts-and-totality.md`, item 2, "Facts at a loop head"); the nightly runs
    /// found Tier 1 proving such a divisor from the candidate itself. None for a binding known
    /// to be 0, whose remainder would always trap.
    fn trapping_candidate(&mut self) -> Option<E> {
        if !self.rules.chance(15) {
            return None;
        }
        let ids: Vec<usize> = self
            .visible()
            .into_iter()
            .filter(|&id| {
                let b = &self.binds[id];
                match b.ty {
                    Ty::Int(t) => {
                        b.kind != Kind::Counter && self.known_range(id, t) != R::point(Num::ZERO)
                    }
                    _ => false,
                }
            })
            .collect();
        if ids.is_empty() {
            return None;
        }
        let id = ids[self.rules.below(ids.len() as u64) as usize];
        let k = 1 + self.rules.below(9);
        let x = self.read(id);
        Some(E::bin(
            Op::Lt,
            E::bin(Op::Rem, E::Lit(k.to_string()), x),
            E::Lit((k + 1).to_string()),
        ))
    }

    /// Now and then, from a stream of its own, a conjunct of a loop's condition or a guard of its
    /// body that is no candidate by its syntax (`ghost-contracts-and-totality.md`, item 2,
    /// `loop-candidates-by-syntax`), of each form the reviews of pull request 182 found Tier 1
    /// holding as a fact at a loop's head:
    /// - an `if` that leaves on one branch, in the condition or in a guard: by `break` or
    ///   `continue`, which in a condition leave the loop around it, so only a loop inside a loop
    ///   has them there, and then mostly `break` (the review's d1); by `return`; or at `todo` or
    ///   `unreachable`;
    /// - a call whose `ensures` bounds its argument, of a function written for it that returns
    ///   only where that holds, and which the loop's exit never calls; in a refined program only,
    ///   since a plain one has no contracts;
    /// - a guard `y >= 256 and b % 4 <= 1` whose remainder reads a binding of its own the round
    ///   assigns just before it, and sets to 0 after, so that the remainder is a candidate the
    ///   head holds, and whose `else` narrows `y` into `u8`, which only the left conjunct
    ///   bounds: Fable's review of pull request 182 found the head's fact of such a remainder
    ///   deciding the `else` (`no-site-value-from-another-evaluation`).
    ///
    /// The reviews' b2, an `if` whose branch assigns, is no condition at all now: a condition
    /// changes nothing (`core-calculus.md`, item 10), and the checker refuses one that does.
    ///
    /// Each reads a binding in scope, so that a fact Tier 1 wrongly held there would prove a
    /// check some run fails. The statements to write before the loop come back; `cond` takes the
    /// conjunct, and `first` the guard and the body's first statements, after the step.
    fn no_candidate(&mut self, cond: &mut E, first: &mut Vec<S>) -> Vec<S> {
        let mut before = Vec::new();
        if !self.no_candidates.chance(NO_CANDIDATE_CHANCE) {
            return before;
        }
        let ints: Vec<(usize, IntT)> = self
            .visible()
            .into_iter()
            .filter_map(|id| match self.binds[id].ty {
                Ty::Int(t) if self.binds[id].kind != Kind::Counter => Some((id, t)),
                _ => None,
            })
            .collect();
        if ints.is_empty() {
            return before;
        }
        let (x, t) = ints[self.no_candidates.below(ints.len() as u64) as usize];
        let zero = || E::Lit("0".to_string());
        // A contract is the refined mode's alone, so a plain program's call is a leaving one.
        let pick = match self.no_candidates.below(4) {
            3 if self.mode != Mode::Refined => 0,
            pick => pick,
        };
        // The `if`'s test, for the forms that write one: reading `x` marks it read, so a form
        // that does not write it does not make it.
        let test = |fx: &mut Gen| {
            let k = fx.no_candidates.below(10);
            E::bin(Op::Gt, fx.read(x), E::Lit(k.to_string()))
        };
        match pick {
            0 | 1 => {
                let in_guard = pick == 1;
                let nested = !in_guard && self.loops > 0;
                let leave = if nested && self.no_candidates.chance(50) {
                    E::Leave("break")
                } else {
                    let mut leaves = vec![
                        E::Builtin("todo", "not handled".into()),
                        E::Builtin("unreachable", "ruled out".into()),
                    ];
                    if in_guard || nested {
                        leaves.push(E::Leave("break"));
                        leaves.push(E::Leave("continue"));
                    }
                    let ret = self
                        .current
                        .as_ref()
                        .and_then(|s| s.ret.clone().map(|t| (t, s.ret_range)));
                    if let Some((t, r)) = ret {
                        leaves.push(E::Return(Box::new(self.default_of(&t, r))));
                    }
                    let k = self.no_candidates.below(leaves.len() as u64) as usize;
                    leaves.swap_remove(k)
                };
                let conj = E::bin(
                    Op::Eq,
                    E::If(Box::new(test(self)), Box::new(leave), Box::new(zero())),
                    zero(),
                );
                if in_guard {
                    let leave = if self.no_candidates.chance(50) {
                        S::Continue
                    } else {
                        S::Break
                    };
                    first.push(S::Guard(
                        conj,
                        Block {
                            stmts: vec![leave],
                            tail: None,
                        },
                    ));
                } else {
                    *cond = E::bin(Op::And, cond.clone(), conj);
                }
            }
            2 => {
                // A binding wider than a byte, whose range holds 255 and 256, so that the guard's
                // left conjunct decides whether its `else` narrows it into a byte without a trap.
                let (byte_max, past) = (Num::small(255), Num::small(256));
                let wide: Vec<usize> = ints
                    .iter()
                    .filter(|(id, t)| {
                        let r = self.known_range(*id, *t);
                        t.bits > 8 && r.lo <= byte_max && past <= r.hi
                    })
                    .map(|(id, _)| *id)
                    .collect();
                if wide.is_empty() {
                    return before;
                }
                let y = wide[self.no_candidates.below(wide.len() as u64) as usize];
                let byte = INTS[0];
                let own = |fx: &mut Gen, kind: Kind| {
                    fx.helper_bindings += 1;
                    let name = format!("lc{}", fx.helper_bindings);
                    fx.binds.push(Binding {
                        name: name.clone(),
                        ty: Ty::Int(byte),
                        kind,
                        range: None,
                        known: None,
                        elements: None,
                        read: true,
                        assigned: kind == Kind::Var,
                    });
                    (fx.binds.len() - 1, name)
                };
                let (b_id, b) = own(self, Kind::Var);
                let (z_id, z) = own(self, Kind::Val);
                before.push(S::Bind(b_id, Some(byte.name.to_string()), zero()));
                let bytes: Vec<usize> = ints
                    .iter()
                    .filter(|(_, t)| *t == byte)
                    .map(|(id, _)| *id)
                    .collect();
                let value = if bytes.is_empty() {
                    E::Lit(self.no_candidates.below(256).to_string())
                } else {
                    let id = bytes[self.no_candidates.below(bytes.len() as u64) as usize];
                    self.read(id)
                };
                first.push(S::Assign(E::name(&b), "=", value));
                let wide_enough = E::bin(Op::Ge, self.read(y), E::Lit("256".into()));
                let small_rem = E::bin(
                    Op::Le,
                    E::bin(Op::Rem, E::name(&b), E::Lit("4".into())),
                    E::Lit("1".into()),
                );
                let narrowed = self.read(y);
                first.push(S::Guard(
                    E::bin(Op::And, wide_enough, small_rem),
                    Block {
                        stmts: vec![
                            S::Bind(z_id, Some(byte.name.to_string()), narrowed),
                            S::Discard(E::name(&z)),
                            S::Break,
                        ],
                        tail: None,
                    },
                ));
                first.push(S::Assign(E::name(&b), "=", zero()));
            }
            _ => {
                let name = format!("pin{}", self.helpers.len());
                // Every integer type holds 0 to 99.
                let bound = self.no_candidates.below(100);
                self.helpers.push(format!(
                    "fn {0}(v: {1}) -> {1}\n  ensures v <= {2} and result == v\n{{\n  guard v <= {2} else {{\n    todo(\"past {2}\")\n  }}\n  v\n}}\n",
                    name, t.name, bound
                ));
                let call = E::Call(name, vec![(false, self.read(x))]);
                *cond = E::bin(
                    Op::And,
                    cond.clone(),
                    E::bin(Op::Le, call, E::Lit(bound.to_string())),
                );
            }
        }
        before
    }

    fn guard_statement(&mut self) -> Vec<S> {
        let named = self.guarded() && self.rng.chance(70);
        let cond = match named.then(|| self.int_name(None, false)).flatten() {
            Some((x, r, _)) => {
                let op = *self.rng.pick(&[Op::Lt, Op::Le, Op::Gt, Op::Ge]);
                let n = self.value_in(r);
                E::bin(op, x, E::num(n))
            }
            _ => self.condition(0),
        };
        // The condition is the statement itself, written after every call it holds, so it
        // is not checked against them as a condition written before a statement is.
        self.pending.own(cond);
        self.flush()
    }

    fn call_statement(&mut self) -> Vec<S> {
        let units: Vec<Sig> = self
            .sigs
            .iter()
            .filter(|s| s.ret.is_none() && self.cost + self.mult * s.cost <= COST_BUDGET)
            .cloned()
            .collect();
        let s = if !units.is_empty() && self.rng.chance(60) {
            let sig = self.rng.pick(&units).clone();
            let m = self.mark();
            let Some(e) = self.arguments(&sig, false, 0) else {
                self.restore(m);
                return Vec::new();
            };
            self.cost += self.mult * sig.cost;
            S::Expr(e)
        } else {
            match self.call(0, |_| true) {
                Some((e, _)) => S::Discard(e),
                None => return Vec::new(),
            }
        };
        let mut out = self.flush();
        out.push(s);
        out
    }

    // ---------------------------------------------------------------- functions

    fn function(&mut self, index: usize, public: bool, role: Role) -> String {
        let routed = role != Role::Own;
        self.binds.clear();
        self.exclude.clear();
        self.pending = Hoisted::new();
        self.scopes = vec![Vec::new()];
        self.names = 0;
        self.cost = 0;
        self.mult = 1;
        self.loops = 0;
        self.recursed = false;
        self.safe.clear();
        // The routed function a refined program ends with draws from sources of its own, apart
        // from every other function's and from those of the functions written before it
        // (`Gen::module`).
        let lane = if routed { ROUTED_LANE } else { 0 };
        self.rng = stream(self.seed, index, lane);
        let name = if routed {
            routed_name(index)
        } else {
            format!("f{}", index)
        };
        let refined = self.mode == Mode::Refined;
        let mut params: Vec<Param> = Vec::new();
        // A routed function does not recurse: no call but those from outside passes it values.
        self.recursion = self
            .rng
            .chance(if refined { 20 } else { 10 })
            .then(|| 2 + self.rng.below(6))
            .filter(|_| !routed);
        // Now and then a refined function that does not recurse stays small too, so that its
        // calls may relate two names.
        self.small = refined && self.recursion.is_none() && self.rng.chance(50);
        if let Some(depth) = self.recursion {
            params.push(Param {
                name: "n".into(),
                is_mut: false,
                ty: Ty::Int(U8),
                refine: refined.then_some(Refine {
                    lo: Bnd::Lit(Num::ZERO),
                    hi: Bnd::Lit(Num::new(false, u128::from(depth))),
                    inclusive: true,
                }),
            });
        }
        for _ in 0..self.rng.below(5) {
            let k = params.len();
            // Now and then, in a refined program, an index into an array parameter before it:
            // an unsigned integer below that array's length.
            let arrays: Vec<usize> = (0..params.len())
                .filter(|&i| matches!(params[i].ty, Ty::Array(n, _) if n > 0))
                .collect();
            if refined && !arrays.is_empty() && self.rng.chance(25) {
                let t = *self
                    .rng
                    .pick(&[INTS[0], INTS[1], INTS[2], INTS[5], INTS[5]]);
                params.push(Param {
                    name: format!("p{}", k),
                    is_mut: false,
                    ty: Ty::Int(t),
                    refine: Some(Refine {
                        lo: Bnd::Lit(Num::ZERO),
                        hi: Bnd::Len(*self.rng.pick(&arrays)),
                        inclusive: false,
                    }),
                });
                continue;
            }
            let ty = self.ty(0);
            let is_mut = self.rng.chance(25);
            let refine = match (&ty, refined && !is_mut && self.rng.chance(40)) {
                (Ty::Int(t), true) => self.param_refinement(*t, &params),
                _ => None,
            };
            params.push(Param {
                name: format!("p{}", k),
                is_mut,
                ty,
                refine,
            });
        }
        // The routed function the program calls takes integers alone, of no refinement, which the
        // one called from outside passes from its own parameters.
        if role == Role::Called {
            params.clear();
            for k in 0..1 + self.rng.below(3) as usize {
                let t = *self
                    .rng
                    .pick(&[INTS[0], INTS[1], INTS[2], INTS[3], INTS[5], INTS[6]]);
                params.push(Param {
                    name: format!("p{}", k),
                    is_mut: false,
                    ty: Ty::Int(t),
                    refine: None,
                });
            }
        }
        // Now and then a function that changes an array of structs and gives an index, which
        // a caller holding such an array may index it with (`index_call`).
        let changer = role != Role::Called && !self.structs.is_empty() && self.rng.chance(30);
        if changer {
            let k = self.rng.below(self.structs.len() as u64) as usize;
            let name = self.structs[k].name.clone();
            params.push(Param {
                name: format!("p{}", params.len()),
                is_mut: true,
                ty: Ty::Array(2, Box::new(Ty::Struct(name))),
                refine: None,
            });
        }
        // A routed function's parameters are refined by literals alone, so that the calls from outside
        // of every lowest value and of every highest exist (`function_calls`): a refinement by another
        // parameter, `p2: u64[0..p1]`, leaves `p2` no value where `p1` is its lowest.
        if routed {
            for p in params.iter_mut() {
                if p.literal_range().is_none() {
                    p.refine = None;
                }
            }
        }
        // A routed function marks itself `@checked` or `@prove`, and holds a parameter of an
        // integer type whose values the calls from outside pass (`Param::domain`), which its
        // routed `requires` and `ensures` read: one is added where none is.
        let route = routed.then(|| {
            if self.rng.chance(50) {
                "checked"
            } else {
                "prove"
            }
        });
        let seen = |params: &[Param]| -> Vec<(usize, R)> {
            params
                .iter()
                .enumerate()
                .filter(|(_, p)| !p.is_mut)
                .filter_map(|(i, p)| Some((i, p.domain().filter(|r| r.lo < r.hi)?)))
                .collect()
        };
        if routed && seen(&params).is_empty() {
            let t = *self
                .rng
                .pick(&[INTS[0], INTS[1], INTS[2], INTS[3], INTS[5], INTS[6]]);
            params.push(Param {
                name: format!("p{}", params.len()),
                is_mut: false,
                ty: Ty::Int(t),
                refine: None,
            });
        }
        // The routed function called from outside passes the one the program calls a parameter of
        // its own for each of that one's, of its type and of no refinement, a distinct one for each,
        // added where none is left, so that the callee's clauses see the values the calls from outside
        // pass, each parameter's apart from the others'.
        let mut passed: Vec<usize> = Vec::new();
        if let (Role::Entry, Some(callee)) = (role, self.callee.clone()) {
            for want in callee.params {
                let own = (0..params.len()).find(|&i| {
                    let p = &params[i];
                    !passed.contains(&i) && p.ty == Ty::Int(want) && !p.is_mut && p.refine.is_none()
                });
                let i = own.unwrap_or_else(|| {
                    params.push(Param {
                        name: format!("p{}", params.len()),
                        is_mut: false,
                        ty: Ty::Int(want),
                        refine: None,
                    });
                    params.len() - 1
                });
                passed.push(i);
            }
        }
        let ret = if changer {
            Some(Ty::Int(USIZE))
        } else {
            self.rng.chance(80).then(|| self.ty(0))
        };
        let mut ret_refined = false;
        let mut ensures = Vec::new();
        let mut ret_range = None;
        if let (Some(Ty::Int(t)), true) = (&ret, refined) {
            if self.rng.chance(45) {
                let lo = self.value_in(R {
                    lo: t.min().max(Num::small(-100)),
                    hi: t.max().min(Num::small(100)),
                });
                let hi = lo
                    .add(Num::new(false, u128::from(self.rng.below(300))))
                    .map_or(t.max(), |h| h.min(t.max()));
                ret_range = Some(R { lo, hi });
                if self.rng.chance(50) {
                    ret_refined = true;
                } else {
                    ensures.push(format!("ensures result >= {} and result <= {}", lo, hi));
                }
            }
        }
        // A routed function writes no `requires` of the fragment, so that every call from outside
        // reaches its routed one with the values it passes.
        let requires = if refined && !routed && self.rng.chance(45) {
            self.requires(&params)
        } else {
            Vec::new()
        };
        for p in &params {
            let range = p.literal_range();
            let kind = if p.is_mut {
                Kind::MutParam
            } else {
                Kind::Param
            };
            let id = self.declare(p.name.clone(), p.ty.clone(), kind, range);
            self.binds[id].read = true;
        }
        for r in &requires {
            if let Req::Below(a, b) = *r {
                if let Ty::Array(n, _) = &params[b].ty {
                    if *n > 0 {
                        self.safe
                            .push((E::name(&params[a].name), u128::from(*n) - 1));
                    }
                }
            }
        }
        let sig = Sig {
            name: name.clone(),
            params: params.clone(),
            ret: ret.clone(),
            ret_range,
            requires: requires.clone(),
            cost: 0,
        };
        for r in &requires {
            if let Req::Bound(a, op, c) = *r {
                self.learn(&E::bin(op, E::name(&params[a].name), E::num(c)));
            }
        }
        // A routed function's `requires` and `ensures` hold an `if` or a `match` with a block arm over a
        // parameter, split where the values the calls from outside pass fall on both sides
        // (`Gen::holding`, `Split::across`), and its first loop an invariant and a measure that do
        // (`Gen::leading_loop`). Tier 1 walks the `requires`, the invariant and the measure where
        // it decides them, and a routed `ensures` nowhere, which a run evaluates all the same, so
        // the containment oracle claims nothing inside it (`ghost-contracts-and-totality.md`,
        // item 2; `tier1-containment`).
        let mut routed_requires = Vec::new();
        let mut routed_ensures = Vec::new();
        let mut fails_on: Option<(usize, Num)> = None;
        let mut divides_by: Option<usize> = None;
        if let Some(attr) = route {
            let seen = seen(&params);
            if !seen.is_empty() && self.rng.chance(70) {
                let (i, r) = *self.rng.pick(&seen);
                // Under `@checked`, now and then a `requires` that fails on the parameter's lowest
                // value and holds on the others, so that the run-time check `@checked` asks for traps
                // the calls that pass it and lets the rest through: at the function's entry, or, for
                // the one the program calls, inside the call, whose trap the caller passes back. An
                // `@prove` clause holds on every value: `@prove` states that `mn prove` will prove it,
                // which a clause that fails on a call refutes. The function called from outside fails on
                // none of the parameters it passes on, and not at all where its callee's `requires`
                // fails, so that its call of every lowest value reaches the callee with the value that
                // one fails on, which traps inside the call by construction.
                let callee_fails =
                    role == Role::Entry && self.callee.as_ref().is_some_and(|c| c.fails);
                let fails = attr == "checked"
                    && !passed.contains(&i)
                    && !callee_fails
                    && self.rng.chance(50);
                if fails {
                    fails_on = Some((i, r.lo));
                }
                let c = self.holding(&params[i].name, Split::across(r, fails));
                routed_requires.push(format!("requires {}", c));
            }
            if !seen.is_empty() && self.rng.chance(70) {
                let (i, r) = *self.rng.pick(&seen);
                // An `ensures` sees the values a call returns with: of the parameter the `requires`
                // fails on, all but that value, which no call that returns passes.
                let r = match fails_on {
                    Some((j, lowest)) if j == i => R {
                        lo: lowest.add(Num::small(1)).unwrap_or(r.hi),
                        hi: r.hi,
                    },
                    _ => r,
                };
                if r.lo < r.hi {
                    let c = self.holding(&params[i].name, Split::across(r, false));
                    routed_ensures.push(format!("ensures {}", c));
                }
            }
            // Under `@checked`, now and then an `ensures` that divides by a parameter whose range
            // holds 0, and a `guard` that returns early where it is 0: the clause traps at that
            // return and holds at the others. It is one place a run evaluates at each return,
            // which always traps only where it traps at each (`typed-operations-that-always-trap`),
            // so Tier 1 refuses none of it, and a refusal would be a claim the runs contradict.
            let zeros: Vec<usize> = seen
                .iter()
                .filter(|(_, r)| r.lo <= Num::ZERO && Num::ZERO <= r.hi)
                .map(|(i, _)| *i)
                .collect();
            // Before it, where the parameter's type has no negative value, a `match` on it less 1,
            // a narrowing into that type, which traps at that return alone too and is proven
            // within the type at the others; of a signed type, less 1 may leave the type at the
            // others, which a refined program must prove it does not. A run evaluates the
            // clauses in order, and one that traps at a return ends that return's path, so each
            // comes before those it would end there.
            if attr == "checked" && !zeros.is_empty() && self.rng.chance(25) {
                let i = *self.rng.pick(&zeros);
                if let Ty::Int(t) = params[i].ty {
                    // Now and then, first, a shift of the parameter by itself times one more than
                    // its type's width, less 1: an amount below 0 at the early return and past the
                    // width at the others, a check that traps at every return, on either side of
                    // what it needs. Tier 1 refuses it with a claim of both sides, `at most -1
                    // or at least` the width, which the runs check (the final pass of 229 found
                    // such a claim the first return's alone). Only in the function called from
                    // outside, whose calls the runs make, so that they reach the claim, and which
                    // no function of the program calls; and only in its first attempt, so that
                    // generating it again writes a function Tier 1 accepts. Of a 128-bit type the
                    // product would be narrowed first.
                    let first = self.attempts.get(index).copied().unwrap_or(0) == 0;
                    if role == Role::Entry
                        && first
                        && !t.signed
                        && t.bits <= 64
                        && self.rng.chance(12)
                    {
                        routed_ensures.push(format!(
                            "ensures ({0} << ({0} * {1} - 1)) >= 0",
                            params[i].name,
                            t.bits + 1
                        ));
                    }
                    // Now and then, there too, an array literal whose order a run fixes
                    // (`core-calculus.md`, items 4 and 10): its first element lands in a `u8`
                    // past every value at the end and fits at the early return, and its second
                    // divides by the parameter, which traps at the early return alone. A run
                    // evaluates both before it lands either, so the division passes at the end
                    // and is no error, and the landing always traps where it is reached, which
                    // Tier 1 refuses with a claim the runs see hold. Walked in another order,
                    // the first element's narrowing would end the end's state for the refusals
                    // before the division, and the division be refused with a claim the runs at
                    // the end contradict (the verifications of 229 found Tier 1's order its own).
                    if role == Role::Entry
                        && first
                        && !t.signed
                        && (16..=64).contains(&t.bits)
                        && self.rng.chance(12)
                    {
                        routed_ensures.push(format!(
                            "ensures (if {0} <= {1} {{\n    val w: [2]u8 = [{0} * 300, 1 / {0}]\n    w[0] <= w[1]\n  }} else {{\n    true\n  }})",
                            params[i].name,
                            t.range().hi
                        ));
                    }
                    if !t.signed {
                        routed_ensures.push(format!(
                            "ensures (match {} - 1 {{\n    0 => true\n    _ => true\n  }})",
                            params[i].name
                        ));
                    }
                }
                routed_ensures.push(format!("ensures {0} / {0} <= 1", params[i].name));
                divides_by = Some(i);
            }
        }
        self.routed = route.is_some();
        self.current = Some(sig.clone());
        // The body, of this attempt: another attempt has another body under the same signature.
        let attempt = self.attempts.get(index).copied().unwrap_or(0);
        self.rng = stream(self.seed, index, lane + 1 + u64::from(attempt));
        self.rules = stream(self.seed, index, lane + (1 << 32) + u64::from(attempt));
        self.no_candidates = stream(self.seed, index, lane + (2 << 32) + u64::from(attempt));
        self.mixed_sides = stream(self.seed, index, lane + (3 << 32) + u64::from(attempt));
        self.beyond = stream(self.seed, index, lane + (4 << 32) + u64::from(attempt));
        let mut first = Vec::new();
        if self.recursion.is_some() {
            let leave = S::Return(ret.as_ref().map(|t| self.default_of(t, ret_range)));
            first.push(S::Guard(
                E::bin(Op::Gt, E::name("n"), E::Lit("0".into())),
                Block {
                    stmts: vec![leave.clone()],
                    tail: None,
                },
            ));
            if !refined {
                first.push(S::Guard(
                    E::bin(
                        Op::Le,
                        E::name("n"),
                        E::Lit(self.recursion.unwrap_or(1).to_string()),
                    ),
                    Block {
                        stmts: vec![leave],
                        tail: None,
                    },
                ));
            }
            for s in &first {
                if let S::Guard(c, _) = s {
                    self.learn(&c.clone());
                }
            }
        }
        // The early return the `ensures` that divides by a parameter traps at (above).
        if let Some(i) = divides_by {
            let p = E::name(&params[i].name);
            if let Some(id) = self.root(&p) {
                self.binds[id].read = true;
            }
            let cond = E::bin(Op::Ne, p, E::Lit("0".into()));
            let leave = S::Return(ret.as_ref().map(|t| self.default_of(t, ret_range)));
            first.push(S::Guard(
                cond.clone(),
                Block {
                    stmts: vec![leave],
                    tail: None,
                },
            ));
            self.learn(&cond);
        }
        if self.routed {
            let lead = self.leading_loop();
            first.extend(lead);
        }
        if let (Role::Entry, Some(callee)) = (role, self.callee.clone()) {
            let args: Vec<(bool, E)> = passed
                .iter()
                .map(|&i| {
                    let e = E::name(&params[i].name);
                    if let Some(id) = self.root(&e) {
                        self.binds[id].read = true;
                    }
                    (false, e)
                })
                .collect();
            let call = E::Call(callee.name, args);
            first.push(if callee.returns {
                S::Discard(call)
            } else {
                S::Expr(call)
            });
        }
        // Not in a routed function, whose clauses a call that traps at its head never reaches.
        if !self.routed {
            first.extend(self.live_compound(&params));
            first.extend(self.beyond_check(&params));
        }
        // An expression body for a small function without contracts on its result.
        let expression = first.is_empty() && ret_range.is_none() && self.rng.chance(20);
        let body = match (&ret, expression) {
            (Some(t), true) => {
                // Now and then the body is itself a value whose every branch leaves.
                let leaving = if self.rng.chance(8) {
                    self.leaving_if()
                } else {
                    None
                };
                let mut e = match leaving {
                    Some(e) => e,
                    None => self.full(t, 0),
                };
                self.returns_in(&mut e, t);
                if self.pending.is_empty() {
                    Body::Expr(e)
                } else {
                    Body::Block(Block {
                        stmts: self.flush(),
                        tail: Some(e),
                    })
                }
            }
            _ => Body::Block(self.block(0, ret.as_ref(), first, ret_range)),
        };
        let mut cost = self.cost.max(1);
        if let Some(depth) = self.recursion {
            cost *= depth + 1;
        }
        // No function calls the routed one called from outside, and only it calls the one the
        // program calls, so that the values a routed clause sees are those the calls from outside
        // pass, and no call passes a failing `requires`'s value on every call, as a recursion would
        // on its way down.
        match role {
            Role::Own => self.sigs.push(Sig { cost, ..sig }),
            Role::Called => {
                self.callee = Some(Callee {
                    name: name.clone(),
                    params: params
                        .iter()
                        .filter_map(|p| match p.ty {
                            Ty::Int(t) => Some(t),
                            _ => None,
                        })
                        .collect(),
                    returns: ret.is_some(),
                    fails: fails_on.is_some(),
                })
            }
            Role::Entry => {}
        }
        if self.relates() {
            self.relating.push(index);
        }
        self.current = None;
        self.routed = false;

        // The text.
        let mut out = String::new();
        if let Some(attr) = route {
            out.push_str(&format!("@{}\n", attr));
        }
        if public {
            out.push_str("pub ");
        }
        out.push_str(&format!("fn {}(", name));
        for (k, p) in params.iter().enumerate() {
            if k > 0 {
                out.push_str(", ");
            }
            if p.is_mut {
                out.push_str("mut ");
            }
            out.push_str(&format!("{}: {}", p.name, p.ty));
            if let Some(r) = &p.refine {
                let b = |b: &Bnd| match b {
                    Bnd::Lit(n) => n.to_string(),
                    Bnd::Name(i) => params[*i].name.clone(),
                    Bnd::Len(i) => format!("{}.len", params[*i].name),
                };
                out.push_str(&format!(
                    "[{}{}{}]",
                    b(&r.lo),
                    if r.inclusive { "..=" } else { ".." },
                    b(&r.hi)
                ));
            }
        }
        out.push(')');
        if let Some(t) = &ret {
            out.push_str(&format!(" -> {}", t));
            if let (true, Some(r)) = (ret_refined, ret_range) {
                out.push_str(&format!("[{}..={}]", r.lo, r.hi));
            }
        }
        let mut clauses: Vec<String> = requires
            .iter()
            .map(|r| format!("requires {}", req_text(r, &params)))
            .collect();
        clauses.extend(routed_requires);
        clauses.extend(ensures);
        clauses.extend(routed_ensures);
        if self.recursion.is_some() && refined {
            clauses.push("decreases n".into());
        }
        // A clause's later lines, a `match`'s arms, stand under its first.
        for c in &clauses {
            out.push_str(&format!("\n  {}", c.replace('\n', "\n  ")));
        }
        match body {
            Body::Expr(e) => {
                out.push_str(if clauses.is_empty() { " = " } else { "\n= " });
                out.push_str(&e.marked());
                out.push('\n');
            }
            Body::Block(b) => {
                out.push_str(if clauses.is_empty() { " {\n" } else { "\n{\n" });
                self.print_block(&b, 1, &mut out);
                out.push_str("}\n");
            }
        }
        out
    }

    /// A clause outside the Tier-1 fragment over `x`, for a routed function to write
    /// ([`Gen::function`], [`Gen::leading_loop`]), split as `s` says: an `if` at `s.k`, or a `match`
    /// whose expression arm takes `s.arm` and whose block arm takes every other value. Each way
    /// holds where it is taken, but where the clause fails on `s.fails_on`, whose way says only
    /// that `x` is not it.
    fn holding(&mut self, x: &str, s: Split) -> String {
        if self.rng.chance(50) {
            let other = match s.fails_on {
                Some(v) => format!("{} != {}", x, v),
                None => format!("{} <= {}", x, s.k),
            };
            format!(
                "(if {0} > {1} {{ {0} > {1} }} else {{ {2} }})",
                x, s.k, other
            )
        } else {
            let other = match s.fails_on {
                Some(v) => format!("{} != {}", x, v),
                None => format!("{} != {}", x, s.arm),
            };
            format!(
                "(match {0} {{\n  {1} => true\n  _ => {{ {2} }}\n}})",
                x, s.arm, other
            )
        }
    }

    /// Now and then, at the head of a body, which every call runs, a compound assignment to a
    /// `u8` of a parameter plus a 128-bit literal: `lv3 -= p0 + 2_u128` from 200, or
    /// `lv3 *= p0 + 2_u128` from 1, of an unsigned parameter, so that `u128` holds the right
    /// side. The operation is checked against `u128` at the right side's span, beside the right
    /// side's own check, and fails for some arguments, a parameter's extremes among them. A signed
    /// parameter's right side has no holder, and the exact difference may pass 128 bits, which the
    /// checker refuses (`E0222`). Its own stream (`mixed_sides`) decides, so
    /// that only a body that holds it is written otherwise than before the rule
    /// (`docs/escapes/compound-check-hidden-by-its-right-side.md`).
    fn live_compound(&mut self, params: &[Param]) -> Vec<S> {
        if !self.mixed_sides.chance(10) {
            return Vec::new();
        }
        let narrow: Vec<usize> = (0..params.len())
            .filter(|&i| matches!(params[i].ty, Ty::Int(t) if t.bits < 128 && !t.signed))
            .collect();
        if narrow.is_empty() {
            return Vec::new();
        }
        let i = narrow[self.mixed_sides.below(narrow.len() as u64) as usize];
        let p = E::name(&params[i].name);
        if let Some(id) = self.root(&p) {
            self.binds[id].read = true;
        }
        let (op, from) = if self.mixed_sides.chance(25) {
            (Op::Mul, 1)
        } else {
            (Op::Sub, 200)
        };
        let k = self.mixed_sides.below(4);
        let name = self.fresh("lv");
        let id = self.declare(name.clone(), Ty::Int(INTS[0]), Kind::Var, None);
        self.binds[id].read = true;
        self.binds[id].assigned = true;
        let side = E::bin(Op::Add, p, E::Lit(format!("{}_u128", k)));
        vec![
            S::Bind(id, Some(INTS[0].name.to_string()), E::Lit(from.to_string())),
            S::Assign(E::name(&name), compound(op), side),
            S::Discard(E::name(&name)),
        ]
    }

    /// Now and then, at the head of a body, which every call runs, an operation checked at its
    /// operator whose operand's static range leaves the type it is checked against: `p * p + 2_i64`,
    /// of an unrefined 64-bit unsigned parameter `p` beside a non-negative signed literal, is
    /// computed exactly, of no 128-bit operand, and is taken as `i128`, which holds its types,
    /// though its value reaches past `i128`'s largest. It stands under one of the operators
    /// checked there, unary minus and the compound forms included, beside a literal or as the
    /// right side of an `i128` place: `_ = -(p * p + 2_i64)`, `_ = 3 % (p * p + 2_i64)`,
    /// `lb4 -= p * p + 2_i64`. Each operand keeps its exact value and only the result is checked
    /// (`core-calculus.md`, item 4), which the lowering once broke by casting a negation's
    /// operand into its check type. The literal is never zero, so no divisor is. Its own stream
    /// (`beyond`) decides, so that a body that holds none draws from `rng` as it did before
    /// the rule (`docs/escapes/negation-operand-cast-by-its-type.md`).
    fn beyond_check(&mut self, params: &[Param]) -> Vec<S> {
        if !self.beyond.chance(45) {
            return Vec::new();
        }
        let wide: Vec<usize> = (0..params.len())
            .filter(|&i| {
                matches!(params[i].ty, Ty::Int(t) if t.bits == 64 && !t.signed)
                    && params[i].refine.is_none()
            })
            .collect();
        if wide.is_empty() {
            return Vec::new();
        }
        let i = wide[self.beyond.below(wide.len() as u64) as usize];
        let p = E::name(&params[i].name);
        if let Some(id) = self.root(&p) {
            self.binds[id].read = true;
        }
        let k = 1 + self.beyond.below(3);
        let side = E::bin(
            Op::Add,
            E::bin(Op::Mul, p.clone(), p),
            E::Lit(format!("{}_i64", k)),
        );
        // The negation, or one of the five operators, as an expression or as a compound
        // assignment, each as often.
        let form = self.beyond.below(11) as usize;
        let op = [Op::Add, Op::Sub, Op::Mul, Op::Div, Op::Rem][form.saturating_sub(1) % 5];
        let other = E::Lit((1 + self.beyond.below(3)).to_string());
        match form {
            0 => vec![S::Discard(E::Neg(Box::new(side)))],
            1..=5 => vec![S::Discard(match self.beyond.chance(50) {
                true => E::bin(op, side, other),
                false => E::bin(op, other, side),
            })],
            _ => {
                let from = match op {
                    Op::Div | Op::Rem => 200,
                    Op::Mul => 1,
                    _ => 0,
                };
                let name = self.fresh("lb");
                let id = self.declare(name.clone(), Ty::Int(INTS[10]), Kind::Var, None);
                self.binds[id].read = true;
                self.binds[id].assigned = true;
                vec![
                    S::Bind(
                        id,
                        Some(INTS[10].name.to_string()),
                        E::Lit(from.to_string()),
                    ),
                    S::Assign(E::name(&name), compound(op), side),
                    S::Discard(E::name(&name)),
                ]
            }
        }
    }

    /// The loop a routed function begins with, before any statement that may leave, whose body
    /// only steps its counter, from 0 up to `bound` or down from it, 2 to 5 rounds: every call
    /// that enters the function runs each round, so that its invariant and its measure, which hold
    /// an `if` or a `match` with a block arm, see the counter's first value and the others, on
    /// either side of their split ([`Gen::holding`], [`Gen::measure`]).
    fn leading_loop(&mut self) -> Vec<S> {
        let up = self.rng.chance(70);
        let t = *self.rng.pick(&[
            INTS[0], INTS[1], INTS[2], INTS[3], INTS[5], INTS[6], INTS[7], INTS[8], INTS[9],
        ]);
        let bound = 2 + self.rng.below(4);
        let name = self.fresh("c");
        let c = E::name(&name);
        let id = self.declare(name, Ty::Int(t), Kind::Counter, None);
        self.binds[id].read = true;
        self.binds[id].assigned = true;
        let cond = if up {
            E::bin(Op::Lt, c.clone(), E::Lit(bound.to_string()))
        } else {
            E::bin(Op::Gt, c.clone(), E::Lit("0".into()))
        };
        // The heads see 0 to `bound` going up and `bound` down to 0 going down, the first of them
        // first: the invariant splits between the first value and the second.
        let (first, k) = if up { (0, 0) } else { (bound, bound - 1) };
        let split = Split {
            k: Num::new(false, u128::from(k)),
            arm: Num::new(false, u128::from(first)),
            fails_on: None,
        };
        let invariant = format!("invariant {}", self.holding(&c.marked(), split));
        let measure = self.measure(&c.marked(), up, bound);
        let step = S::Assign(c.clone(), if up { "+=" } else { "-=" }, E::Lit("1".into()));
        self.binds[id].known = Some(R {
            lo: Num::ZERO,
            hi: Num::new(false, u128::from(bound)),
        });
        let init = if up { 0 } else { bound };
        vec![
            S::Bind(id, Some(t.name.to_string()), E::Lit(init.to_string())),
            S::While(
                cond,
                vec![invariant, measure],
                Block {
                    stmts: vec![step],
                    tail: None,
                },
            ),
        ]
    }

    /// A loop's measure that holds an `if` or a `match` with a block arm: what its counter `c` has
    /// left to go, `bound - c` going up and `c` going down, the same expression both ways, so that
    /// Tier 1 proves it decreases without a fact from a branch's condition or an arm's pattern,
    /// which it does not keep in every function. A run evaluates the measure only once the loop's
    /// condition holds, so `c` takes `0` to `bound - 1` going up and `bound` down to 1 going down,
    /// the first of them first: the `if` splits between the first value and the second, and the
    /// `match`'s expression arm takes the first. A loop of two rounds or more takes both ways.
    fn measure(&mut self, c: &str, up: bool, bound: u64) -> String {
        let (first, k, left) = if up {
            (0, 0, format!("{} - {}", bound, c))
        } else {
            (bound, bound - 1, c.to_string())
        };
        if self.rng.chance(50) {
            format!(
                "decreases (if {0} > {1} {{ {2} }} else {{ {2} }})",
                c, k, left
            )
        } else {
            format!(
                "decreases (match {0} {{\n  {1} => {2}\n  _ => {{ {2} }}\n}})",
                c, first, left
            )
        }
    }

    fn param_refinement(&mut self, t: IntT, before: &[Param]) -> Option<Refine> {
        let arrays: Vec<usize> = (0..before.len())
            .filter(|&i| matches!(before[i].ty, Ty::Array(..)))
            .collect();
        let names: Vec<usize> = (0..before.len())
            .filter(|&i| matches!(before[i].ty, Ty::Int(_)) && !before[i].is_mut)
            .collect();
        // Now and then a 64-bit parameter whose values all lie near 2^62 or 2^63, or from
        // 2^63 up: the product of two such lies wholly past Tier 1's domain
        // ([`Gen::near_edge`]).
        if t.bits == 64 && self.rng.chance(12) {
            let half = 1u128 << 62;
            let (lo, hi) = match (t.signed, self.rng.below(3)) {
                (false, 0) => (2 * half, t.max().mag),
                (_, 1) => (half, half + u128::from(self.rng.below(1000))),
                _ => (
                    2 * half - 1 - u128::from(self.rng.below(1000)),
                    2 * half - 1,
                ),
            };
            let down = t.signed && self.rng.chance(30);
            let (lo, hi) = if down {
                (Num::new(true, hi), Num::new(true, lo))
            } else {
                (Num::new(false, lo), Num::new(false, hi))
            };
            return Some(Refine {
                lo: Bnd::Lit(lo),
                hi: Bnd::Lit(hi),
                inclusive: true,
            });
        }
        match self.rng.below(10) {
            0..=3 if !arrays.is_empty() && !t.signed => Some(Refine {
                lo: Bnd::Lit(Num::ZERO),
                hi: Bnd::Len(*self.rng.pick(&arrays)),
                inclusive: false,
            }),
            4..=6 if !names.is_empty() && !t.signed => Some(Refine {
                lo: Bnd::Lit(Num::ZERO),
                hi: Bnd::Name(*self.rng.pick(&names)),
                inclusive: self.rng.chance(50),
            }),
            _ => {
                let lo = self.value_in(R {
                    lo: t.min().max(Num::small(-50)),
                    hi: t.max().min(Num::small(50)),
                });
                let hi = lo
                    .add(Num::new(false, 1 + u128::from(self.rng.below(100))))?
                    .min(t.max());
                (lo < hi).then_some(Refine {
                    lo: Bnd::Lit(lo),
                    hi: Bnd::Lit(hi),
                    inclusive: self.rng.chance(50),
                })
            }
        }
    }

    fn requires(&mut self, params: &[Param]) -> Vec<Req> {
        let ints: Vec<usize> = (0..params.len())
            .filter(|&i| matches!(params[i].ty, Ty::Int(_)) && !params[i].is_mut)
            .collect();
        let arrays: Vec<usize> = (0..params.len())
            .filter(|&i| matches!(params[i].ty, Ty::Array(n, _) if n > 0) && !params[i].is_mut)
            .collect();
        let mut out = Vec::new();
        for _ in 0..1 + self.rng.below(2) {
            if ints.is_empty() {
                break;
            }
            let a = *self.rng.pick(&ints);
            let Ty::Int(ta) = params[a].ty else { continue };
            let r = match self.rng.below(4) {
                0 if !arrays.is_empty() && !ta.signed => Req::Below(a, *self.rng.pick(&arrays)),
                1 if ints.len() > 1 => {
                    let b = *self.rng.pick(&ints);
                    if a == b {
                        continue;
                    }
                    Req::Order(a, *self.rng.pick(&[Op::Lt, Op::Le]), b)
                }
                2 if ints.len() > 1 => {
                    let b = *self.rng.pick(&ints);
                    let Ty::Int(tb) = params[b].ty else { continue };
                    if a == b || !Cls::One(ta).adds_to(Cls::One(tb)) {
                        continue;
                    }
                    let c = self.value_in(R {
                        lo: Num::ZERO,
                        hi: Num::small(1000),
                    });
                    Req::Sum(a, b, c)
                }
                _ => {
                    let op = *self.rng.pick(&[Op::Lt, Op::Le, Op::Gt, Op::Ge]);
                    // A bound Tier 1's domain holds, with room to double it: it proves no
                    // comparison with a constant at or beyond its limit, not even a literal's,
                    // so no call could meet the clause. This dodge waits on the register's
                    // `valuations-past-the-domain`, and goes when that entry closes.
                    let reach = Self::held();
                    let c = self.value_in(R {
                        lo: ta.min().max(reach.negated()),
                        hi: ta.max().min(reach),
                    });
                    Req::Bound(a, op, c)
                }
            };
            out.push(r);
        }
        out
    }

    // ---------------------------------------------------------------- printing

    fn print_block(&self, b: &Block, indent: usize, out: &mut String) {
        for s in &b.stmts {
            self.print_stmt(s, indent, out);
        }
        if let Some(t) = &b.tail {
            out.push_str(&"  ".repeat(indent));
            out.push_str(&t.marked());
            out.push('\n');
        }
    }

    fn print_stmt(&self, s: &S, indent: usize, out: &mut String) {
        let pad = "  ".repeat(indent);
        out.push_str(&pad);
        match s {
            S::Bind(id, ty, init) => {
                let b = &self.binds[*id];
                let kw = if b.kind == Kind::Var && !b.assigned {
                    "val"
                } else if matches!(b.kind, Kind::Var | Kind::Counter) {
                    "var"
                } else {
                    "val"
                };
                match ty {
                    Some(ty) => {
                        out.push_str(&format!("{} {}: {} = {}\n", kw, b.name, ty, init.marked()))
                    }
                    None => out.push_str(&format!("{} {} = {}\n", kw, b.name, init.marked())),
                }
            }
            S::Assign(p, op, v) => out.push_str(&format!("{} {} {}\n", p.marked(), op, v.marked())),
            S::Discard(e) => out.push_str(&format!("_ = {}\n", e.marked())),
            S::Expr(e) => out.push_str(&format!("{}\n", e.marked())),
            S::If(c, then, els) => {
                out.push_str(&format!("if {} {{\n", c.header_marked()));
                self.print_block(then, indent + 1, out);
                let mut els = els.as_ref();
                while let Some(e) = els {
                    // An `else` block that holds one `if` alone is written `else if`.
                    if let (None, [S::If(c, then, next)]) = (&e.tail, e.stmts.as_slice()) {
                        out.push_str(&format!("{}}} else if {} {{\n", pad, c.header_marked()));
                        self.print_block(then, indent + 1, out);
                        els = next.as_ref();
                    } else {
                        out.push_str(&format!("{}}} else {{\n", pad));
                        self.print_block(e, indent + 1, out);
                        els = None;
                    }
                }
                out.push_str(&format!("{}}}\n", pad));
            }
            S::Match(s, arms) => {
                out.push_str(&format!("match {} {{\n", s.header_marked()));
                for (p, body) in arms {
                    out.push_str(&format!("{}  {} => {{\n", pad, p));
                    self.print_block(body, indent + 2, out);
                    out.push_str(&format!("{}  }}\n", pad));
                }
                out.push_str(&format!("{}}}\n", pad));
            }
            S::While(c, clauses, body) => {
                out.push_str(&format!("while {}", c.header_marked()));
                for k in clauses {
                    out.push(' ');
                    out.push_str(&k.replace('\n', &format!("\n{}", pad)));
                }
                out.push_str(" {\n");
                self.print_block(body, indent + 1, out);
                out.push_str(&format!("{}}}\n", pad));
            }
            S::Guard(c, els) => {
                out.push_str(&format!("guard {} else {{\n", c.header_marked()));
                self.print_block(els, indent + 1, out);
                out.push_str(&format!("{}}}\n", pad));
            }
            S::Return(Some(e)) => out.push_str(&format!("return {}\n", e.marked())),
            S::Return(None) => out.push_str("return\n"),
            S::Break => out.push_str("break\n"),
            S::Continue => out.push_str("continue\n"),
        }
    }
}

/// A field as its declaration writes it: `name: type`, with its refinement when it has one.
/// How often, in percent, a program ends in a recursion the stack budget ends.
const DEEP_CHANCE: u64 = 35;

/// A recursion the stack budget ends, as functions `f{k}` and `f{k + 1}` with their texts: `f{k}`
/// calls itself on `n - 1` inside one to eight wrappers, each an `if`, a `match` or an operator
/// around what it wraps, and the public `f{k + 1}` calls it on a count no budget reaches. So a
/// run of the program grows each path's host stack, through the shapes that take the most of it
/// for the least frame, up to item 25's trap, which every path must raise at the same call
/// (`core-calculus.md`, item 25): a path that ran out of host stack first, as the reference
/// interpreter did on a thread sized per call, fails the comparison.
fn deep_recursion(rng: &mut Rng, k: usize) -> Vec<(String, String)> {
    let name = format!("f{}", k);
    // Half the recursions keep the narrowest frame, `n` alone, and nest only as deep as the
    // harnesses' allowance lets so narrow a frame (`super::deepest_at`); the others carry five
    // `u128`s on, a frame wide enough for all eight wrappers. A frame is at least the call's 64
    // bytes and its parameters'.
    let wide = rng.chance(50);
    let (params, passed, given, frame) = if wide {
        (
            ", a: u128, b: u128, c: u128, d: u128, e: u128",
            ", a, b, c, d, e",
            ", 1, 2, 3, 4, 5",
            64 + 4 + 5 * 16,
        )
    } else {
        ("", "", "", 64 + 4)
    };
    let mut e = format!(
        "if n > 0 {{\n  {}(n - 1{})\n}} else {{\n  0\n}}",
        name, passed
    );
    // The levels the parser counts: the `if`, its block, the call, `n - 1` and `n`; each wrapper
    // adds its own, and stops before the nesting passes what the frame allows.
    let deepest = super::deepest_at(frame);
    let mut levels = 5;
    for _ in 0..1 + rng.below(8) {
        let kind = rng.below(4);
        let adds = if kind == 0 { 2 } else { 1 };
        if levels + adds > deepest {
            break;
        }
        levels += adds;
        e = match kind {
            0 => format!("if n > 0 {{\n{}\n}} else {{\n  1\n}}", e),
            1 => format!("match n {{\n  0 => 2\n  _ => {}\n}}", e),
            2 => format!("({}) + 0", e),
            _ => format!("0 | ({})", e),
        };
    }
    vec![
        (
            name.clone(),
            format!("fn {}(n: u32{}) -> u32 = {}\n", name, params, e),
        ),
        (
            format!("f{}", k + 1),
            format!(
                "pub fn f{}() -> u32 = {}(4294967295{})\n",
                k + 1,
                name,
                given
            ),
        ),
    ]
}

/// How often, in a hundred, a program also holds a function of arrays that meet in one shape
/// ([`meeting_arrays`]).
const MEETING_CHANCE: u64 = 20;

/// A public function `f{k}` whose arrays meet in one machine shape where two become one value,
/// from a random source of its own, so that the functions before it stay as they are: branches or
/// arms that give arrays of different element types, an `if` the checker types narrower than the
/// literal it holds, a row read from a literal of integers of no one type, and an element of one
/// inside another (`core-calculus.md`, item 4). MIR once built such an array in one shape and read
/// it in another (the nightly triage's root causes 2 and 11, and the review of PR 189); the MIR
/// verifier now refuses any access of another shape (`cfg::check_memory`). Now and then a branch
/// or an arm of no type stands beside those that meet, an `unreachable`, a `todo` or an `if`
/// that leaves both ways, and an integer `if` meets beyond its type as an array's does: such a
/// branch once dropped the whole hull, and MIR met a `u64` above `i64` in an `i64`, and 300 in
/// a `u8` (the final review of PR 189).
fn meeting_arrays(rng: &mut Rng, k: usize) -> (String, String) {
    let name = format!("f{}", k);
    let small = ["u8", "i8", "u16", "i16", "u32", "i32"];
    let signed = ["i8", "i16", "i32", "i64"];
    // A literal every type above holds, negative only for a signed one.
    let literal = |t: &str, rng: &mut Rng| -> String {
        let n = rng.below(101);
        if t.starts_with('i') && rng.chance(40) {
            format!("-{}", n.max(1))
        } else {
            n.to_string()
        }
    };
    // A value of no type, which a branch or an arm may give beside the others.
    let no_value = |rng: &mut Rng| -> String {
        match rng.below(3) {
            0 => "unreachable(\"ruled out\")".to_string(),
            1 => "todo(\"not handled\")".to_string(),
            _ => "if c { unreachable(\"ruled out\") } else { todo(\"not handled\") }".to_string(),
        }
    };
    let roll = rng.below(4);
    let text = if roll == 0 {
        // Branches, or arms, of arrays of two element types, landing in a wider one. Half the
        // time the second stands at the edge of 128 bits beside the first: a `u64` beside a
        // signed type, their integers meeting in an `i128`, or a `u128` beside an unsigned one,
        // meeting in a `u128`. One bit past it, an `i8` beside a `u128`, is E0222, which the
        // review of PR 189 found lowering refusing where the checker let it through.
        let a = *rng.pick(&small);
        let mut b = *rng.pick(&small);
        if rng.chance(50) {
            b = if a.starts_with('i') { "u64" } else { "u128" };
        } else if b == a {
            b = "i64";
        }
        let (la, lb) = (literal(a, rng), literal(b, rng));
        let (first, second) = (format!("[x, {}_{}]", la, a), format!("[y, {}_{}]", lb, b));
        if rng.chance(50) {
            // Two branches, or those two beside a third of no type, first or last.
            let body = match rng.below(4) {
                0 => format!(
                    "if c {{ {} }} else if d {{ {} }} else {{ {} }}",
                    first,
                    second,
                    no_value(rng)
                ),
                1 => format!(
                    "if c {{ {} }} else if d {{ {} }} else {{ {} }}",
                    no_value(rng),
                    first,
                    second
                ),
                _ => format!("if c {{ {} }} else {{ {} }}", first, second),
            };
            format!(
                "pub fn {}(c: bool, d: bool, x: {}, y: {}) -> [2]i64 = {}\n",
                name, a, b, body
            )
        } else {
            let rest = match rng.below(3) {
                0 => no_value(rng),
                _ => format!("[{}; 2]", rng.below(1001)),
            };
            format!(
                "pub fn {}(c: bool, k: u8, x: {}, y: {}) -> [2]i64 = match k {{\n  0 => {}\n  1 => {}\n  _ => {}\n}}\n",
                name, a, b, first, second, rest
            )
        }
    } else if roll == 1 {
        // An `if` of a `[n]u8` to the checker whose literal holds more, until it lands; its
        // `[x; n]` half the time a binding its block gives by name (the review of PR 183).
        let n = 1 + rng.below(4);
        let wide = *rng.pick(&["u16", "u32", "i32", "i64"]);
        let held = 256 + rng.below(745);
        let bytes = if rng.chance(50) {
            format!("{{\n    val t: [{}]u8 = [x; {}]\n    t\n  }}", n, n)
        } else {
            format!("{{ [x; {}] }}", n)
        };
        // The literal's branch, or it and a branch of no type after it.
        let rest = if rng.chance(30) {
            format!("if d {{ [{}; {}] }} else {{ {} }}", held, n, no_value(rng))
        } else {
            format!("[{}; {}]", held, n)
        };
        if rng.chance(25) {
            // The integer sibling: an `if` of a `u8` to the checker that holds more until it
            // lands, beside a branch of no type.
            format!(
                "pub fn {}(c: bool, d: bool, x: u8) -> {} = if c {{ x }} else if d {{ {} }} else {{ {} }}\n",
                name,
                wide,
                held,
                no_value(rng)
            )
        } else {
            format!(
                "pub fn {}(c: bool, d: bool, x: u8) -> {} {{\n  val a: [{}]{} = if c {} else {{ {} }}\n  a[{}]\n}}\n",
                name,
                wide,
                n,
                wide,
                bytes,
                rest,
                n - 1
            )
        }
    } else {
        // A literal of a signed type beside a `u128` keeps its integers exact: a row of it read
        // by index, or an element of it inside another literal.
        let s = *rng.pick(&signed);
        let negative = rng.chance(50);
        let (first, result) = if negative {
            (format!("-{}", 1 + rng.below(100)), "i128")
        } else {
            (rng.below(101).to_string(), "u128")
        };
        // Values a `u128` holds, and an `i128` too beside a negative one.
        let big = |rng: &mut Rng| -> u128 {
            if negative {
                rng.u128() >> 28
            } else {
                rng.u128()
            }
        };
        let (wide, wider) = (big(rng), big(rng));
        if roll == 2 {
            format!(
                "pub fn {}(k: bool) -> [2]{} = [[{}_{}, {}], [{}_u128, {}]][if k {{ 1 }} else {{ 0 }}]\n",
                name,
                result,
                first,
                s,
                rng.below(101),
                wide,
                wider
            )
        } else {
            format!(
                "pub fn {}(k: bool) -> [2]{} = [[{}_{}, {}_u128][if k {{ 1 }} else {{ 0 }}], {}_i8]\n",
                name,
                result,
                first,
                s,
                wide,
                rng.below(101)
            )
        }
    };
    (name, text)
}

/// How often, in a hundred, a program also holds a function of values that leave in an operand
/// ([`leaving_values`]), and how often one of operands of no type ([`leaving_operands`]).
const LEAVING_CHANCE: u64 = 40;

/// A public function `f{k}` holding a value that gives none though it keeps its operation's type,
/// from a random source of its own, so that the functions before it stay as they are: an operation
/// with an operand that leaves, by `todo` or by an `if` that returns both ways, over a typed value
/// or literals alone (`x + todo("a")`, `0 + todo("a")`), as each branch of an `if` or each arm of a
/// `match`, standing as a binding's initializer, an element, an operand or the expression body; a
/// join one branch reaches beside one that leaves so, of integers or of arrays; an array literal
/// with an element that leaves so; and a repeat of such a value (`core-calculus.md`, item 6). The
/// lowering once decided by the type alone whether such a value is given, and refused each with
/// no static range for its integers (the review of PR 272, after the escapes
/// `every-branch-leaves-unlowered` and `join-reached-by-no-branch`). Also a branch or an arm
/// whose statement leaves, by `return`, a discarded `todo` or a discarded operation with an
/// operand that leaves, before a last expression its type cannot hold, beside one that gives a
/// value, as a binding's initializer or a literal operand of a comparison: the checker's hull,
/// its literal comparison and the lowering's join each once took that last expression for the
/// branch's value and refused such a program (the second review of PR 272). And a branch of
/// literals alone beside a typed branch that leaves, under an operation that works in a type,
/// into a wider place: the reference interpreter once took a branch that leaves in an operand
/// for one of no type, and evaluated the literals in none (the final review of PR 272): beside a
/// `u8` and beside an `i8`, which holds neither 200 nor a sum of two 127s. And a place that is
/// written, by an assignment, a compound assignment or a call's `mut`, whose first index may be
/// out of bounds and whose second may leave: a written place evaluates every index before it
/// checks one (`core-calculus.md`, item 10; the first review of PR 286). And an array literal of
/// rows whose last row leaves, after a typed row and a row of literals alone, which takes that
/// type and may hold a value past it: the lowering once evaluated the rows of a literal that
/// leaves and narrowed none, so the function returned where the row traps
/// (`docs/escapes/literal-that-leaves-skipped-a-narrowing.md`).
fn leaving_values(rng: &mut Rng, k: usize) -> (String, String) {
    let name = format!("f{}", k);
    // An operand that leaves: a `todo`, which traps, or an `if` that returns both ways, which
    // ends the call with a value.
    let leave = |rng: &mut Rng| -> String {
        match rng.below(2) {
            0 => "todo(\"not handled\")".to_string(),
            _ => format!(
                "(if d {{ return {} }} else {{ return {} }})",
                rng.below(256),
                rng.below(256)
            ),
        }
    };
    // An operation of type `u8`, or of literals alone, with an operand that leaves, first or last.
    let operation = |rng: &mut Rng| -> String {
        let l = leave(rng);
        match rng.below(4) {
            0 => format!("x + {}", l),
            1 => format!("{} - x", l),
            2 => format!("0 + {}", l),
            _ => format!("1 - {}", l),
        }
    };
    let both = |rng: &mut Rng| -> String {
        match rng.below(3) {
            0 => format!(
                "match c {{\n    true => {}\n    false => {}\n  }}",
                operation(rng),
                operation(rng)
            ),
            _ => format!(
                "if c {{ {} }} else {{ {} }}",
                operation(rng),
                operation(rng)
            ),
        }
    };
    // A statement that leaves, then a last expression no run reaches, which `u8` cannot hold.
    let dead = |rng: &mut Rng| -> String {
        let stmt = match rng.below(3) {
            0 => format!("return {}", rng.below(256)),
            1 => "_ = todo(\"not handled\")".to_string(),
            _ => "_ = 0 + todo(\"not handled\")".to_string(),
        };
        let last = match rng.below(2) {
            0 => "-1",
            _ => "300",
        };
        format!("{{\n    {}\n    {}\n  }}", stmt, last)
    };
    let signature = format!("pub fn {}(x: u8, c: bool, d: bool) -> u8", name);
    // The last case, which has the most forms, comes for a third of the functions.
    let text = match rng.below(19) {
        // Every branch or arm leaves in an operand, in each position.
        0 => format!("{} {{\n  val y: u8 = {}\n  y\n}}\n", signature, both(rng)),
        1 => format!(
            "{} {{\n  val a: [2]u8 = [x, {}]\n  a[0]\n}}\n",
            signature,
            both(rng)
        ),
        2 => format!("{} = x + ({})\n", signature, both(rng)),
        3 => format!("{} = {}\n", signature, both(rng)),
        // A join one branch reaches, of integers or of arrays.
        4 => format!(
            "{} {{\n  val y: u8 = if c {{ x }} else {{ {} }}\n  y\n}}\n",
            signature,
            operation(rng)
        ),
        5 => format!(
            "{} {{\n  val a: [1]u8 = if c {{ [x] }} else {{ [{}] }}\n  a[0]\n}}\n",
            signature,
            operation(rng)
        ),
        // An array literal with an element that leaves so, and a repeat of one.
        6 => format!(
            "{} {{\n  val a: [2]u8 = [x, {}]\n  a[0]\n}}\n",
            signature,
            operation(rng)
        ),
        7 => format!(
            "{} {{\n  val a: [2]u8 = [{}; 2]\n  a[0]\n}}\n",
            signature,
            operation(rng)
        ),
        // A branch or an arm whose statement leaves before its last expression, beside one of
        // `u128`, which with `-1` no type holds.
        8 => format!(
            "{} {{\n  val w: u128 = x\n  val y: u128 = if c {{ w }} else {}\n  if y == 0 {{ 1 }} else {{ 0 }}\n}}\n",
            signature,
            dead(rng)
        ),
        9 => format!(
            "{} {{\n  val w: u128 = x\n  val y: u128 = match c {{\n    true => w\n    false => {}\n  }}\n  if y == 0 {{ 1 }} else {{ 0 }}\n}}\n",
            signature,
            dead(rng)
        ),
        10 => format!(
            "{} {{\n  val b: bool = (if c {{ 1 }} else {}) == x\n  if b {{ 1 }} else {{ 0 }}\n}}\n",
            signature,
            dead(rng)
        ),
        // A written place whose first index may be out of bounds and whose second may leave.
        11 => {
            let place = format!("xs[x][if c {{ {} }} else {{ {} }}]", leave(rng), rng.below(2));
            let write = match rng.below(3) {
                0 => format!("{} = 5", place),
                1 => format!("{} += 5", place),
                _ => format!("_ = h{}(mut {})", k, place),
            };
            format!(
                "fn h{}(mut p: u8) -> u8 {{\n  p = 7\n  p\n}}\n{} {{\n  var xs: [2][2]u8 = [[1, 2], [3, 4]]\n  {}\n  xs[0][1]\n}}\n",
                k, signature, write
            )
        }
        // A row that leaves after a typed row and a row of literals alone, which holds a value
        // past `u8` where `c` says so: on one side alone, since a row that always traps may be
        // refused (`E0508`). The literal is discarded, asked for its length, repeated, passed, or
        // bound to its own type, where alone Tier 1 judges the row's narrowing: a proof of it
        // made after the last row, in the state no run reaches, would erase a check a run needs.
        12 => {
            let held = [0, 7, 255];
            let (one, other) = (rng.pick(&[0, 255, 256, 300]), rng.pick(&held));
            let literals = match rng.below(2) {
                0 => format!("[if c {{ {} }} else {{ {} }}, 2]", one, other),
                _ => format!("[1, if c {{ {} }} else {{ {} }}]", other, one),
            };
            let last = match rng.below(3) {
                0 => format!("[{}, 1]", leave(rng)),
                1 => format!("[1, 0 + {}]", leave(rng)),
                _ => format!("[{}; 2]", leave(rng)),
            };
            let rows = format!("[[x, 0], {}, {}]", literals, last);
            let kept = match rng.below(6) {
                0 => format!("_ = {}", rows),
                1 => format!("_ = {}.len", rows),
                2 => format!("_ = [{}; 2]", rows),
                3 => format!("_ = h{}({})", k, rows),
                _ => format!("val a: [3][2]u8 = {}\n  _ = a", rows),
            };
            format!(
                "fn h{}(p: [3][2]u8) -> u8 = p[1][0]\n{} {{\n  {}\n  x\n}}\n",
                k, signature, kept
            )
        }
        // A branch of literals alone beside a typed branch that leaves, in an operand or before
        // its last expression, under an operation that works in a type, into a wider place:
        // beside one that leaves in an operand the literals take its `u8` or `i8`, beside one that
        // leaves before its last expression they take no type (item 6). The literals stand at the
        // edge of that type for the operation: `~` of a `u8` is `255 - l` and of literals alone
        // `-l - 1`, past 127 a `u8` shifted left overflows, and past 255 a bit operation's operand
        // does not fit a `u8`, where a right shift's result fits one again; an `i8` holds 127 and
        // not 200, which traps beside one, and shifts 127 left past itself.
        _ => {
            let op = rng.below(7);
            let signed = rng.chance(50);
            // As an operand itself, or as an element of an indexed array literal, which narrows
            // it to the leaving branch's type: there a literal past that type always traps, which
            // the checker refuses (`E0508`).
            let element = rng.chance(25);
            let edge: &[u64] = match (signed, op, element) {
                (false, 0 | 6, _) => &[0, 1, 127, 255],
                (false, 1, _) => &[128, 200, 255],
                (false, _, true) => &[254, 255],
                (false, _, false) => &[255, 256, 300],
                (true, 6, _) | (true, _, true) => &[0, 1, 127],
                (true, _, false) => &[127, 200],
            };
            let first = *rng.pick(edge);
            let literals = if rng.chance(25) {
                format!("if d {{ {} }} else {{ {} }}", first, rng.pick(edge))
            } else {
                first.to_string()
            };
            let typed = match rng.below(4) {
                0 => format!("{{ x + {} }}", leave(rng)),
                1 => format!("{{\n    _ = 0 + {}\n    x\n  }}", leave(rng)),
                2 => format!("{{\n    return {}\n    x\n  }}", rng.below(256)),
                _ => "{\n    _ = todo(\"not handled\")\n    x\n  }".to_string(),
            };
            let join = match rng.below(4) {
                0 => format!("if c {{ {} }} else {}", literals, typed),
                1 => format!("if c {} else {{ {} }}", typed, literals),
                2 => format!(
                    "if c {{ {} }} else if d {{ {} }} else {}",
                    literals,
                    rng.pick(edge),
                    typed
                ),
                _ => format!(
                    "match c {{\n    true => {{ {} }}\n    false => {}\n  }}",
                    literals, typed
                ),
            };
            let operand = if element {
                format!("[{}, {}][0]", join, rng.below(3))
            } else {
                join
            };
            // The type beside the literals, a mask it holds, and the wider place.
            let (ty, mask, wide) = match signed {
                true => ("i8", 127, "i16"),
                false => ("u8", 255, "u16"),
            };
            let (place, value) = match op {
                0 => ("i16", format!("~({})", operand)),
                1 => (wide, format!("({}) << 1", operand)),
                2 => (wide, format!("({}) >> 1", operand)),
                3 => (wide, format!("({}) ^ {}", operand, mask)),
                4 => (wide, format!("({}) & {}", operand, mask)),
                5 => (wide, format!("({}) | {}", operand, mask)),
                _ if signed => ("bool", format!("~({}) == -{}", operand, first + 1)),
                _ => ("bool", format!("~({}) == {}", operand, 255 - first)),
            };
            let result = if op == 6 { "if y { 1 } else { 0 }" } else { "y" };
            format!(
                "pub fn {}(x: {}, c: bool, d: bool) -> i32 {{\n  val y: {} = {}\n  {}\n}}\n",
                name, ty, place, value, result
            )
        }
    };
    (name, text)
}

/// A public function `f{k}` with an operand of no type under some of the operators, each in a
/// branch of its own, which the lowering reads whether a call takes it or not: a `todo`, an
/// `unreachable` or an `if` that leaves both ways, under a unary operator, on either side of a
/// binary one, beside a parameter or a literal, or as the value of a compound assignment
/// (`coverage::operand_places`). The lowering once asked `~` for the type it works in before it
/// knew that its operand leaves, and refused `~todo("")` (the nightly fuzz run of 2026-12-22).
fn leaving_operands(rng: &mut Rng, k: usize) -> (String, String) {
    let name = format!("f{}", k);
    let mut text = format!(
        "pub fn {}(k: u8, x: i16, c: bool) -> i16 {{\n  var z = x\n  if c {{ z = 0 }}\n",
        name
    );
    for (i, place) in coverage::operand_places().iter().enumerate() {
        if !rng.chance(30) {
            continue;
        }
        let operand = *rng.pick(&[
            "todo(\"not handled\")",
            "unreachable(\"ruled out\")",
            "(if c { return 1 } else { return x })",
            "(if c { todo(\"not handled\") } else { unreachable(\"ruled out\") })",
        ]);
        let other = match (place.takes_bools(), rng.below(2)) {
            (true, 0) => "c",
            (true, _) => "(x < 1)",
            (false, 0) => "x",
            (false, _) => "1",
        };
        let statement = place.statement(operand, other);
        text.push_str(&format!("  if k == {} {{ {} }}\n", i, statement));
    }
    text.push_str("  z\n}\n");
    (name, text)
}

/// How often, of every hundred, a refined program ends with a function of [`refined_ranges`].
const RANGED_CHANCE: u64 = 40;

/// A public function `f{k}` in which the static range of a refined name decides whether an exact
/// operation has a machine type (`core-calculus.md`, item 4). Half take a parameter whose
/// refinement holds no value of its type, its ends equal, reversed or both past one end of the
/// type, whose static range is its type's: every call traps at its entry, and the body is lowered all the
/// same. Half change a variable of a refinement by a compound assignment whose exact result fits
/// 128 bits for the refinement's values and not always for the type's. The lowering once refused
/// a function of each kind that the checker had passed (the nightly fuzz run of 2026-12-23, and
/// the review of its fix).
fn refined_ranges(rng: &mut Rng, k: usize) -> (String, String) {
    let name = format!("f{}", k);
    let narrow: Vec<IntT> = INTS.iter().copied().filter(|t| t.bits <= 64).collect();
    let text = if rng.chance(50) {
        // `u64` half the time: beside a wide operand the ends of a range decide its machine type.
        let x = match rng.below(2) {
            0 => *rng.pick(&narrow),
            _ => U64,
        };
        let w = *rng.pick(&narrow);
        let past = w.max().add(Num::small(1)).expect("a type of 64 bits");
        let refinement = match rng.below(4) {
            0 => format!("[{0}..{0}]", rng.below(100)),
            1 => format!("[{}..{}]", rng.below(100), w.min()),
            2 => {
                let below = w.min().sub(Num::small(1)).expect("a type of 64 bits");
                let least = below.sub(Num::small(rng.below(100) as i64));
                format!("[{}..={}]", least.expect("a small sum"), below)
            }
            _ => format!(
                "[{}..={}]",
                past,
                past.add(Num::small(9)).expect("a small sum")
            ),
        };
        let mut values = vec![
            "x + w",
            "w - x",
            "(x + w) * 2",
            "if x == 0 { x } else { w }",
            "[x, w][0]",
        ];
        // Beside a signed `w`, whose type holds negative values, the sum may need more than 128
        // bits (`E0222`).
        if !w.signed && !x.signed {
            values.push("w + x * x");
        }
        let value = rng.pick(&values);
        format!(
            "pub fn {}(x: {}, w: {}{}) -> i128 = {}\n",
            name, x.name, w.name, refinement, value
        )
    } else {
        let place = *rng.pick(&narrow);
        let wide = ["u32", "u64", "u64"];
        let (c, d) = (*rng.pick(&wide), *rng.pick(&wide));
        // Twice the product of two `u64` may pass 128 bits, so a place multiplied is at most 1.
        let (most, change) = if rng.chance(50) {
            (1, "y *= c * d")
        } else {
            (1 + rng.below(100), "if c == 0 { y += c * d }")
        };
        format!(
            "pub fn {}(c: {}, d: {}) -> {} {{\n  var y: {}[0..={}] = 0\n  {}\n  y\n}}\n",
            name, c, d, place.name, place.name, most, change
        )
    };
    (name, text)
}

fn field_text(f: &GField) -> String {
    let range = |r: R| match (f.exclusive, r.hi.add(Num::small(1))) {
        (true, Some(end)) => format!("[{}..{}]", r.lo, end),
        _ => format!("[{}..={}]", r.lo, r.hi),
    };
    match (&f.ty, f.refine) {
        (Ty::Int(t), Some(r)) => format!("{}: {}{}", f.name, t.name, range(r)),
        (Ty::Array(n, e), Some(r)) => format!("{}: [{}]{}{}", f.name, n, e, range(r)),
        (ty, _) => format!("{}: {}", f.name, ty),
    }
}

fn compound(op: Op) -> &'static str {
    match op {
        Op::Add => "+=",
        Op::Sub => "-=",
        Op::Mul => "*=",
        Op::Div => "/=",
        Op::Rem => "%=",
        Op::BitAnd => "&=",
        Op::BitOr => "|=",
        Op::BitXor => "^=",
        Op::Shl => "<<=",
        _ => ">>=",
    }
}

fn req_text(r: &Req, params: &[Param]) -> String {
    let n = |i: usize| params[i].name.clone();
    match *r {
        Req::Bound(a, op, c) => format!("{} {} {}", n(a), op.text(), c),
        Req::Order(a, op, b) => format!("{} {} {}", n(a), op.text(), n(b)),
        Req::Sum(a, b, c) => {
            // The sum is exact, and the literal takes its type: one past it states its own.
            let sum = if let (Ty::Int(x), Ty::Int(y)) = (&params[a].ty, &params[b].ty) {
                Cls::One(*x).join(Cls::One(*y))
            } else {
                Cls::Lit
            };
            let c = match suffix_beside(c, sum) {
                Some(t) => format!("{}_{}", c, t.name),
                None => c.to_string(),
            };
            format!("{} + {} <= {}", n(a), n(b), c)
        }
        Req::Below(a, b) => format!("{} < {}.len", n(a), n(b)),
    }
}

// -------------------------------------------------------------------- programs that check

/// Each bit operation of literals alone of `program` the checker types otherwise than the
/// generator wrote it (`Program::bits`), as a problem. The generator's model of the type such
/// literals take (`core-calculus.md`, item 5; `G::lit`) is checked here against the checker's
/// own table (`Typing::literals`), wherever that model is held, so that a check dropped where
/// it lets a wrong type through fails at once. One that guards only what no generated program
/// writes is held by `test_literal_bits_take_the_type_of_their_whole_expression` instead: the
/// arithmetic of two types around literals alone, which the generator writes only rarely, and
/// literals alone as a joined value, which it never writes. One no expression of the checked
/// program spans is a problem too.
pub fn literals_as_written(program: &Program, module: &CheckedModule) -> Vec<String> {
    let mut out = Vec::new();
    for (at, t) in &program.bits {
        let text = program.text.get(at.clone()).unwrap_or("");
        let spanned: Vec<(mente_syntax::Span, Option<mente_sema::literals::Taken>)> = module
            .functions
            .iter()
            .flatten()
            .flat_map(|f| {
                f.syntax
                    .tree
                    .exprs
                    .iter()
                    .enumerate()
                    .filter(|(_, e)| e.span.start == at.start && e.span.end == at.end)
                    .map(|(k, e)| (e.span, f.typing.literals.get(k).copied().flatten()))
            })
            .collect();
        let taken = spanned
            .iter()
            .find_map(|(span, taken)| Some((*span, (*taken)?)));
        let said = match (taken, spanned.first()) {
            (Some((_, taken)), _)
                if u32::from(taken.ty.machine_bits()) == t.bits && taken.ty.signed == t.signed =>
            {
                continue;
            }
            (Some((span, taken)), _) => format!(
                "at {}:{} was written in {}, and the checker gives its literals {}",
                span.line, span.col, t.name, taken.ty.name
            ),
            (None, Some((span, None))) => format!(
                "at {}:{} was written in {}, and the checker gives it no type of literals alone",
                span.line, span.col, t.name
            ),
            (None, Some((_, Some(_)))) | (None, None) => format!(
                "at byte {} was written in {}, and no expression of the checked program spans it",
                at.start, t.name
            ),
        };
        out.push(format!("seed {}: `{}` {}", program.seed, text, said));
    }
    out
}

/// A generated program that passes every check, Tier 1 included, so that the three paths run
/// it: the program of its seed, with each function Tier 1 refused generated again.
pub struct Checked {
    pub program: Program,
    /// The checked module; none when `problems` tells why the program does not check.
    pub module: Option<CheckedModule>,
    /// Each narrowing Tier 1 proved always traps (`E0508`), whose function was generated again,
    /// with what the reference interpreter saw of the claim.
    pub claims: Vec<AlwaysTraps>,
    /// The functions of the program the generator writes, and how many times one was generated
    /// again, by why.
    pub regenerated: Regenerated,
    /// The attempt each function of the program is at, the first where none is given: with the
    /// seed, what gives the program again ([`generated`]).
    pub attempts: Vec<u32>,
    /// What no generated program may show: a diagnostic other than `E0508`, which is a bug of
    /// the generator; an `E0508` the reference interpreter contradicts, which is a bug of
    /// Tier 1; a program that still has one, a function past the harnesses' allowance or a
    /// function written to relate two values past the variables Tier 1 relates, after
    /// [`MAX_ROUNDS`]; and a loop Tier 1 replays
    /// from its memo other than analysing it again gives (`mente_sema::tier1_loop_replays`).
    pub problems: Vec<String>,
    /// The most expressions and statements a function of any attempt held, and which function
    /// that was, by its seed and name ([`too_large`]).
    pub largest: (usize, String),
    /// The bound on a function's size every attempt was held to: [`MAX_FUNCTION_NODES`] for
    /// [`checked`].
    pub bound: usize,
}

/// The functions generated programs hold that the generator writes, the programs' own and the
/// routed ones ([`Written::Own`], [`Written::Routed`]), each once, and how many times one was
/// generated again, by why: for a narrowing Tier 1 proved always traps (`E0508`), a function of
/// several claims once for them all, of each kind; past the harnesses' allowance
/// ([`too_deep`]); and past the variables Tier 1 relates ([`past_the_relational_limit`]). The
/// meeting arrays, the deep recursion and the loops' helpers are written from sources of their
/// own and never generated again, so they are not counted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Regenerated {
    pub own: usize,
    pub routed: usize,
    pub own_traps: usize,
    pub routed_traps: usize,
    /// How many times a function was generated again for an operation Tier 1 proved always
    /// traps, a division or a remainder by 0, a shift past its width or an index past its array
    /// (`E0508`, `typed-operations-that-always-trap`), and for no narrowing, of either kind.
    pub operations: usize,
    pub deep: usize,
    pub wide: usize,
}

impl Regenerated {
    /// The functions written, of both kinds.
    pub fn written(&self) -> usize {
        self.own + self.routed
    }

    /// The functions generated again for an `E0508`, of both kinds.
    pub fn traps(&self) -> usize {
        self.own_traps + self.routed_traps
    }

    /// The functions generated again, for any reason.
    pub fn total(&self) -> usize {
        self.traps() + self.operations + self.deep + self.wide
    }

    /// These counts, with the functions `program` holds as those written.
    fn of(self, program: &Program) -> Regenerated {
        Regenerated {
            own: program.count_of(Written::Own),
            routed: program.count_of(Written::Routed),
            ..self
        }
    }
}

impl std::ops::AddAssign for Regenerated {
    fn add_assign(&mut self, other: Regenerated) {
        self.own += other.own;
        self.routed += other.routed;
        self.own_traps += other.own_traps;
        self.routed_traps += other.routed_traps;
        self.operations += other.operations;
        self.deep += other.deep;
        self.wide += other.wide;
    }
}

/// `n` of `of` as a number in a hundred, to the nearest tenth.
fn per_hundred(n: usize, of: usize) -> String {
    let tenths = (n * 1000 + of / 2).checked_div(of).unwrap_or(0);
    format!("{}.{}", tenths / 10, tenths % 10)
}

impl fmt::Display for Regenerated {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} functions written, {} of the programs' own and {} routed; generated again for a \
             narrowing Tier 1 proved always traps (E0508) {} times of the own, {} in a hundred, \
             and {} of the routed, {} in a hundred; for an operation that always traps {} times, \
             {} in a hundred; past the harnesses' allowance {} times, {} in ten thousand, past the \
             variables Tier 1 relates {}, {} in ten thousand",
            self.written(),
            self.own,
            self.routed,
            self.own_traps,
            per_hundred(self.own_traps, self.own),
            self.routed_traps,
            per_hundred(self.routed_traps, self.routed),
            self.operations,
            per_hundred(self.operations, self.written()),
            self.deep,
            per_hundred(self.deep * 100, self.written()),
            self.wide,
            per_hundred(self.wide * 100, self.written())
        )
    }
}

/// A narrowing or an operation Tier 1 proved always traps where it is reached (`E0508`), in a
/// generated function, and the runs of that function that checked it.
#[derive(Clone, Debug)]
pub struct AlwaysTraps {
    pub function: String,
    pub line: u32,
    pub col: u32,
    /// The operation, as Tier 1's message names it: `narrowing`, `division`, `remainder`,
    /// `shift` or `index`.
    pub operation: String,
    /// The claim, as Tier 1 words it.
    pub message: String,
    /// Whether the runs can see the value the claim is about: that of the expression it points
    /// at, or of the compound assignment whose right side it points at, `x + e` for `e`.
    pub seen: bool,
    /// The calls made of the function.
    pub calls: usize,
    /// Those that gave the value: every time outside its type, as claimed.
    pub reached: usize,
    /// The value seen nearest the bound claimed, on its side of it.
    pub nearest: Option<String>,
    /// How the call that served the check best ended: for a claim never reached, the call
    /// that came furthest toward it.
    pub furthest: String,
}

impl AlwaysTraps {
    /// Whether the claim is a narrowing's, where an operation's is a division's, a remainder's,
    /// a shift's or an index's.
    fn narrowing(&self) -> bool {
        self.operation == "narrowing"
    }
}

/// The name of the routed function at place `k` of a program: `r` and its place, apart from the
/// `f` the program's own functions, the meeting arrays and the deep recursion take.
fn routed_name(k: usize) -> String {
    format!("r{}", k)
}

/// The part every random source of a routed function adds to its own (`stream`), past those of
/// every other function's sources, so that the routed function a refined program ends with draws
/// apart from the functions written before it at its index (`meeting_arrays`, `deep_recursion`).
const ROUTED_LANE: u64 = 4 << 32;

/// The least magnitude of an operand [`Gen::near_edge`] reads as lying near 2^62 or beyond.
const EDGE_OPERAND: u128 = 1 << 61;

/// The most bindings a function that must prove a relation between two values declares
/// ([`Gen::relates`]), which keeps most such functions within the variables Tier 1 relates;
/// one past them all the same, by its parameters' scalars and the places it indexes, is
/// generated again ([`checked`]).
const RELATED: usize = 30;

/// The most arms a `match` writes each with an expression or a block of its own. Past them, as only a
/// match that covers an 8-bit type by its literals has, 256, each arm is a leaf, a literal or a
/// discard of one. A call takes one arm of 256, so the rest are text that no call runs: arms that
/// held expressions and blocks, and matches of 256 arms again, multiplied a function's text 256
/// times a level, to 201,880 expressions and statements over seeds 0 to 2999; arms that narrowed a
/// binding of the scrutinee, which their pattern bounds, held narrowings Tier 1 proves always trap
/// where no call of a few hundred reaches (the nightly of 2026-11-22, whose claims never reached sat
/// in four such functions, 1219 of them in one); and arms that called a function of refined
/// parameters, each with a guard of each argument before the statement, held a function of 57,532
/// over seeds 4000 to 7999 with no match nested at all. A match of fewer arms, every other one,
/// keeps them.
const MAX_FULL_ARMS: usize = 16;

/// The most expressions and statements a generated function holds, of every attempt the
/// generator writes. Over the 42,000 programs of seeds 0 to 15999, the range of 2026-11-22 and
/// their checked sets, measured on runners, the largest function holds 5,815. The smallest
/// function whose text multiplied, measured before the arms of a match of 256 arms became leaves
/// ([`MAX_FULL_ARMS`]), held 57,532, with no match nested; written full, such matches give
/// functions of 74,654 to 195,554 over seeds 0 to 299, and gave 201,880 nested. The bound lies
/// about the middle of that gap on a scale of ratios, 4.1 times above the largest function and
/// 2.4 times below the smallest that multiplied: room for the tail the nightlies meet, and below
/// any function whose text multiplies.
pub const MAX_FUNCTION_NODES: usize = 24_000;

// The two sides of the bound's derivation: four times the largest function measured, 5,815, and
// below the smallest whose text multiplied, 57,532.
const _: () = assert!(4 * 5_815 <= MAX_FUNCTION_NODES && MAX_FUNCTION_NODES < 57_532);

/// Each function of `program` that holds more expressions and statements than `most`, as a
/// problem, and the most any of them holds, with which function that is.
fn too_large(program: &Program, most: usize) -> (Vec<String>, (usize, String)) {
    let mut over = Vec::new();
    let mut largest = (0, String::new());
    let Ok(module) = mente_syntax::parse_module(&program.text) else {
        return (over, largest);
    };
    for f in mente_sema::parse_qualified(&program.text, &module)
        .into_iter()
        .filter_map(|p| p.syntax)
    {
        let size = f.tree.exprs.len() + f.tree.stmts.len();
        if size > largest.0 {
            largest = (size, format!("seed {} `{}`", program.seed, f.name));
        }
        if size > most {
            over.push(format!(
                "seed {}: `{}` holds {} expressions and statements, above the {} a generated \
                 function may hold: its text multiplies",
                program.seed, f.name, size, most
            ));
        }
    }
    (over, largest)
}

/// How many times a program's functions are generated again before it is given up.
const MAX_ROUNDS: usize = 12;

/// The calls the reference interpreter makes of a function to check a claim about it.
const CLAIM_CALLS: CallPlan = CallPlan {
    random: 24,
    exhaustive: 256,
};

/// The calls made after those, when they are not every call there is: each changes the
/// arguments of the call that served the check best, to reach the value the claim is about,
/// and then to bring it nearer the bound claimed.
const CLAIM_SEARCH: usize = 400;

/// The most times a run of generated programs generates a function again for a narrowing Tier 1
/// proves always traps (`E0508`), for every hundred functions it writes, the programs' own and
/// the routed ones ([`Regenerated`]), and the few more any run may have. A generator that writes
/// more of them than this has lost what it knows of the values it narrows. Counted per hundred
/// functions, it holds whatever number of functions a program has: the routed functions of pull
/// request 217 added two to each refined program.
///
/// Over seeds 0 to 15999 and their checked set, 32,000 programs measured on runners, 3,728 of
/// 116,834 functions written were generated again for an `E0508`, 3.2 in a hundred: 3.3 of the
/// programs' own and 2.9 of the routed, and no run of 4000 programs passed 3.5. The programs' own
/// functions are generated again as often as before pull request 217, 385 times over seeds 0 to
/// 3999 and 362 over their checked set, as on `main` before it. The bar per hundred programs it
/// replaces, 12, stood a quarter above the rate of `main` before pull request 217, 9.6 in a
/// hundred programs; this bar keeps that margin over the rate per hundred functions, rounded.
pub const MAX_REGENERATED_PER_HUNDRED: usize = 4;
const REGENERATED_ROOM: usize = 6;

/// The most times a run of generated programs generates a function again for an operation
/// Tier 1 proves always traps, a division or a remainder by 0, a shift past its width or an
/// index past its array (`E0508`, `typed-operations-that-always-trap`), for every hundred
/// functions it writes, and the same few more as [`MAX_REGENERATED_PER_HUNDRED`]. Each such
/// refusal's claim is checked by runs, which share nothing with Tier 1, and its function
/// generated again, as a narrowing's is. The generator writes most of them on purpose, to trap
/// at run time, through operands Tier 1 now knows; the rest it writes where Tier 1 knows a
/// value it does not, such as a loop's counter after a loop that runs to its end. Over seeds 0
/// to 15999 and their checked sets on runners, with pull request 222's leaf arms, 9,551 of
/// 116,834 functions written were generated again for such an operation, 8.2 in a hundred, and
/// no set of 4000 programs passed 8.4; the bar stands a quarter above the rate, rounded up, as
/// [`MAX_UNREACHED_PER_HUNDRED`] stands above its own.
pub const MAX_OPERATIONS_PER_HUNDRED: usize = 11;

/// The most times a run of generated programs generates a function again past the harnesses'
/// allowance ([`too_deep`]), for every ten thousand functions it writes, and the same few more as
/// [`MAX_REGENERATED_PER_HUNDRED`]. Generating again turns such a refusal into a retry, so a
/// generator that drifts past the allowance, and narrows what the paths are tested on with it,
/// is seen only here. Over seeds 0 to 15999 and their checked sets on runners, none of 116,834
/// functions written was generated again past it. The bar stands a quarter above the rate,
/// rounded up, counted in ten thousand functions: in a hundred, the rounding alone would allow
/// 146 a run of 4000 programs.
pub const MAX_DEEP_PER_TEN_THOUSAND: usize = 0;

/// The most times a run of generated programs generates a function again past the variables
/// Tier 1 relates ([`past_the_relational_limit`]), for every ten thousand functions it writes,
/// and the same few more as [`MAX_REGENERATED_PER_HUNDRED`]. Before pull request 231 such a
/// function was a refusal of Tier 1's; since, it is a retry, and a generator whose relating
/// functions grow past the limit, which narrows what Tier 1's relational domain is tested on, is
/// seen only here. Over the same runs, one of 116,834 functions written was, the routed function
/// of seed 1099511643566, 0.09 in ten thousand; the bar stands a quarter above the rate, rounded
/// up, in ten thousand as [`MAX_DEEP_PER_TEN_THOUSAND`] counts.
pub const MAX_WIDE_PER_TEN_THOUSAND: usize = 1;

/// The most functions generated again that a bar of `per` in every `unit` functions written
/// allows of `written`, and the few more any run may have.
fn allowed(per: usize, unit: usize, written: usize) -> usize {
    per * written / unit + REGENERATED_ROOM
}

/// The most claims of a run, of every hundred, whose value no call of the reference
/// interpreter reached, and the few more any run may have: such a claim was not checked. Of
/// the claims of seeds 0 to 15999, measured on runners once the arms of a match of 256 arms
/// became leaves ([`MAX_FULL_ARMS`]), 728 of 1967 were never reached, 37.0 in a hundred, and no
/// run of 4000 programs passed 39.4; the bar stands a quarter above that share, rounded up, the
/// margin the bar of 55 had over the 43 in a hundred it was set on. On the generator before,
/// twelve times as many calls reached no more of the claims of the first thousand seeds: they
/// stand where no argument leads, in a loop of no rounds, an arm no value takes, or after a
/// statement that traps or leaves on every call, which neither the generator nor Tier 1 knows.
/// Counted per claim, the share moves with one function's claims, as the nightly of 2026-11-22's
/// did with one function's 1219; counting the functions whose claims no run reaches would hold
/// that class.
pub const MAX_UNREACHED_PER_HUNDRED: usize = 47;
const UNREACHED_ROOM: usize = 3;

/// The most claims of an operation Tier 1 proves always traps, a division or a remainder by 0,
/// a shift past its width or an index past its array, of every hundred, whose value no call of
/// the reference interpreter reached, and the same few more as [`MAX_UNREACHED_PER_HUNDRED`].
/// They are counted apart from a narrowing's, as the functions generated again for them are, so
/// that neither kind's share hides the other's. Over seeds 0 to 15999 and their checked sets on
/// runners, with pull request 222's leaf arms, 2,827 of 10,144 such claims were never reached,
/// 27.9 in a hundred, and no set of 4000 programs passed 28.9; most are an index's, in an arm or
/// a loop no argument leads to. The bar stands a quarter above the rate, rounded up, as
/// [`MAX_UNREACHED_PER_HUNDRED`] stands above its own.
pub const MAX_UNREACHED_OPERATIONS_PER_HUNDRED: usize = 35;

/// What the functions and claims of a run of generated programs show that none may: more
/// functions generated again for an `E0508` or for an operation than [`MAX_REGENERATED_PER_HUNDRED`]
/// and [`MAX_OPERATIONS_PER_HUNDRED`] allow of the functions written, more past the harnesses'
/// allowance or past the variables Tier 1 relates than [`MAX_DEEP_PER_TEN_THOUSAND`] and
/// [`MAX_WIDE_PER_TEN_THOUSAND`] allow, and more claims never reached than
/// [`MAX_UNREACHED_PER_HUNDRED`] and [`MAX_UNREACHED_OPERATIONS_PER_HUNDRED`] allow of the
/// claims of each kind.
/// `claims` holds each with its seed.
pub fn beyond_the_bars(regenerated: &Regenerated, claims: &[(u64, AlwaysTraps)]) -> Vec<String> {
    let mut out = Vec::new();
    let written = regenerated.written();
    for (count, per, unit, why) in [
        (
            regenerated.traps(),
            MAX_REGENERATED_PER_HUNDRED,
            100,
            "for a narrowing that always traps",
        ),
        (
            regenerated.operations,
            MAX_OPERATIONS_PER_HUNDRED,
            100,
            "for an operation that always traps",
        ),
        (
            regenerated.deep,
            MAX_DEEP_PER_TEN_THOUSAND,
            10_000,
            "past the harnesses' allowance",
        ),
        (
            regenerated.wide,
            MAX_WIDE_PER_TEN_THOUSAND,
            10_000,
            "past the variables Tier 1 relates",
        ),
    ] {
        let most = allowed(per, unit, written);
        if count > most {
            out.push(format!(
                "{} functions were generated again {}, above the {} that {} functions written may \
                 have: the generator writes more of them than it did",
                count, why, most, written
            ));
        }
    }
    for (narrowing, bar, what) in [
        (true, MAX_UNREACHED_PER_HUNDRED, "a narrowing"),
        (false, MAX_UNREACHED_OPERATIONS_PER_HUNDRED, "an operation"),
    ] {
        let (of, unreached) = kind_of(claims, narrowing);
        let most = bar * of / 100 + UNREACHED_ROOM;
        if unreached > most {
            out.push(format!(
                "{} of {} claims that {} always traps were never reached by a run, above the {} \
                 that may be: they are not checked",
                unreached, of, what, most
            ));
        }
    }
    out
}

/// The claims of a narrowing, or of an operation, and how many of them no run reached.
fn kind_of(claims: &[(u64, AlwaysTraps)], narrowing: bool) -> (usize, usize) {
    let of = claims.iter().filter(|(_, c)| c.narrowing() == narrowing);
    (
        of.clone().count(),
        of.filter(|(_, c)| c.reached == 0).count(),
    )
}

/// How many claims a run saw hold and how many none reached, of a narrowing and of an operation,
/// which [`beyond_the_bars`] holds to a bar each.
pub fn claims_counted(claims: &[(u64, AlwaysTraps)]) -> String {
    let reached = claims.iter().filter(|(_, c)| c.reached > 0).count();
    let (narrowings, narrowings_unreached) = kind_of(claims, true);
    let (operations, operations_unreached) = kind_of(claims, false);
    format!(
        "{} claims, {} of them seen to hold in a run, {} never reached; {} of a narrowing, {} of \
         them never reached, and {} of an operation, {} of them never reached",
        claims.len(),
        reached,
        claims.len() - reached,
        narrowings,
        narrowings_unreached,
        operations,
        operations_unreached
    )
}

/// The lines a run prints of its claims: the functions written and generated again, the claims
/// counted ([`claims_counted`]), and each claim no run reached, with the furthest it was told.
pub fn claims_summary(regenerated: &Regenerated, claims: &[(u64, AlwaysTraps)]) -> String {
    let mut s = format!("{}: {}", regenerated, claims_counted(claims));
    for (seed, c) in claims.iter().filter(|(_, c)| c.reached == 0) {
        s.push_str(&format!(
            "\nnever reached: seed {} `{}` {}:{}, where the furthest of {} calls ends: {}\n  {}",
            seed, c.function, c.line, c.col, c.calls, c.furthest, c.message
        ));
    }
    s
}

/// The program of `seed` that passes every check. A function with a narrowing or an operation
/// Tier 1 proves always traps is refused (`E0508`): the reference interpreter first runs the
/// function on generated arguments, and every value the narrowed expression or the operand takes
/// must be one that traps, as Tier 1 claims, or the claim is reported as a problem; then the
/// function's body is generated again, under the same signature. Nothing else may refuse a
/// generated program.
pub fn checked(seed: u64) -> Checked {
    checked_within(seed, MAX_FUNCTION_NODES)
}

/// [`checked`], with `most` the bound on a function's size in place of
/// [`MAX_FUNCTION_NODES`], so that a test can see the bound applied.
fn checked_within(seed: u64, most: usize) -> Checked {
    checked_with(seed, most, |attempts| generated(seed, attempts))
}

/// [`checked_within`] over the programs `generate` gives for each function's attempts, which
/// the tests write by hand.
fn checked_with(seed: u64, most: usize, generate: impl Fn(&[u32]) -> Program) -> Checked {
    let mut attempts: Vec<u32> = Vec::new();
    let mut claims = Vec::new();
    let mut regenerated = Regenerated::default();
    let mut problems = Vec::new();
    let mut largest = (0, String::new());
    for round in 0.. {
        let program = generate(&attempts);
        // Every attempt the generator writes is held to the bound of a function's size, those
        // Tier 1 refuses among them, whose claims the reference interpreter checks.
        let (over, held) = too_large(&program, most);
        for p in over {
            if !problems.contains(&p) {
                problems.push(p);
            }
        }
        if held.0 > largest.0 {
            largest = held;
        }
        let tried = attempts.clone();
        let held = largest.clone();
        let refused = move |program: Program, claims, problems| Checked {
            regenerated: regenerated.of(&program),
            program,
            module: None,
            claims,
            problems,
            attempts: tried,
            largest: held,
            bound: most,
        };
        let diagnostics = match panic::catch_unwind(|| mente_sema::check_program(&program.text)) {
            Ok(Ok(module)) => {
                let deep = too_deep(&program, &module);
                let wide = past_the_relational_limit(&program, |name| {
                    let f = module
                        .index(name)
                        .and_then(|i| module.functions[i].as_ref());
                    f.map(|f| f.variables)
                });
                if deep.is_empty() && wide.is_empty() {
                    match panic::catch_unwind(|| mente_sema::tier1_loop_replays(&program.text)) {
                        Ok(replays) => {
                            for (name, _, spans) in replays {
                                problems.extend(spans.iter().map(|s| {
                                    format!(
                                        "seed {}: `{}` replays the loop at {}:{} other than its analysis gives",
                                        seed, name, s.line, s.col
                                    )
                                }));
                            }
                        }
                        Err(payload) => problems.push(format!(
                            "seed {}: Tier 1 panicked replaying its loops: {}",
                            seed,
                            panic_message(&*payload)
                        )),
                    }
                    problems.extend(literals_as_written(&program, &module));
                    return Checked {
                        regenerated: regenerated.of(&program),
                        program,
                        module: Some(module),
                        claims,
                        problems,
                        attempts,
                        largest,
                        bound: most,
                    };
                }
                if round == MAX_ROUNDS {
                    problems.push(if deep.is_empty() {
                        wider(seed)
                    } else {
                        deeper(seed)
                    });
                    return refused(program, claims, problems);
                }
                attempts.resize(program.functions.len(), 0);
                let wide: Vec<usize> = wide.into_iter().filter(|k| !deep.contains(k)).collect();
                regenerated.deep += deep.len();
                regenerated.wide += wide.len();
                for k in deep.into_iter().chain(wide) {
                    attempts[k] += 1;
                }
                continue;
            }
            Ok(Err(diagnostics)) => diagnostics,
            Err(payload) => {
                problems.push(format!(
                    "seed {}: the checker panicked: {}",
                    seed,
                    panic_message(&*payload)
                ));
                return refused(program, claims, problems);
            }
        };
        let others: Vec<String> = diagnostics
            .iter()
            .filter(|d| d.code != "E0508")
            .map(|d| {
                format!(
                    "seed {}: {} at {}:{}: {}",
                    seed, d.code, d.primary.line, d.primary.col, d.message
                )
            })
            .collect();
        if !others.is_empty() {
            let reports = mente_sema::tier1_reports(&program.text);
            let wide = past_the_relational_limit(&program, |name| {
                let report = reports.iter().find(|(n, _)| n == name);
                report.map(|(_, r)| r.variables)
            });
            if wide.is_empty() {
                problems.extend(others);
                return refused(program, claims, problems);
            }
            if round == MAX_ROUNDS {
                problems.extend(others);
                problems.push(wider(seed));
                return refused(program, claims, problems);
            }
            // The refusals set aside here may hold one the box did not cause, in the wide
            // function itself, which generating it again drops: the function is counted among
            // those generated again, which a bar holds (`beyond_the_bars`), so a drop is never
            // silent.
            attempts.resize(program.functions.len(), 0);
            regenerated.wide += wide.len();
            for k in wide {
                attempts[k] += 1;
            }
            continue;
        }
        if round == MAX_ROUNDS {
            problems.push(format!(
                "seed {}: a narrowing or an operation still always traps after {} rounds of generating its function again",
                seed, MAX_ROUNDS
            ));
            return refused(program, claims, problems);
        }
        // Tier 1 alone refuses the program, so without it the functions run.
        let kept =
            match panic::catch_unwind(|| mente_sema::check_program_without_proofs(&program.text)) {
                Ok(Ok(kept)) => kept,
                Ok(Err(_)) => {
                    problems.push(format!(
                    "seed {}: Tier 1 alone refuses the program, which does not check without it",
                    seed
                ));
                    return refused(program, claims, problems);
                }
                Err(payload) => {
                    problems.push(format!(
                        "seed {}: the checker panicked without proofs: {}",
                        seed,
                        panic_message(&*payload)
                    ));
                    return refused(program, claims, problems);
                }
            };
        attempts.resize(program.functions.len(), 0);
        // A function deeper than the harnesses' bound is generated again before the reference
        // interpreter runs anything of the program.
        let deep = too_deep(&program, &kept);
        if !deep.is_empty() {
            regenerated.deep += deep.len();
            for k in deep {
                attempts[k] += 1;
            }
            continue;
        }
        let (mut again, mut operations) = (BTreeSet::new(), BTreeSet::new());
        for d in &diagnostics {
            let Some(k) = program
                .functions
                .iter()
                .position(|(_, at, _)| at.contains(&d.primary.start))
            else {
                problems.push(format!(
                    "seed {}: E0508 at {}:{}, in no function",
                    seed, d.primary.line, d.primary.col
                ));
                return refused(program, claims, problems);
            };
            let claim = always_traps(&kept, &program, k, d, &mut problems);
            if claim.operation == "narrowing" {
                again.insert(k);
            } else {
                operations.insert(k);
            }
            claims.push(claim);
        }
        for &k in again.union(&operations) {
            if !again.contains(&k) {
                regenerated.operations += 1;
            } else if program.functions[k].2 == Written::Routed {
                regenerated.routed_traps += 1;
            } else {
                regenerated.own_traps += 1;
            }
            attempts[k] += 1;
        }
    }
    unreachable!("the rounds end at MAX_ROUNDS")
}

/// The functions of `program` whose calls would take more host memory than the harnesses'
/// allowance (`super::HOST_ALLOWANCE`; `mente_interp::host_bound_of_function`), by their index
/// among its functions: each is generated again, so that every generated program keeps within it.
fn too_deep(program: &Program, module: &CheckedModule) -> Vec<usize> {
    program
        .functions
        .iter()
        .enumerate()
        .filter(|(_, (name, _, _))| {
            module.index(name).is_some_and(|i| {
                !super::within_host_allowance(mente_interp::host_bound_of_function(module, i))
            })
        })
        .map(|(k, _)| k)
        .collect()
}

/// The functions of `program` written to have a fact proven that relates two values
/// ([`Gen::relates`]) and holding more variables than Tier 1 relates (`RELATIONAL_LIMIT`), by
/// their index among its functions, where `variables` gives the count Tier 1 gives a function by
/// its name. Past the limit Tier 1 holds each variable's bounds alone and cannot prove the
/// relation such a function was written to need, so each is generated again: the bound on its
/// bindings (`RELATED`) keeps most within the limit, and the count Tier 1 gives, which also counts
/// its parameters' scalars and the places it indexes, decides.
fn past_the_relational_limit(
    program: &Program,
    variables: impl Fn(&str) -> Option<usize>,
) -> Vec<usize> {
    let past = |k: usize| {
        let name = program.functions.get(k).map(|(name, _, _)| name.as_str());
        name.and_then(&variables)
            .is_some_and(|n| !mente_sema::octagon::relational(n))
    };
    program
        .relating
        .iter()
        .copied()
        .filter(|&k| past(k))
        .collect()
}

/// A program with a function written to relate two values that still holds more variables than
/// Tier 1 relates after every round of generating it again: a bug of the generator.
fn wider(seed: u64) -> String {
    format!(
        "seed {}: a function written to relate two values still holds more than the {} variables Tier 1 relates after {} rounds of generating it again",
        seed, RELATIONAL_LIMIT, MAX_ROUNDS
    )
}

/// A program still beyond the harnesses' allowance after every round of generating its functions
/// again: a bug of the generator.
fn deeper(seed: u64) -> String {
    format!(
        "seed {}: a function still passes the host allowance of {} bytes after {} rounds of generating it again",
        seed,
        super::HOST_ALLOWANCE,
        MAX_ROUNDS
    )
}

/// What an `E0508` claims of the value it points at: that it is at most a bound, at least one, or
/// one value alone, where the operation needs it elsewhere: a narrowing within the integer type it
/// narrows into, a shift's amount and an index within their bounds, and a divisor other than 0
/// (`typed-operations-that-always-trap` in `docs/design-review.md`).
#[derive(Clone, Copy, Debug, PartialEq)]
struct Claim {
    side: Side,
    bound: i128,
    needs: Needs,
    /// Whether the value is that of the expression the diagnostic points at.
    seen: bool,
}

/// The values an `E0508` claims: at most its bound, at least it, it alone, or either at most it or
/// at least the bound `Either` holds, where the states that trap the check lie on both sides of
/// what it needs, at two returns of a routed `ensures` say.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Side {
    AtMost,
    AtLeast,
    Is,
    Either(i128),
}

/// What an operation needs of the value an `E0508` claims of.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Needs {
    /// A narrowing: a value of the integer type.
    Type(mente_sema::types::IntTy),
    /// A shift's amount or an index: a value within these bounds.
    Within(i128, i128),
    /// A divisor: a value other than 0.
    NonZero,
}

impl Claim {
    /// The claim of an `E0508`'s `message`, whose span holds `source`: none for a message of
    /// another form. Tier 1 writes the message, and this reads it, through one definition
    /// (`mente_sema::always_traps`), whose rules and claims are matched here exhaustively: a
    /// rule Tier 1 adds does not compile until it is read here.
    fn read(message: &str, source: &str) -> Option<Claim> {
        use mente_sema::always_traps::{Refusal, Rule, Said};
        let Refusal { what, said, rule } = Refusal::read(message)?;
        let (side, bound) = match said {
            Said::AtMost(h) => (Side::AtMost, h),
            Said::AtLeast(l) => (Side::AtLeast, l),
            Said::Either(h, l) => (Side::Either(l), h),
            Said::Is(n) => (Side::Is, n),
        };
        let needs = match rule {
            Rule::Narrowing(t) => Needs::Type(t),
            Rule::Shift(t) => Needs::Within(0, i128::from(t.shift_amounts()) - 1),
            // No index lies within an array of 0: every value is outside the bounds it needs.
            Rule::Index(len) => Needs::Within(0, i128::try_from(len).ok()? - 1),
            Rule::Division | Rule::Remainder => Needs::NonZero,
        };
        let seen = what.as_deref().is_none_or(|w| w == source);
        Some(Claim {
            side,
            bound,
            needs,
            seen,
        })
    }

    /// Whether the claim leaves the operation no value it needs: a bound outside the type on
    /// the side it bounds, outside the bounds on that side, both for a claim of either side, or 0
    /// alone for a divisor. A claim of any other kind does not say the operation always traps,
    /// whatever a run shows.
    fn traps(&self) -> bool {
        let bound = Int::from_i128(self.bound);
        match (self.needs, self.side) {
            (Needs::Type(t), Side::AtMost | Side::AtLeast) => {
                !bound.fits(t) && bound.is_negative() == (self.side == Side::AtMost)
            }
            (Needs::Within(lo, _), Side::AtMost) => self.bound < lo,
            (Needs::Within(_, hi), Side::AtLeast) => self.bound > hi,
            (Needs::NonZero, Side::Is) => self.bound == 0,
            (Needs::Type(_) | Needs::Within(..), Side::Either(least)) => {
                let one = |side: Side, bound: i128| {
                    Claim {
                        side,
                        bound,
                        ..*self
                    }
                    .traps()
                };
                one(Side::AtMost, self.bound) && one(Side::AtLeast, least)
            }
            (Needs::Type(_) | Needs::Within(..), Side::Is) | (Needs::NonZero, _) => false,
        }
    }

    /// How far `x` lies past the claim, toward contradicting it: above its bound for one of an
    /// upper bound, below it for one of a lower bound, and away from it on either side for one of
    /// a value alone, which a value contradicts on both, a divisor of 0 by a negative divisor as
    /// by a positive one, and between the two bounds for one of either side, the nearer counting.
    fn toward(&self, x: Int) -> Int {
        // `a - b`, held at the greatest magnitude past which no value lies.
        let past = |a: Int, b: Int| {
            let most = Int::from_u128(u128::MAX);
            a.checked_sub(b).unwrap_or(if a > b {
                most
            } else {
                Int::ZERO.checked_sub(most).unwrap_or(most)
            })
        };
        let bound = Int::from_i128(self.bound);
        match self.side {
            Side::AtMost => past(x, bound),
            Side::AtLeast => past(bound, x),
            Side::Is => Int::from_u128(past(x, bound).magnitude()),
            Side::Either(least) => past(x, bound).min(past(Int::from_i128(least), x)),
        }
    }

    /// Whether a narrowing into the type named `into` is the one the claim is of: a narrowing's
    /// claim is of the type it names, which a place may narrow into after another.
    fn narrowed_by(&self, into: &str) -> bool {
        match self.needs {
            Needs::Type(t) => t.name == into,
            Needs::Within(..) | Needs::NonZero => true,
        }
    }

    /// Whether the value counts as soon as it is given: an operation's operand, which the
    /// operation checks next, where a narrowed value counts once its narrowing reads it.
    fn immediate(&self) -> bool {
        !matches!(self.needs, Needs::Type(_))
    }

    /// The values claimed, as the message says them.
    fn said(&self) -> String {
        match self.side {
            Side::AtMost => format!("at most {}", self.bound),
            Side::AtLeast => format!("at least {}", self.bound),
            Side::Is => self.bound.to_string(),
            Side::Either(least) => format!("at most {} or at least {}", self.bound, least),
        }
    }

    /// What the operation takes of the value, as a problem names it.
    fn takes(&self) -> String {
        match self.needs {
            Needs::Type(t) => format!("fit `{}`", t.name),
            Needs::Within(lo, hi) => format!("lie within {} to {}", lo, hi),
            Needs::NonZero => "be other than 0".to_string(),
        }
    }

    /// Why `x`, a value the expression took, contradicts the claim, if it does.
    fn broken_by(&self, x: Int) -> Option<String> {
        let bound = Int::from_i128(self.bound);
        let needed = match self.needs {
            Needs::Type(t) => x
                .fits(t)
                .then(|| format!("{} fits `{}`, so the narrowing does not trap", x, t.name)),
            Needs::Within(lo, hi) => {
                (Int::from_i128(lo) <= x && x <= Int::from_i128(hi)).then(|| {
                    format!(
                        "{} lies within {} to {}, so the operation does not trap",
                        x, lo, hi
                    )
                })
            }
            Needs::NonZero => (x != Int::from_i128(0))
                .then(|| format!("{} is not 0, so the operation does not trap", x)),
        };
        needed.or_else(|| match self.side {
            Side::AtMost if x > bound => Some(format!("{} is above {}", x, bound)),
            Side::AtLeast if x < bound => Some(format!("{} is below {}", x, bound)),
            Side::Is if x != bound => Some(format!("{} is not {}", x, bound)),
            Side::Either(least) if x > bound && x < Int::from_i128(least) => {
                Some(format!("{} is above {} and below {}", x, bound, least))
            }
            Side::AtMost | Side::AtLeast | Side::Is | Side::Either(_) => None,
        })
    }
}

/// What one run shows of the value a claim is about.
struct Probe {
    /// Each value it took, in order.
    values: Vec<Int>,
    /// How far into the function's text the run evaluated an integer before the value's own
    /// place, when it never came to it.
    progress: usize,
    /// How the run ended: that it returned, or what stopped it.
    end: String,
}

impl Probe {
    /// The value nearest to contradicting the claim: the greatest where the claim is of an
    /// upper bound, the least where it is of a lower one, and the farthest from it on either side
    /// where it is of a value alone (`Claim::toward`).
    fn nearest(&self, claim: &Claim) -> Option<Int> {
        self.values.iter().copied().max_by_key(|&x| claim.toward(x))
    }

    /// Whether this run serves the check at least as well as `o`: it reached the value where
    /// `o` did not, or took one nearer the bound, or came as far toward it.
    fn serves(&self, o: &Probe, claim: &Claim) -> bool {
        match (self.nearest(claim), o.nearest(claim)) {
            (Some(x), Some(y)) => claim.toward(x) > claim.toward(y),
            (Some(_), None) => true,
            (None, Some(_)) => false,
            (None, None) => self.progress >= o.progress,
        }
    }
}

/// The span of the compound assignment of function `name` whose right side is at `at`: the
/// value `x op e` such an assignment computes is shown with it (`mente_interp::Observer`).
fn compound_at(kept: &CheckedModule, name: &str, at: Span) -> Option<(usize, usize)> {
    let f = kept.functions.get(kept.index(name)?)?.as_ref()?;
    let tree = &f.syntax.tree;
    tree.stmts.iter().find_map(|s| match &s.kind {
        StmtKind::Assign {
            op: AssignOp::Compound(_),
            value,
            ..
        } => {
            let v = tree.expr(*value).span;
            ((v.start, v.end) == (at.start, at.end)).then_some((s.span.start, s.span.end))
        }
        _ => None,
    })
}

/// The spans of the assignment of function `name` whose place has an index at `at`, and of that
/// indexing. A run checks such an index after the assignment's value has landed, or, for a
/// compound assignment, once it reads the place (`core-calculus.md`, item 10), not as soon as the
/// index is given, so a value given there is checked only where the run gets past what comes
/// first.
fn assigned_index(
    kept: &CheckedModule,
    name: &str,
    at: Span,
) -> Option<((usize, usize), (usize, usize))> {
    let f = kept.functions.get(kept.index(name)?)?.as_ref()?;
    let tree = &f.syntax.tree;
    tree.stmts.iter().find_map(|s| {
        let StmtKind::Assign { place, .. } = &s.kind else {
            return None;
        };
        let mut e = *place;
        loop {
            match &tree.expr(e).kind {
                ExprKind::Index { base, index } => {
                    let i = tree.expr(*index).span;
                    if (i.start, i.end) == (at.start, at.end) {
                        let x = tree.expr(e).span;
                        return Some(((s.span.start, s.span.end), (x.start, x.end)));
                    }
                    e = *base;
                }
                ExprKind::Field { base, .. } => e = *base,
                _ => return None,
            }
        }
    })
}

/// The integer literals of function `name`, each with the values beside it and its negation:
/// what its conditions compare its arguments with, more often than chance finds.
fn literals_of(kept: &CheckedModule, name: &str) -> Vec<Num> {
    let Some(f) = kept
        .index(name)
        .and_then(|k| kept.functions.get(k))
        .and_then(|f| f.as_ref())
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in &f.syntax.tree.exprs {
        if let ExprKind::Int { value, .. } = &e.kind {
            let n = Num::new(false, *value);
            let one = Num::small(1);
            out.extend(
                [Some(n), n.add(one), n.sub(one), Some(n.negated())]
                    .into_iter()
                    .flatten(),
            );
        }
    }
    out.sort();
    out.dedup();
    out
}

/// The arguments `base` with one changed, or two: an integer moved a little, set to a literal
/// of the function's text, or drawn again, and an argument of another kind drawn again. None
/// when the parameters' refinements leave one of them no value.
fn changed(
    params: &[(String, bool, Domain)],
    base: &[(bool, Value)],
    literals: &[Num],
    rng: &mut Rng,
) -> Option<Vec<(bool, Value)>> {
    let fresh = one_call(params, rng, Pick::Mixed)?;
    let mut out = base.to_vec();
    for _ in 0..1 + rng.below(2) {
        let k = rng.below(params.len() as u64) as usize;
        out[k].1 = match (&base[k].1, rng.below(4)) {
            (Value::Int(x), 0) => {
                let step = Int::from_i128(1 << rng.below(8));
                let moved = if rng.chance(50) {
                    x.checked_add(step)
                } else {
                    x.checked_sub(step)
                };
                Value::Int(moved.unwrap_or(*x))
            }
            (Value::Int(_), 1) if !literals.is_empty() => rng.pick(literals).value(),
            _ => fresh[k].clone(),
        };
    }
    Some(out)
}

/// Checks the `E0508` `d` of function `k` of `program`. The bound it claims must lie outside
/// the type, on its side. Then the reference interpreter runs the function in `kept`, the
/// module checked without Tier 1, and every integer the value takes must be what Tier 1
/// claims: the value of the expression `d` points at, an array's elements included, or of the
/// compound assignment whose right side it points at. The function is called on generated
/// arguments, and then, unless those are every call there is, on [`CLAIM_SEARCH`] more, each
/// the call that served best so far with an argument changed: first to reach the value, then
/// to bring it nearer the bound. What contradicts the claim is pushed on `problems` with its
/// call.
fn always_traps(
    kept: &CheckedModule,
    program: &Program,
    k: usize,
    d: &gate::Shown,
    problems: &mut Vec<String>,
) -> AlwaysTraps {
    let name = &program.functions[k].0;
    let at = d.primary;
    // The operation, read through the one definition of the wording, as `Claim::read` reads it.
    let operation =
        mente_sema::always_traps::Refusal::read(&d.message).map_or("", |r| r.rule.operation());
    let mut out = AlwaysTraps {
        function: name.clone(),
        line: at.line,
        col: at.col,
        operation: operation.to_string(),
        message: d.message.clone(),
        seen: false,
        calls: 0,
        reached: 0,
        nearest: None,
        furthest: String::new(),
    };
    let source = program.text.get(at.start..at.end).unwrap_or("");
    let Some(claim) = Claim::read(&d.message, source) else {
        problems.push(format!(
            "seed {}: an E0508 whose claim is not read: {}",
            program.seed, d.message
        ));
        return out;
    };
    let wrong = |why: &str| {
        format!(
            "seed {}: E0508 at {}:{} is wrong: {}\n  {}",
            program.seed, at.line, at.col, d.message, why
        )
    };
    // The runs that would check the claim have no outcome, which says nothing of the checker.
    let unchecked = |failure: &mente_interp::Failure| {
        format!(
            "seed {}: the claim of E0508 at {}:{} is not checked, since the reference interpreter fails: {}\n  {}",
            program.seed, at.line, at.col, failure, d.message
        )
    };
    if !claim.traps() {
        problems.push(wrong(&format!(
            "a value that is {} may {}, so the claim does not say it always traps",
            claim.said(),
            claim.takes()
        )));
        return out;
    }
    // The value's own place in the text: the expression's, or its compound assignment's.
    let watch = if claim.seen {
        Some((at.start, at.end))
    } else {
        compound_at(kept, name, at)
    };
    let Some(watch) = watch else {
        return out;
    };
    out.seen = true;
    let limits = mente_interp::Limits {
        max_steps: 200_000,
        ..mente_interp::Limits::default()
    };
    let Some(params) = parameters(kept, name, limits.max_array) else {
        return out;
    };
    let body = &program.functions[k].1;
    // An index of an assignment's place is checked after the value has landed, or, for a
    // compound assignment, once the place is read: not as soon as it is given.
    let assigned = (operation == "index")
        .then(|| assigned_index(kept, name, at))
        .flatten();
    let literals = literals_of(kept, name);
    let mut rng = Rng::new(program.seed ^ 0x0E05_08C1_A135_7EED);
    let mut first = function_calls(&params, &mut rng, CLAIM_CALLS);
    first.reverse();
    // Every call there is needs no search, and a function without parameters has one call.
    let mut search = if every(&params, CLAIM_CALLS.exhaustive).is_some() || params.is_empty() {
        0
    } else {
        CLAIM_SEARCH
    };
    // Every call of the search runs on one thread of the interpreter's: a thread of its own
    // for each would cost more than the call, on Windows many times more.
    let searched = mente_interp::with_calls(kept, limits, |calls| {
        let mut best: Option<(Vec<(bool, Value)>, Probe)> = None;
        loop {
            let args = match (first.pop(), &best) {
                (Some(args), _) => args,
                (None, Some((base, _))) if search > 0 => {
                    search -= 1;
                    match changed(&params, base, &literals, &mut rng) {
                        Some(args) => args,
                        None => continue,
                    }
                }
                (None, _) => break,
            };
            out.calls += 1;
            let mut probe = Probe {
                values: Vec::new(),
                progress: 0,
                end: String::new(),
            };
            // The run's end, a value or a trap, says nothing of the claim: what the value was
            // before it does, where its narrowing is reached. A value is given before it is
            // narrowed, and not always just before: a call narrows its arguments once all are
            // evaluated, so an argument's value never reaches its narrowing when an earlier
            // argument's traps, and the claim, which takes the earlier narrowing as a fact, says
            // nothing of it. So a value given at the watched place counts once a narrowing whose
            // place holds the diagnostic's narrows it, the latest given first, since a call
            // inside a later argument may give and narrow there again.
            let values = args.iter().map(|(_, v)| v.clone()).collect();
            let mut given: Vec<Int> = Vec::new();
            // The place of the last value given, before the trap that may end the run.
            let mut last: Option<(usize, usize)> = None;
            // The value an assignment's index was last given, not yet seen checked: a run that
            // gives it again has passed its check, and one that ends counts it unless it trapped
            // inside the statement first, elsewhere than at that index (`core-calculus.md`,
            // item 10).
            let mut pending: Option<Int> = None;
            let end = calls.observed(
                name,
                values,
                &mut |span: Span, x: Int, why: Shown| match why {
                    Shown::Given if (span.start, span.end) == watch => {
                        last = Some((span.start, span.end));
                        if assigned.is_some() {
                            probe.values.extend(pending.replace(x));
                        } else if claim.immediate() {
                            probe.values.push(x);
                        } else {
                            given.push(x);
                        }
                    }
                    Shown::Given => {
                        last = Some((span.start, span.end));
                        if body.contains(&span.start) && span.start <= watch.0 {
                            probe.progress = probe.progress.max(span.start);
                        }
                    }
                    // A narrowing into the claim's type: one place may narrow a value into
                    // another first, an array literal's element into the literal's own type.
                    Shown::Narrowed(into) => {
                        if span.start <= at.start && at.end <= span.end && claim.narrowed_by(into) {
                            probe.values.extend(given.pop());
                        }
                    }
                },
            );
            let end = match end {
                Ok(end) => end,
                Err(failure) => {
                    problems.push(unchecked(&failure));
                    break;
                }
            };
            probe.end = match &end {
                Ok(_) => "it returns".to_string(),
                Err(stop) => stop.to_string(),
            };
            if let Some((statement, indexing)) = assigned {
                let first = match &end {
                    Err(mente_interp::Stop::Trap(t)) => {
                        let at = (t.span.start, t.span.end);
                        at != indexing && statement.0 <= at.0 && at.1 <= statement.1
                    }
                    Ok(_) | Err(_) => false,
                };
                if !first {
                    probe.values.extend(pending.take());
                }
            }
            // An operation on a 128-bit operand is checked at its operator, so it traps there
            // and gives no value: the trap holds the exact result it computed. A compound
            // assignment's operation traps at its right side, the diagnostic's span, though the
            // value it would give is shown with the whole assignment's; it is that operation's
            // trap only once the right side has given its value, since an operation of the right
            // side's own traps at the same span before it gives one. Such a trap counts only for
            // a narrowing's claim: an operation's operand that traps gives the operation no
            // value, so the operation is never reached, and its claim is of the value it is
            // reached with (`-p >> 15` with `p: u16` traps at its own narrowing where `p` is not
            // 0, and is 0 wherever the division after it is reached).
            if let Err(mente_interp::Stop::Trap(mente_interp::Trap {
                kind: mente_interp::TrapKind::Narrowing { value: Some(x), .. },
                span,
            })) = end
            {
                let here = (span.start, span.end);
                let compound = here == (at.start, at.end) && last == Some(here);
                if !claim.immediate() && (here == watch || compound) && probe.values.is_empty() {
                    probe.values.push(x);
                }
            }
            if !probe.values.is_empty() {
                out.reached += 1;
            }
            if let Some(why) = probe.values.iter().find_map(|x| claim.broken_by(*x)) {
                let text: Vec<String> = args
                    .iter()
                    .map(|(is_mut, v)| format!("{}{}", if *is_mut { "mut " } else { "" }, v))
                    .collect();
                problems.push(wrong(&format!(
                    "in the call {}({}): {}",
                    name,
                    text.join(", "),
                    why
                )));
                break;
            }
            if best.as_ref().is_none_or(|(_, b)| probe.serves(b, &claim)) {
                best = Some((args, probe));
            }
        }
        best
    });
    let best = match searched {
        Ok(best) => best,
        Err(failure) => {
            problems.push(unchecked(&failure));
            None
        }
    };
    if let Some((_, p)) = &best {
        out.nearest = p.nearest(&claim).map(|x| x.to_string());
        out.furthest = p.end.clone();
    }
    out
}

// -------------------------------------------------------------------- arguments

/// The values a parameter takes from outside the program.
#[derive(Clone, Debug)]
enum Domain {
    Int(IntT, Option<(Bound, Bound, bool)>),
    Bool,
    Array(u32, Box<Domain>),
    /// A struct by its name, and each field's name and values in the order of its declaration.
    Struct(String, Vec<(String, Domain)>),
    /// An enum by its name, and each variant's name with its payload's fields' names and
    /// values in the order of the declaration.
    Enum(String, Vec<(String, Vec<(String, Domain)>)>),
}

impl Domain {
    /// The values an argument of this domain is built of, itself, each element and each field
    /// counted one each: `[4294967295][0]u8` holds 4,294,967,296, though none is a scalar.
    fn values(&self) -> u128 {
        match self {
            Domain::Int(..) | Domain::Bool => 1,
            Domain::Array(n, elem) => u128::from(*n)
                .saturating_mul(elem.values())
                .saturating_add(1),
            Domain::Struct(_, fields) => fields
                .iter()
                .fold(1, |sum, (_, f)| sum.saturating_add(f.values())),
            // The variant with the most values, its tag counted.
            Domain::Enum(_, variants) => variants
                .iter()
                .map(|(_, fields)| {
                    fields
                        .iter()
                        .fold(1, |sum: u128, (_, f)| sum.saturating_add(f.values()))
                })
                .max()
                .unwrap_or(1),
        }
    }

    /// The bare type's domain, where this is an integer's whose refinement of literal bounds
    /// holds no value.
    fn unentered(&self) -> Option<Domain> {
        match self {
            Domain::Int(t, r) => literal_bounds(*t, r.as_ref())
                .is_some_and(|(lo, hi)| lo > hi)
                .then_some(Domain::Int(*t, None)),
            Domain::Bool | Domain::Array(..) | Domain::Struct(..) | Domain::Enum(..) => None,
        }
    }
}

fn domain(tree: &Tree, t: TypeId, structs: &Structs) -> Option<Domain> {
    Some(match &tree.ty(t).kind {
        TypeKind::Int { name, refinement } => Domain::Int(
            IntT::named(name)?,
            refinement
                .as_ref()
                .map(|r| (r.lo.clone(), r.hi.clone(), r.inclusive)),
        ),
        TypeKind::Bool => Domain::Bool,
        TypeKind::Array { len, elem } => Domain::Array(
            u32::try_from(*len).ok()?,
            Box::new(domain(tree, *elem, structs)?),
        ),
        TypeKind::Named(name) => {
            let def = structs.get(name)?;
            let fields = def
                .fields
                .iter()
                .map(|f| Some((f.name.clone(), domain(def.tree(), f.decl, structs)?)))
                .collect::<Option<Vec<_>>>()?;
            Domain::Struct(name.clone(), fields)
        }
        TypeKind::Enum(name) => {
            let def = structs.get_enum(name)?;
            let variants = def
                .variants
                .iter()
                .map(|v| {
                    let fields = v
                        .fields
                        .iter()
                        .map(|f| Some((f.name.clone(), domain(def.tree(), f.decl, structs)?)))
                        .collect::<Option<Vec<_>>>()?;
                    Some((v.name.clone(), fields))
                })
                .collect::<Option<Vec<_>>>()?;
            Domain::Enum(name.clone(), variants)
        }
        TypeKind::Error => return None,
    })
}

/// How calls are chosen: `random` calls of each public function, unless the product of its
/// parameters' value counts is at most `exhaustive`, when every combination is called.
#[derive(Clone, Copy, Debug)]
pub struct CallPlan {
    pub random: usize,
    pub exhaustive: u128,
}

/// The calls of every public function of `module`, whose text is `src`: arguments that fit
/// their parameters' types and refinements, every combination where few exist, and otherwise
/// random ones, the types' extremes first.
pub fn calls(src: &str, module: &CheckedModule, seed: u64, plan: CallPlan) -> Vec<CallArgs> {
    // The reference interpreter cannot build a literal of more elements.
    let most = mente_interp::Limits::default().max_array;
    calls_within(src, module, seed, plan, most)
}

/// [`calls`], leaving out a function whose arguments hold more than `most` values, each
/// element and field counted.
pub fn calls_within(
    src: &str,
    module: &CheckedModule,
    seed: u64,
    plan: CallPlan,
    most: u128,
) -> Vec<CallArgs> {
    let Ok(decls) = mente_syntax::parse_module(src) else {
        return Vec::new();
    };
    let public: Vec<String> = decls
        .items
        .iter()
        .filter_map(|i| match i {
            mente_syntax::ItemDecl::Fn(f) if f.is_pub => Some(f.name.clone()),
            _ => None,
        })
        .collect();
    let mut rng = Rng::new(seed ^ 0xA5A5_5A5A_C3C3_3C3C);
    let mut out = Vec::new();
    for name in &module.names {
        if !public.contains(name) {
            continue;
        }
        for args in arguments_of(module, name, &mut rng, plan, most).unwrap_or_default() {
            out.push((name.clone(), args));
        }
    }
    out
}

/// The argument lists `plan` gives function `name` of `module`; none for a function without a
/// body, one with a parameter whose type the generator has no values of, or one whose arguments
/// hold more than `most` values, which the reference interpreter could not hold.
fn arguments_of(
    module: &CheckedModule,
    name: &str,
    rng: &mut Rng,
    plan: CallPlan,
    most: u128,
) -> Option<Vec<Vec<(bool, Value)>>> {
    Some(function_calls(&parameters(module, name, most)?, rng, plan))
}

/// The parameters of function `name` of `module`, each with its name, whether it is `mut`, and
/// the values it takes; none as [`arguments_of`] has none.
fn parameters(
    module: &CheckedModule,
    name: &str,
    most: u128,
) -> Option<Vec<(String, bool, Domain)>> {
    let f = module.functions.get(module.index(name)?)?.as_ref()?;
    let tree = &f.syntax.tree;
    let params: Vec<(String, bool, Domain)> = f
        .syntax
        .params
        .iter()
        .map(|p| {
            Some((
                p.name.clone(),
                p.is_mut,
                domain(tree, p.ty, &module.structs)?,
            ))
        })
        .collect::<Option<_>>()?;
    if params.iter().any(|(_, _, d)| d.values() > most) {
        return None;
    }
    Some(params)
}

/// The argument lists of one function, each argument marked `mut` as its parameter is.
fn function_calls(
    params: &[(String, bool, Domain)],
    rng: &mut Rng,
    plan: CallPlan,
) -> Vec<Vec<(bool, Value)>> {
    let mark = |values: Vec<Value>| -> Vec<(bool, Value)> {
        params.iter().map(|p| p.1).zip(values).collect()
    };
    // No argument fits a refinement of literal bounds that holds no value: one call, of the
    // lowest value of each such parameter's type, shows the trap at the function's entry.
    if params.iter().any(|(_, _, d)| d.unentered().is_some()) {
        let bare: Vec<(String, bool, Domain)> = params
            .iter()
            .map(|(name, is_mut, d)| (name.clone(), *is_mut, d.unentered().unwrap_or(d.clone())))
            .collect();
        let call = one_call(&bare, rng, Pick::Low);
        return call.into_iter().map(mark).collect();
    }
    if let Some(all) = every(params, plan.exhaustive) {
        return all.into_iter().map(mark).collect();
    }
    let mut out = Vec::new();
    for k in 0..plan.random {
        // The first call takes every lowest value, the second every highest, then each value
        // is an extreme now and then and random otherwise.
        let how = match k {
            0 => Pick::Low,
            1 => Pick::High,
            _ => Pick::Mixed,
        };
        if let Some(values) = one_call(params, rng, how) {
            out.push(mark(values));
        }
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Pick {
    Low,
    High,
    Mixed,
}

/// Every combination of values, when each parameter is an integer of literal bounds or a
/// `bool` and they are at most `limit` together.
fn every(params: &[(String, bool, Domain)], limit: u128) -> Option<Vec<Vec<Value>>> {
    let mut ranges: Vec<Vec<Value>> = Vec::new();
    let mut total: u128 = 1;
    for (_, _, d) in params {
        let values = match d {
            Domain::Bool => vec![Value::Bool(false), Value::Bool(true)],
            Domain::Int(t, r) => {
                let (lo, hi) = literal_bounds(*t, r.as_ref())?;
                let count = hi.sub(lo)?.mag.checked_add(1)?;
                if count > limit {
                    return None;
                }
                let mut v = Vec::new();
                let mut n = lo;
                while n <= hi {
                    v.push(n.value());
                    n = n.add(Num::small(1))?;
                }
                v
            }
            // An enum whose variants hold nothing takes each variant.
            Domain::Enum(name, variants) if variants.iter().all(|(_, f)| f.is_empty()) => variants
                .iter()
                .map(|(v, _)| Value::Enum(name.clone(), v.clone(), Vec::new()))
                .collect(),
            Domain::Array(..) | Domain::Struct(..) | Domain::Enum(..) => return None,
        };
        total = total.checked_mul(values.len() as u128)?;
        if total > limit {
            return None;
        }
        ranges.push(values);
    }
    let mut out: Vec<Vec<Value>> = vec![Vec::new()];
    for values in ranges {
        out = out
            .into_iter()
            .flat_map(|prefix| {
                values.iter().map(move |v| {
                    let mut p = prefix.clone();
                    p.push(v.clone());
                    p
                })
            })
            .collect();
    }
    Some(out)
}

fn bound_num(b: &Bound) -> Option<Num> {
    match b {
        Bound::Int { negative, value } => Some(Num::new(*negative, *value)),
        _ => None,
    }
}

/// The lowest and highest value of an integer of type `t` with refinement `r`, when its bounds
/// are literals.
fn literal_bounds(t: IntT, r: Option<&(Bound, Bound, bool)>) -> Option<(Num, Num)> {
    let Some((lo, hi, inclusive)) = r else {
        return Some((t.min(), t.max()));
    };
    let lo = bound_num(lo)?.max(t.min());
    let hi = bound_num(hi)?;
    let hi = if *inclusive {
        hi
    } else {
        hi.sub(Num::small(1))?
    }
    .min(t.max());
    Some((lo, hi))
}

/// One argument list, or `None` when a refinement leaves a parameter no value.
fn one_call(params: &[(String, bool, Domain)], rng: &mut Rng, how: Pick) -> Option<Vec<Value>> {
    let mut values: Vec<Option<Value>> = vec![None; params.len()];
    // A bound may name a parameter declared later: values are chosen once those it names are.
    for _ in 0..=params.len() {
        for k in 0..params.len() {
            if values[k].is_some() {
                continue;
            }
            if let Some(v) = pick(&params[k].2, params, &values, rng, how) {
                values[k] = Some(v?);
            }
        }
    }
    values.into_iter().collect()
}

/// A value of domain `d`: `None` while a bound names a parameter without a value yet, and
/// `Some(None)` when its range is empty.
fn pick(
    d: &Domain,
    params: &[(String, bool, Domain)],
    values: &[Option<Value>],
    rng: &mut Rng,
    how: Pick,
) -> Option<Option<Value>> {
    match d {
        Domain::Bool => Some(Some(Value::Bool(match how {
            Pick::Low => false,
            Pick::High => true,
            Pick::Mixed => rng.chance(50),
        }))),
        Domain::Array(n, e) => {
            let mut items = Vec::new();
            for _ in 0..*n {
                match pick(e, params, values, rng, how)? {
                    Some(v) => items.push(v),
                    None => return Some(None),
                }
            }
            Some(Some(Value::Array(items)))
        }
        // A field's refinement has literal bounds, which name no parameter.
        Domain::Struct(name, fields) => {
            let mut out = Vec::new();
            for (f, d) in fields {
                match pick(d, params, values, rng, how)? {
                    Some(v) => out.push((f.clone(), v)),
                    None => return Some(None),
                }
            }
            Some(Some(Value::Struct(name.clone(), out)))
        }
        // The first variant at the lowest, the last at the highest, any one at random; then its
        // payload, as a struct's fields.
        Domain::Enum(name, variants) => {
            let k = match how {
                Pick::Low => 0,
                Pick::High => variants.len().saturating_sub(1),
                Pick::Mixed => rng.below(variants.len().max(1) as u64) as usize,
            };
            let (v, fields) = variants.get(k)?;
            let mut out = Vec::new();
            for (f, d) in fields {
                match pick(d, params, values, rng, how)? {
                    Some(x) => out.push((f.clone(), x)),
                    None => return Some(None),
                }
            }
            Some(Some(Value::Enum(name.clone(), v.clone(), out)))
        }
        Domain::Int(t, r) => {
            let (lo, hi) = match r {
                None => (t.min(), t.max()),
                Some((lo, hi, inclusive)) => {
                    let lo = resolve(lo, params, values)?;
                    let hi = resolve(hi, params, values)?;
                    let hi = if *inclusive {
                        Some(hi)
                    } else {
                        hi.sub(Num::small(1))
                    };
                    match hi {
                        Some(hi) => (lo.max(t.min()), hi.min(t.max())),
                        None => return Some(None),
                    }
                }
            };
            if lo > hi {
                return Some(None);
            }
            let range = R { lo, hi };
            let n = match how {
                Pick::Low => lo,
                Pick::High => hi,
                Pick::Mixed => match rng.below(10) {
                    0 => lo,
                    1 => hi,
                    2 => lo.add(Num::small(1)).unwrap_or(lo).min(hi),
                    3 => hi.sub(Num::small(1)).unwrap_or(hi).max(lo),
                    4..=5 => Num::small(rng.below(17) as i64 - 8).clamp(lo, hi),
                    _ => {
                        let span = hi.sub(lo).map_or(u128::MAX, |s| s.mag);
                        let off = match span.checked_add(1) {
                            Some(m) => rng.u128() % m,
                            None => rng.u128(),
                        };
                        lo.add(Num::new(false, off)).unwrap_or(lo)
                    }
                },
            };
            debug_assert!(range.holds(n));
            Some(Some(n.value()))
        }
    }
}

/// A refinement bound's value: a literal, another parameter's value, or an array's length.
fn resolve(b: &Bound, params: &[(String, bool, Domain)], values: &[Option<Value>]) -> Option<Num> {
    match b {
        Bound::Int { negative, value } => Some(Num::new(*negative, *value)),
        Bound::Name(n) => {
            let k = params.iter().position(|p| &p.0 == n)?;
            match values[k].as_ref()? {
                Value::Int(i) => Some(Num::new(i.is_negative(), i.magnitude())),
                _ => None,
            }
        }
        Bound::Len(n) => {
            let k = params.iter().position(|p| &p.0 == n)?;
            match &params[k].2 {
                Domain::Array(len, _) => Some(Num::new(false, u128::from(*len))),
                _ => None,
            }
        }
    }
}

/// Whether the pattern text `p` binds no name: every field it names is bound to `_`.
fn binds_nothing(p: &str) -> bool {
    p.split(": ").skip(1).all(|rest| rest.starts_with('_'))
}

// -------------------------------------------------------------------- tests of the claim check

mod tests {
    use super::*;

    /// A module of one function `f`, as a generated program.
    fn written(body: &str) -> Program {
        let text = format!("module m\n{}\n", body);
        Program {
            seed: 0,
            mode: Mode::Plain,
            functions: vec![("f".to_string(), 0..text.len(), Written::Own)],
            text,
            bits: Vec::new(),
            relating: Vec::new(),
        }
    }

    /// `Program::relating` holds exactly the functions of a refined program written to relate two
    /// values ([`Gen::relates`]): each that recurses, each small one and each routed one, and no
    /// other. Seed 17's `f0` recurses, `f1` is small, `f2` and `f3` are neither, and `r4` and
    /// `r5` are routed; seed 101's `f1` recurses, and `r3` and `r4` are routed, `r3` not small;
    /// the function of values that leave in an operand both hold, `f7` and `f6`, and the one of
    /// operands of no type and the one of a refined name's range that seed 17 ends with, `f8` and
    /// `f9`, relate nothing; a program of another mode holds none.
    #[test]
    fn test_relating_holds_each_kind_of_function_that_relates() {
        let names = |seed: u64| -> Vec<String> {
            program(seed)
                .functions
                .into_iter()
                .map(|(name, _, _)| name)
                .collect()
        };
        let of_17 = ["f0", "f1", "f2", "f3", "r4", "r5", "f7", "f8", "f9"];
        assert_eq!(names(17), of_17);
        assert_eq!(program(17).relating, [0, 1, 4, 5]);
        assert_eq!(names(101), ["f0", "f1", "f2", "r3", "r4", "f6"]);
        assert_eq!(program(101).relating, [1, 3, 4]);
        for (seed, mode) in [(0, Mode::Plain), (1, Mode::Guarded)] {
            let p = program(seed);
            assert_eq!((p.mode, p.relating), (mode, Vec::new()));
        }
    }

    /// Each bar of generating again is the figure its derivation names: a quarter above the rate
    /// measured on runners, rounded up, in the unit it counts in, so that a bar moved off its
    /// derivation fails here. In a hundred, the one function measured past the variables Tier 1
    /// relates would round up to a bar of 1, which is why that bar counts in ten thousand.
    #[test]
    fn test_each_bar_of_generating_again_is_its_derivation() {
        let quarter_above =
            |count: usize, of: usize, unit: usize| (count * unit * 5).div_ceil(of * 4);
        assert_eq!(
            (
                quarter_above(3_728, 116_834, 100),
                MAX_REGENERATED_PER_HUNDRED
            ),
            (4, 4)
        );
        assert_eq!(
            (quarter_above(0, 116_834, 10_000), MAX_DEEP_PER_TEN_THOUSAND),
            (0, 0)
        );
        assert_eq!(
            (quarter_above(1, 116_834, 10_000), MAX_WIDE_PER_TEN_THOUSAND),
            (1, 1)
        );
        assert_eq!(
            (
                quarter_above(9_551, 116_834, 100),
                MAX_OPERATIONS_PER_HUNDRED
            ),
            (11, 11)
        );
        assert_eq!(
            (quarter_above(728, 1_967, 100), MAX_UNREACHED_PER_HUNDRED),
            (47, 47)
        );
        assert_eq!(
            (
                quarter_above(2_827, 10_144, 100),
                MAX_UNREACHED_OPERATIONS_PER_HUNDRED
            ),
            (35, 35)
        );
        assert_eq!(quarter_above(1, 116_834, 100), 1);
    }

    /// Each function of a generated program is listed with what it is ([`Written`]), from which the
    /// functions written, the share every bar of generating again is taken of, are counted: the
    /// program's own first, `f` and their places, then the function whose arrays meet, the deep
    /// recursion's, the two routed functions of a refined program, `r` and their places, and the
    /// loops' helpers, `pin` and theirs. Seed 0 holds two of its own, the meeting arrays and the
    /// deep recursion's two and a leaving operand's, so two are written; seed 14 two of its own, the
    /// deep recursion's two and two routed, four written; seed 38 four of its own, two routed and a
    /// helper, six written; seed 17 four of its own, two routed, two of leaving operands and a
    /// refined range's, six written.
    #[test]
    fn test_each_function_is_listed_with_what_it_is() {
        use Written::{Deep, Helper, Leaving, Meeting, Own, Ranged, Routed};
        let listed = |seed: u64| -> (Vec<(String, Written)>, usize) {
            let p = program(seed);
            let written = Regenerated::default().of(&p).written();
            let kinds = p.functions.into_iter().map(|(n, _, k)| (n, k)).collect();
            (kinds, written)
        };
        let named = |pairs: &[(&str, Written)]| -> Vec<(String, Written)> {
            pairs.iter().map(|(n, k)| (n.to_string(), *k)).collect()
        };
        assert_eq!(
            listed(17),
            (
                named(&[
                    ("f0", Own),
                    ("f1", Own),
                    ("f2", Own),
                    ("f3", Own),
                    ("r4", Routed),
                    ("r5", Routed),
                    ("f7", Leaving),
                    ("f8", Leaving),
                    ("f9", Ranged),
                ]),
                6
            )
        );
        assert_eq!(
            listed(0),
            (
                named(&[
                    ("f0", Own),
                    ("f1", Own),
                    ("f4", Meeting),
                    ("f2", Deep),
                    ("f3", Deep),
                    ("f5", Leaving)
                ]),
                2
            )
        );
        assert_eq!(
            listed(14),
            (
                named(&[
                    ("f0", Own),
                    ("f1", Own),
                    ("f2", Deep),
                    ("f3", Deep),
                    ("r4", Routed),
                    ("r5", Routed),
                    ("f6", Leaving)
                ]),
                4
            )
        );
        assert_eq!(
            listed(38),
            (
                named(&[
                    ("f0", Own),
                    ("f1", Own),
                    ("f2", Own),
                    ("f3", Own),
                    ("r4", Routed),
                    ("r5", Routed),
                    ("pin0", Helper)
                ]),
                6
            )
        );
        // Over more seeds, the order and the names hold, and a refined program alone ends with
        // two routed functions.
        for seed in 0..100 {
            let p = program(seed);
            let own = p.count_of(Own);
            for (k, (name, _, kind)) in p.functions.iter().enumerate() {
                let holds = match kind {
                    Own => k < own && *name == format!("f{}", k),
                    Meeting | Leaving | Ranged | Deep => k >= own && name.starts_with('f'),
                    Routed => *name == routed_name(k),
                    Helper => name.starts_with("pin"),
                };
                assert!(holds, "seed {}: `{}` at {} is {:?}", seed, name, k, kind);
            }
            let routed = if p.mode == Mode::Refined { 2 } else { 0 };
            assert_eq!(p.count_of(Routed), routed, "seed {}", seed);
        }
    }

    /// A function written to relate two values ([`Gen::relates`]) holds at most the variables
    /// Tier 1 relates, by the count Tier 1 gives it (`RELATIONAL_LIMIT`), or is generated again:
    /// where the program checks, and where Tier 1 refuses it, since past the limit Tier 1 cannot
    /// prove the relation the function was written to need. One that never comes within it is a
    /// problem after `MAX_ROUNDS`. A function at the limit, and one past it written to relate
    /// nothing, stand as they are.
    #[test]
    fn test_a_relating_function_past_the_relational_limit_is_generated_again() {
        // `f` of `n` parameters beside `x`, to which Tier 1 gives `n + 6` variables: 128 for
        // 122. A refined result, which `x` may leave, makes Tier 1 refuse it (`E0502`).
        let f = |n: usize, refused: bool, relating: bool| {
            let params: String = (0..n).map(|k| format!("p{}: u8, ", k)).collect();
            let result = if refused { "u8[0..=9]" } else { "u8" };
            let mut p = written(&format!("pub fn f({}x: u8) -> {} = x", params, result));
            if relating {
                p.relating = vec![0];
            }
            p
        };
        let variables = |p: &Program| {
            let reports = mente_sema::tier1_reports(&p.text);
            reports.first().map(|(_, r)| r.variables)
        };
        assert_eq!(variables(&f(122, false, true)), Some(RELATIONAL_LIMIT));
        assert_eq!(variables(&f(123, false, true)), Some(RELATIONAL_LIMIT + 1));
        // Past the limit at its first attempt, within it at its second: generated again once,
        // whether the program checks or Tier 1 refuses it.
        for refused in [false, true] {
            let c = checked_with(7, MAX_FUNCTION_NODES, |attempts| match attempts.first() {
                Some(&a) if a > 0 => f(122, false, true),
                _ => f(123, refused, true),
            });
            assert_eq!(c.problems, Vec::<String>::new(), "refused: {}", refused);
            assert_eq!(
                (c.regenerated.wide, c.attempts),
                (1, vec![1]),
                "refused: {}",
                refused
            );
            assert_eq!(c.program.text, f(122, false, true).text);
        }
        // At the limit, or past it written to relate nothing: as it is.
        for p in [f(122, false, true), f(123, false, false)] {
            let c = checked_with(7, MAX_FUNCTION_NODES, |_| p.clone());
            assert_eq!((c.regenerated.total(), c.problems), (0, Vec::new()));
        }
        let c = checked_with(7, MAX_FUNCTION_NODES, |_| f(123, true, false));
        assert_eq!(c.regenerated.total(), 0);
        assert!(
            c.problems.len() == 1 && c.problems[0].starts_with("seed 7: E0502"),
            "{:?}",
            c.problems
        );
        // Never within the limit: a problem after every round, beside what Tier 1 refused.
        let c = checked_with(7, MAX_FUNCTION_NODES, |_| f(123, false, true));
        assert_eq!(
            (c.regenerated.wide, c.problems),
            (MAX_ROUNDS, vec![wider(7)])
        );
        let c = checked_with(7, MAX_FUNCTION_NODES, |_| f(123, true, true));
        assert_eq!(c.regenerated.wide, MAX_ROUNDS);
        assert!(
            c.problems.len() == 2
                && c.problems[0].starts_with("seed 7: E0502")
                && c.problems[1] == wider(7),
            "{:?}",
            c.problems
        );
        assert_eq!(
            wider(7),
            "seed 7: a function written to relate two values still holds more than the 128 \
             variables Tier 1 relates after 12 rounds of generating it again"
        );
    }

    /// A function generated again for an `E0508` is counted as the kind it is, one of the
    /// program's own or a routed one, and the functions the program holds as those written.
    #[test]
    fn test_a_function_generated_again_is_counted_by_its_kind() {
        for routed in [false, true] {
            let program = |attempts: &[u32]| {
                let body = match attempts.first() {
                    Some(&a) if a > 0 => "pub fn f(x: u8) -> u8 = x",
                    _ => "pub fn f(x: u8) -> u8 {\n  val c: u8 = 300\n  x + c\n}",
                };
                let mut p = written(body);
                if routed {
                    p.functions[0].2 = Written::Routed;
                }
                p
            };
            let c = checked_with(7, MAX_FUNCTION_NODES, program);
            assert_eq!(c.problems, Vec::<String>::new(), "routed: {}", routed);
            let (own, routed) = (usize::from(!routed), usize::from(routed));
            let counted = Regenerated {
                own,
                routed,
                own_traps: own,
                routed_traps: routed,
                operations: 0,
                deep: 0,
                wide: 0,
            };
            assert_eq!(c.regenerated, counted);
        }
    }

    /// The nightly's find (2026-11-23, at pull request 222's first round): seed 1099511643566 of
    /// the checked set, its routed function `r5`, which proves a loop measure written as an `if`,
    /// held 148 variables at its first attempt, by its parameter of two structs and the places
    /// its body indexes, within the bound on its bindings (`RELATED`), and Tier 1 refused the
    /// program (`E0507`). It is generated again within the limit, and the program checks. Since
    /// the generator writes a call's arguments in the order they run (pull request 268), that
    /// seed writes another program, and seed 1099511693342, its function `r4` of 146 variables
    /// at its first attempt, is the same case.
    #[test]
    fn test_a_routed_function_past_the_relational_limit_is_generated_within_it() {
        let seed = 1_099_511_693_342;
        let first = program(seed);
        let k = first.functions.iter().position(|(name, _, _)| name == "r4");
        let Some(k) = k else {
            panic!("seed {} has a routed function r4", seed);
        };
        assert!(first.relating.contains(&k));
        let variables = |p: &Program| {
            let reports = mente_sema::tier1_reports(&p.text);
            let r4 = reports.into_iter().find(|(name, _)| name == "r4");
            r4.map(|(_, r)| r.variables)
        };
        assert_eq!(variables(&first), Some(146));
        let c = checked(seed);
        assert_eq!(c.problems, Vec::<String>::new());
        assert!(c.attempts[k] > 0 && c.regenerated.wide > 0);
        assert!(variables(&c.program).is_some_and(mente_sema::octagon::relational));
    }

    /// The `E0508`s of `program`, each with what the reference interpreter saw of it, and the
    /// problems found.
    fn claims(program: &Program) -> (Vec<AlwaysTraps>, Vec<String>) {
        let diagnostics = mente_sema::check_program(&program.text)
            .err()
            .unwrap_or_default();
        let kept = mente_sema::check_program_without_proofs(&program.text).unwrap();
        let mut problems = Vec::new();
        let seen = diagnostics
            .iter()
            .filter(|d| d.code == "E0508")
            .map(|d| always_traps(&kept, program, 0, d, &mut problems))
            .collect();
        (seen, problems)
    }

    /// Whether `e` reads `xs` at index 3, in any of its operands.
    fn at_length(e: &E) -> bool {
        let sub = |x: &E| at_length(x);
        match e {
            E::Index(b, i) => {
                matches!((&**b, &**i), (E::Name(n), E::Lit(k)) if n == "xs" && k == "3")
                    || sub(b)
                    || sub(i)
            }
            E::Lit(_) | E::Name(_) | E::Builtin(..) => false,
            E::Bin(_, a, b) => sub(a) || sub(b),
            E::Len(x)
            | E::Field(x, _)
            | E::Neg(x)
            | E::BitNot(x)
            | E::Not(x)
            | E::Repeat(x, _)
            | E::Bits(x, _)
            | E::Return(x) => sub(x),
            E::Construct(_, fields) | E::Variant(_, _, fields) => {
                fields.iter().any(|(_, x)| sub(x))
            }
            E::Call(_, args) => args.iter().any(|(_, x)| sub(x)),
            E::If(c, a, b) => sub(c) || sub(a) || sub(b),
            E::Array(items) => items.iter().any(sub),
            E::Match(s, arms) => sub(s) || arms.iter().any(|(_, x)| sub(x)),
            E::Leave(_) => false,
        }
    }

    /// What the generator knows never reaches its end dooms the statement it is written in: an
    /// index at its array's length, a divisor known to be zero that is kept, a shift by its
    /// type's width, and a `guard` no value passes. Nothing is written after such a statement
    /// in its block, where it would never run: of the blocks of many seeds, a statement that
    /// reads `xs`, of three elements, at index 3 is always the last.
    #[test]
    fn test_nothing_is_written_after_a_statement_known_to_trap() {
        let fresh = |seed: u64| {
            let mut g = Gen::new(seed, Mode::Plain);
            g.scopes = vec![Vec::new()];
            g.declare(
                "xs".into(),
                Ty::Array(3, Box::new(Ty::Int(U8))),
                Kind::Var,
                None,
            );
            g.declare("x".into(), Ty::Int(U8), Kind::Val, None);
            g
        };
        // The index.
        let mut g = fresh(1);
        let mut doomed = 0;
        for _ in 0..600 {
            g.doomed = false;
            let e = g.index(3);
            let is = matches!(&e, E::Lit(k) if k == "3");
            assert_eq!(g.doomed, is, "{}", e.text());
            doomed += usize::from(is);
        }
        assert!(doomed > 0, "no index at the array's length");
        // The divisor: one known to be zero is replaced most of the time, and dooms the
        // statement when it is kept.
        let zero = G {
            lit: None,
            e: E::Lit("0".into()),
            cls: Cls::Lit,
            r: R::point(Num::ZERO),
            k: Some(Num::ZERO),
        };
        let (mut kept, mut replaced) = (0, 0);
        for _ in 0..600 {
            g.doomed = false;
            let d = g.divisor(zero.clone(), false);
            let is = d.k == Some(Num::ZERO);
            assert_eq!(g.doomed, is, "{}", d.e.text());
            kept += usize::from(is);
            replaced += usize::from(!is);
        }
        assert!(
            kept > 0 && replaced > kept,
            "{} kept, {} replaced",
            kept,
            replaced
        );
        // Beside a dividend of literals alone a literal zero is always replaced: the division
        // would be literals alone, and one by zero is an error (`E0234`).
        for _ in 0..200 {
            g.doomed = false;
            let d = g.divisor(zero.clone(), true);
            assert_eq!(d.k, Some(Num::small(1)), "{}", d.e.text());
            assert!(!g.doomed);
        }
        // A divisor a run knows to be zero is one too, though its static range is wider:
        // `16 % x` where a `guard` left `x` at most 1. Tier 1 knows it, and refuses a `match`
        // on a quotient by it.
        let mut h = fresh(2);
        h.learn(&E::bin(Op::Le, E::name("x"), E::Lit("1".into())));
        let rem = E::bin(Op::Rem, E::Lit("16".into()), E::name("x"));
        assert_eq!(h.fact(&rem), Some(R::point(Num::ZERO)));
        let known = G {
            lit: None,
            e: rem,
            cls: Cls::One(U8),
            r: R {
                lo: Num::ZERO,
                hi: Num::small(16),
            },
            k: None,
        };
        let (mut kept, mut replaced) = (0, 0);
        for _ in 0..600 {
            h.zero_divisor = false;
            let d = h.divisor(known.clone(), true);
            let is = d.e.text() == "16 % x";
            assert_eq!(h.zero_divisor, is, "{}", d.e.text());
            kept += usize::from(is);
            replaced += usize::from(d.e.text() == "16 % x + 1");
        }
        assert!(
            kept > 0 && replaced > kept,
            "{} kept, {} replaced",
            kept,
            replaced
        );
        // A remainder's range, by its dividend's sign.
        let lit = |n: i64| {
            if n < 0 {
                E::Neg(Box::new(E::Lit((-n).to_string())))
            } else {
                E::Lit(n.to_string())
            }
        };
        let rem = |a: i64, b: i64| h.fact(&E::bin(Op::Rem, lit(a), lit(b)));
        let range = |lo: i64, hi: i64| {
            Some(R {
                lo: Num::small(lo),
                hi: Num::small(hi),
            })
        };
        assert_eq!(rem(100, 7), range(0, 6));
        assert_eq!(rem(-100, 7), range(-6, 0));
        assert_eq!(rem(3, 7), range(0, 3));
        assert_eq!(rem(100, -7), range(0, 6));
        assert_eq!(rem(100, 0), None);
        // The guards: the second leaves `x` no value.
        g.doomed = false;
        g.learn(&E::bin(Op::Le, E::name("x"), E::Lit("5".into())));
        assert!(!g.doomed);
        g.learn(&E::bin(Op::Ge, E::name("x"), E::Lit("9".into())));
        assert!(g.doomed);
        // An attempt given up leaves the statement as it was.
        let m = g.mark();
        g.doomed = false;
        g.restore(m);
        assert!(g.doomed);
        // The blocks.
        let (mut ends, mut blocks) = (0, 0);
        for seed in 0..400 {
            let mut g = fresh(seed);
            let b = g.block(1, None, Vec::new(), None);
            // What dooms a statement of the block is not left to the statement around it.
            assert!(!g.doomed, "seed {}", seed);
            blocks += 1;
            let own = |s: &S| match s {
                S::Bind(_, _, e) | S::Discard(e) | S::Expr(e) => at_length(e),
                S::Assign(place, _, e) => at_length(place) || at_length(e),
                S::If(c, ..) | S::Match(c, _) | S::While(c, ..) | S::Guard(c, _) => at_length(c),
                S::Return(e) => e.as_ref().is_some_and(at_length),
                S::Break | S::Continue => false,
            };
            // The binding the block's end discards may follow: it reads nothing.
            let last = b
                .stmts
                .iter()
                .rposition(|s| !matches!(s, S::Discard(E::Name(_))))
                .unwrap_or(0);
            for (k, s) in b.stmts.iter().enumerate() {
                if own(s) {
                    assert_eq!(k, last, "seed {}: a statement follows one that traps", seed);
                    ends += 1;
                }
            }
        }
        assert!(
            ends >= 5,
            "{} of {} blocks end at such an index",
            ends,
            blocks
        );
    }

    /// A part of a generated value that is replaced takes back what it counted: a binding only
    /// it read is unread again, and a `var` only its `mut` argument assigned is unassigned again,
    /// so that it is printed a `val` (`E0219`, seed 14451); what the kept value reads or passes
    /// `mut` keeps its count, and so does what was counted before.
    #[test]
    fn test_a_replaced_part_takes_back_its_reads_and_assignments() {
        let mut g = Gen::new(0, Mode::Plain);
        g.scopes = vec![Vec::new()];
        let x = g.declare("x".into(), Ty::Int(U8), Kind::Var, None);
        let y = g.declare("y".into(), Ty::Int(U8), Kind::Var, None);
        let z = g.declare("z".into(), Ty::Int(U8), Kind::Var, None);
        g.binds[z].assigned = true;
        let before = g.reads();
        // The replaced part read and assigned all three, `f(mut x, mut y, mut z)`.
        for id in [x, y, z] {
            g.binds[id].read = true;
            g.binds[id].assigned = true;
        }
        // The kept value passes `y` as `mut` and reads `x`.
        let kept = E::Call(
            "g".into(),
            vec![(false, E::name("x")), (true, E::name("y"))],
        );
        g.forget_reads(&before, &kept);
        let seen: Vec<(bool, bool)> = [x, y, z]
            .iter()
            .map(|&id| (g.binds[id].read, g.binds[id].assigned))
            .collect();
        assert_eq!(seen, [(true, false), (true, true), (false, true)]);
        assert!(passes_mut(&E::Array(vec![kept.clone()]), "y"));
        assert!(!passes_mut(&kept, "x"));
    }

    /// A `match` covers the refinement of what it reads (`core-calculus.md`, item 14), so the
    /// generator knows it wherever the checker does: of a binding, of a field, of an element
    /// of an array field, and of an element of what a pattern bound to such a field, whose
    /// own range, as `E0222` takes it, stays its type's.
    #[test]
    fn test_a_pattern_binding_keeps_the_refinement_a_match_covers() {
        let r = R {
            lo: Num::small(2),
            hi: Num::small(16),
        };
        let field = |name: &str, ty: Ty| GField {
            name: name.into(),
            ty,
            refine: Some(r),
            exclusive: false,
            is_pub: true,
        };
        let int = Ty::Int(INTS[7]);
        let array = Ty::Array(1, Box::new(int.clone()));
        let mut g = Gen::new(0, Mode::Refined);
        g.scopes = vec![Vec::new()];
        let pattern = Pat::Variant(
            "E".into(),
            "V".into(),
            vec![(field("y0", int), true), (field("y1", array.clone()), true)],
        );
        let ids = g.bind_pattern(&pattern);
        let (Some(scalar), Some(elements)) = (ids[0], ids[1]) else {
            panic!("the pattern binds both fields");
        };
        // An array no pattern bound has elements of its type's range.
        let plain = g.declare("v".into(), array, Kind::Val, None);
        let name = |id: usize| E::name(&g.binds[id].name);
        let first = |e: E| E::Index(Box::new(e), Box::new(E::Lit("0".into())));
        assert_eq!(g.declared_range(&name(scalar)), Some(r));
        assert_eq!(g.declared_range(&first(name(elements))), Some(r));
        assert_eq!(g.declared_range(&name(elements)), None);
        assert_eq!(g.declared_range(&first(name(plain))), None);
    }

    /// What a call passes to parameters its callee relates, by a `requires` of two of them or
    /// a bound that names one: in a function that may grow past the variables Tier 1 relates,
    /// at most one of them names a binding, since bounds alone prove a name against a literal
    /// and nothing of two names; in one written to stay small both may, but never one name
    /// on both sides of a sum, which Tier 1 holds in no function.
    #[test]
    fn test_a_call_relates_two_names_only_where_tier1_relates_them() {
        let param = |name: &str, refine: Option<Refine>| Param {
            name: name.into(),
            is_mut: false,
            ty: Ty::Int(INTS[2]),
            refine,
        };
        // A parameter of a 128-bit type, whose literals reach its limits.
        let wide = |name: &str| Param {
            name: name.into(),
            is_mut: false,
            ty: Ty::Int(INTS[10]),
            refine: None,
        };
        let below = |i: usize| {
            Some(Refine {
                lo: Bnd::Lit(Num::ZERO),
                hi: Bnd::Name(i),
                inclusive: false,
            })
        };
        let sigs = [
            (
                vec![param("a", None), param("b", below(0))],
                Vec::new(),
                false,
            ),
            (
                vec![param("a", None), param("b", None)],
                vec![Req::Order(0, Op::Lt, 1)],
                false,
            ),
            (
                vec![param("a", None), wide("b")],
                vec![Req::Sum(0, 1, Num::small(9))],
                true,
            ),
        ];
        let named = |e: &E| {
            let mut out = Vec::new();
            for n in ["x", "y", "z"] {
                if names(e, &|m| m == n) {
                    out.push(n);
                }
            }
            out
        };
        for (params, requires, sum) in sigs {
            let sig = Sig {
                name: "callee".into(),
                params,
                ret: None,
                ret_range: None,
                requires,
                cost: 0,
            };
            for small in [false, true] {
                let (mut both, mut one, mut none) = (0, 0, 0);
                for seed in 0..400 {
                    let mut g = Gen::new(seed, Mode::Refined);
                    g.scopes = vec![Vec::new()];
                    g.small = small;
                    for n in ["x", "y", "z"] {
                        g.declare(n.into(), Ty::Int(INTS[2]), Kind::Val, None);
                    }
                    let Some(E::Call(_, args)) = g.arguments(&sig, false, 0) else {
                        panic!("no call");
                    };
                    let (a, b) = (named(&args[0].1), named(&args[1].1));
                    match (a.is_empty(), b.is_empty()) {
                        (false, false) => both += 1,
                        (true, true) => none += 1,
                        _ => one += 1,
                    }
                    assert!(
                        small || a.is_empty() || b.is_empty(),
                        "two names, {:?} and {:?}, in a function that may grow",
                        a,
                        b
                    );
                    assert!(
                        !sum || a.iter().all(|n| !b.contains(n)),
                        "{:?} on both sides of a sum",
                        a
                    );
                    // A literal a sum takes is one the clause may allow.
                    for (_, e) in &args {
                        if let (true, Some(n)) = (sum, constant(e)) {
                            assert!(Num::ZERO <= n && n <= Num::small(9), "{} in a sum", n);
                        }
                    }
                    // Each name the call reads is read, and none it gave up is.
                    for (id, n) in ["x", "y", "z"].iter().enumerate() {
                        assert_eq!(
                            g.binds[id].read,
                            a.contains(n) || b.contains(n),
                            "{} in {:?}, {:?}",
                            n,
                            a,
                            b
                        );
                    }
                }
                // Where it may, a call relates two names most of the time; where it may not,
                // one name and a literal, and two literals now and then.
                assert!(
                    small || (one > 40 && none > 0),
                    "{} with one name, {} with none",
                    one,
                    none
                );
                assert_eq!(both > 200, small, "{} with two names", both);
            }
        }
    }

    /// No `requires` adds an `i128` parameter to a `u128` one, and no guard of a call adds an
    /// `i128` name to a `u128` one, which the checker refuses (`E0222`); every other pair of
    /// types is still added, by a clause and by a guard
    /// (`docs/escapes/clause-summed-two-wide-types.md`).
    #[test]
    fn test_no_clause_or_guard_adds_an_i128_to_a_u128() {
        let param = |name: &str, t: IntT| Param {
            name: name.into(),
            is_mut: false,
            ty: Ty::Int(t),
            refine: None,
        };
        for ta in INTS {
            for tb in INTS {
                let held = !(ta.bits == 128 && tb.bits == 128 && ta.signed != tb.signed);
                let params = vec![param("a", ta), param("b", tb)];
                let summed = (0..200).any(|seed| {
                    Gen::new(seed, Mode::Refined)
                        .requires(&params)
                        .iter()
                        .any(|r| matches!(r, Req::Sum(..)))
                });
                assert_eq!(summed, held, "a clause adds {} and {}", ta.name, tb.name);
                // A call whose related arguments name an `x` of the one type and a `y` of the
                // other, whatever its parameters' types are.
                let sig = Sig {
                    name: "callee".into(),
                    params: vec![param("a", INTS[2]), param("b", INTS[2])],
                    ret: None,
                    ret_range: None,
                    requires: vec![Req::Sum(0, 1, Num::small(9))],
                    cost: 0,
                };
                let stated = (0..200).any(|seed| {
                    let mut g = Gen::new(seed, Mode::Refined);
                    g.scopes = vec![Vec::new()];
                    g.small = true;
                    g.declare("x".into(), Ty::Int(ta), Kind::Val, None);
                    g.declare("y".into(), Ty::Int(tb), Kind::Val, None);
                    let Some(E::Call(_, args)) = g.arguments(&sig, false, 0) else {
                        return false;
                    };
                    let reads = |n: &str| args.iter().any(|(_, e)| names(e, &|m| m == n));
                    reads("x") && reads("y")
                });
                assert_eq!(stated, held, "a guard adds {} and {}", ta.name, tb.name);
            }
        }
    }

    /// The class the generator gives an expression is the type the checker gives it, for
    /// every pair of classes: one type, literals alone, and several types with the type that
    /// holds them. And for every pair, a program of one function negates the sum of an operand
    /// of each class, `-(a + b)`: the checker checks the negation at its operator against the
    /// 128-bit type [`Cls::wide`] reads in the sum's class, and computes it exactly where that
    /// reads none ([`checked::at_operator`]); it refuses with `E0222` the negation of a mix
    /// that no type holds, and the sum itself, either way round, of a class taken as `i128`
    /// and one taken as `u128`, as Norman decided on 2026-12-19 (`core-calculus.md`, item 4).
    #[test]
    fn test_the_class_of_an_expression_is_the_checkers_type_of_it() {
        use mente_sema::checked::{self, Check};
        use mente_sema::types::{Int as Checked, INT_TYPES};
        use mente_syntax::checks::Performer;
        use mente_syntax::tree::{ExprId, ExprKind, UnaryOp};
        let checked = |c: Cls| match c {
            Cls::Lit => Checked::LITERAL,
            Cls::One(t) => Checked::one(*INT_TYPES.iter().find(|u| u.name == t.name).unwrap()),
            Cls::Mixed(t) => {
                Checked::mixed(t.map(|t| *INT_TYPES.iter().find(|u| u.name == t.name).unwrap()))
            }
        };
        // Each class, with the types of the parameters of an expression of it: none for a
        // literal, one type, and the two a mix is first met of. No mix is met of `i128` and
        // `u128`, whose sum the checker refuses.
        let mut classes: Vec<(Cls, Vec<IntT>)> =
            INTS.iter().map(|t| (Cls::One(*t), vec![*t])).collect();
        classes.push((Cls::Lit, Vec::new()));
        // The types that hold two others, and the mix that none holds.
        for a in INTS {
            for b in INTS {
                let joined = Cls::One(a).join(Cls::One(b));
                let pair = a.bits == 128 && b.bits == 128 && a != b;
                if !pair && classes.iter().all(|(c, _)| *c != joined) {
                    classes.push((joined, vec![a, b]));
                }
            }
        }
        assert!(classes.iter().any(|(c, _)| *c == Cls::Mixed(None)));
        // The expression of a class, of parameters named by `side`: zero, which keeps a
        // negation of every class from always trapping, one parameter, or the sum of two.
        let written = |side: char, types: &[IntT]| -> (Vec<String>, String) {
            let params: Vec<String> = (0..types.len())
                .map(|k| format!("{}{}: {}", side, k, types[k].name))
                .collect();
            let e = match types.len() {
                0 => "0".to_string(),
                1 => format!("{}0", side),
                _ => format!("({}0 + {}1)", side, side),
            };
            (params, e)
        };
        let program = |a: &[IntT], b: &[IntT], body: &dyn Fn(&str, &str) -> String| {
            let (mut params, x) = written('a', a);
            let (more, y) = written('b', b);
            params.extend(more);
            format!(
                "module m\npub fn f({}) {{\n  _ = {}\n}}\n",
                params.join(", "),
                body(&x, &y)
            )
        };
        let codes = |text: &str| -> Vec<&'static str> {
            mente_sema::check_program(text)
                .err()
                .unwrap_or_default()
                .iter()
                .map(|d| d.code)
                .collect()
        };
        let (mut wide, mut refused) = (0, 0);
        for (a, at) in &classes {
            for (b, bt) in &classes {
                let (a, b) = (*a, *b);
                let joined = a.join(b);
                assert_eq!(
                    checked(joined),
                    checked(a).join(checked(b)),
                    "{:?} with {:?}",
                    a,
                    b
                );
                // A class taken as `i128` beside one taken as `u128`: their sum is refused.
                let widths = (a.wide(), b.wide());
                if let (Some(x), Some(y)) = widths {
                    if x != y {
                        let sum = program(at, bt, &|x, y| format!("{} + {}", x, y));
                        assert!(codes(&sum).contains(&"E0222"), "{}", sum);
                        refused += 1;
                        continue;
                    }
                }
                let text = program(at, bt, &|x, y| format!("-({} + {})", x, y));
                if joined == Cls::Mixed(None) {
                    assert!(codes(&text).contains(&"E0222"), "{}", text);
                    continue;
                }
                let m = mente_sema::check_program(&text)
                    .unwrap_or_else(|d| panic!("{}\n{:?}", text, d));
                let f = m.functions.iter().flatten().next().expect("one function");
                let tree = &f.syntax.tree;
                let negation = (0..tree.exprs.len())
                    .map(|k| ExprId(k as u32))
                    .find(|&e| {
                        matches!(
                            tree.expr(e).kind,
                            ExprKind::Unary {
                                op: UnaryOp::Neg,
                                ..
                            }
                        )
                    })
                    .expect("the negation");
                let against = match checked::at_operator(tree, &f.typing, Performer::Expr(negation))
                {
                    Check::At(c) => Some(c.against.name),
                    Check::Not => None,
                    Check::Refused(_) => panic!("refused in a checked program: {}", text),
                };
                assert_eq!(joined.wide().map(|t| t.name), against, "{}", text);
                wide += usize::from(against.is_some() && matches!(joined, Cls::Mixed(_)));
            }
        }
        assert!(wide > 0, "no mix of types is held in 128 bits");
        assert!(refused > 0, "no sum of an i128 and a u128 operand");
    }

    /// An `E0508`'s claim is read from the message Tier 1 writes, so that a change of its
    /// wording fails here and not by leaving the claims unchecked: the type, the side and the
    /// bound, and whether the value is the one of the expression the diagnostic points at. A
    /// compound assignment's is `x + e`, and it points at `e`.
    #[test]
    fn test_an_always_trap_claim_is_read_from_its_message() {
        let read = |body: &str| -> Vec<Claim> {
            let p = written(body);
            let diagnostics = mente_sema::check_program(&p.text).err().unwrap_or_default();
            assert!(!diagnostics.is_empty(), "{}", body);
            diagnostics
                .iter()
                .map(|d| {
                    assert_eq!(d.code, "E0508", "{}", d.message);
                    let source = &p.text[d.primary.start..d.primary.end];
                    Claim::read(&d.message, source).expect("a claim")
                })
                .collect()
        };
        let ty = |name: &str| {
            *mente_sema::types::INT_TYPES
                .iter()
                .find(|t| t.name == name)
                .unwrap()
        };
        let claim = |side: Side, bound: i128, needs: Needs, seen: bool| Claim {
            side,
            bound,
            needs,
            seen,
        };
        assert_eq!(
            read("pub fn f(x: u8) -> u8 {\n  val y: i16 = 0 - x - 1\n  y\n}"),
            [claim(Side::AtMost, -1, Needs::Type(ty("u8")), true)]
        );
        assert_eq!(
            read("fn g(a: u8) -> u8 = a\npub fn f(x: u8) -> u8 = g(x + 256)"),
            [claim(Side::AtLeast, 256, Needs::Type(ty("u8")), true)]
        );
        assert_eq!(
            read("pub fn f(x: u8) -> u8 {\n  var v: u8 = x\n  v += 300\n  v\n}"),
            [claim(Side::AtLeast, 300, Needs::Type(ty("u8")), false)]
        );
        // The claims of the operations that always trap: a divisor, a shift's amount and an
        // index, each the expression the diagnostic points at.
        assert_eq!(
            read("pub fn f(x: u8, c: u8[0..=0]) -> u8 = x / c"),
            [claim(Side::Is, 0, Needs::NonZero, true)]
        );
        assert_eq!(
            read("pub fn f(x: u16) -> u16 = x << 16"),
            [claim(Side::AtLeast, 16, Needs::Within(0, 15), true)]
        );
        assert_eq!(
            read("pub fn f(xs: [3]u8, i: i8[-9..=-2]) -> u8 = xs[i]"),
            [claim(Side::AtMost, -2, Needs::Within(0, 2), true)]
        );
        // An index of an array of 0, whose rule Tier 1 words apart, as no bounds: the nightly
        // met it unread from 2026-11-30 (seed 124727318).
        let empty = claim(Side::AtLeast, 0, Needs::Within(0, -1), true);
        assert_eq!(read("pub fn f(xs: [0]u8, i: usize) -> u8 = xs[i]"), [empty]);
        assert!(empty.traps());
        assert!(empty.broken_by(Int::from_i128(-1)).is_some());
        assert_eq!(empty.broken_by(Int::from_i128(0)), None);
        // Of a check that traps at two returns, on either side of what it needs.
        let either = claim(Side::Either(300), -5, Needs::Type(ty("u8")), true);
        assert_eq!(
            read(
                "fn g(x: u8) -> bool = true
@checked
pub fn f(a: u8, c: bool) -> i16
  ensures g(result)
{
  if c {
    return -5
  }
  300
}"
            ),
            [either]
        );
        assert!(either.traps());
        assert_eq!(either.said(), "at most -5 or at least 300");
        assert_eq!(either.broken_by(Int::from_i128(-5)), None);
        assert_eq!(either.broken_by(Int::from_i128(300)), None);
        assert!(either.broken_by(Int::from_i128(7)).is_some());
        // A value between the two bounds contradicts it, the deeper the nearer to neither.
        assert!(either.toward(Int::from_i128(-6)) < either.toward(Int::from_i128(-4)));
        assert!(either.toward(Int::from_i128(299)) > either.toward(Int::from_i128(301)));
        assert!(Int::ZERO < either.toward(Int::from_i128(100)));
        // A claim of either side that does not leave the operation every value says nothing.
        assert!(!claim(Side::Either(200), -5, Needs::Type(ty("u8")), true).traps());
        assert_eq!(Claim::read("Tier 1 proves nothing here", "x"), None);
    }

    /// Every `E0508` the conformance suite expects is a claim this reader reads, as Tier 1 writes
    /// it there. That a rule Tier 1 adds is read at all is held by the one definition of the
    /// wording, `mente_sema::always_traps`, which `Claim::read` matches exhaustively; this holds
    /// what the suite's programs reach (`docs/escapes/claim-of-an-empty-array-unread.md`).
    #[test]
    fn test_every_always_trap_claim_of_the_conformance_suite_is_read() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../conformance");
        let mut files = Vec::new();
        for dir in std::fs::read_dir(&root).unwrap().flatten() {
            if dir.path().is_dir() {
                for file in std::fs::read_dir(dir.path()).unwrap().flatten() {
                    if file.path().extension().is_some_and(|e| e == "mn") {
                        files.push(file.path());
                    }
                }
            }
        }
        files.sort();
        let (mut read, mut unread) = (0, Vec::new());
        for path in files {
            let text = std::fs::read_to_string(&path).unwrap();
            let expects = text
                .lines()
                .next()
                .is_some_and(|l| l.starts_with("// expect:") && l.contains("E0508"));
            if !expects {
                continue;
            }
            let diagnostics = mente_sema::check_program(&text).err().unwrap_or_default();
            for d in diagnostics.iter().filter(|d| d.code == "E0508") {
                let source = text.get(d.primary.start..d.primary.end).unwrap_or("");
                match Claim::read(&d.message, source) {
                    Some(_) => read += 1,
                    None => unread.push(format!("{}: {}", path.display(), d.message)),
                }
            }
        }
        assert!(read > 0, "no E0508 of the conformance suite was read");
        assert!(unread.is_empty(), "claims not read:\n{}", unread.join("\n"));
    }

    /// Seed 124678361 of the nightly of 2026-11-22: its routed function `r4` divided by the
    /// counter `c5` of a loop whose condition holds `true and false`, which never runs, so `c5`
    /// is 0 after it; Tier 1 knew that, and the generator took it for 0 to 1. The generator now
    /// follows a loop whose condition it knows is false on entry: the counter keeps its first
    /// value, so its divisor of `c5` becomes `c5 + 1`, Tier 1 refuses no division by it, and
    /// the program checks.
    #[test]
    fn test_the_counter_of_a_loop_that_never_runs_is_known_after_it() {
        let seed = 124_678_361;
        let first = generated(seed, &[]);
        assert!(first.text.contains("while c5 < 1 and (true and false)"));
        let refused = mente_sema::check_program(&first.text)
            .err()
            .unwrap_or_default();
        let by_c5: Vec<&String> = refused
            .iter()
            .map(|d| &d.message)
            .filter(|m| m.contains("`c5`"))
            .collect();
        assert!(by_c5.is_empty(), "{:?}", by_c5);
        assert_eq!(checked(seed).problems, Vec::<String>::new());
    }

    /// The routed `ensures` the generator writes to divide by a parameter that a `guard` returns
    /// early where it is 0 traps at that return alone: Tier 1 refuses none of it, and a refusal
    /// would be a claim the runs contradict, since the calls that return at the end pass the
    /// clause. So the claim check holds the rule that an operation reached in several states
    /// always traps only where it traps in each.
    #[test]
    fn test_a_routed_ensures_that_traps_at_one_return_is_no_refusal() {
        for body in [
            "@checked\npub fn f(a: u8, b: u8) -> u8\n  ensures b / b <= 1\n{\n  guard b != 0 else {\n    return 0\n  }\n  a\n}",
            "@checked\npub fn f(a: i8, b: i16[-3..=3]) -> i8\n  ensures b / b <= 1\n{\n  guard b != 0 else {\n    return a\n  }\n  0\n}",
        ] {
            let (seen, problems) = claims(&written(body));
            assert_eq!(problems, Vec::<String>::new(), "{}", body);
            assert!(seen.is_empty(), "{}: {:?}", body, seen);
        }
    }

    /// The claim of an operation that always traps is checked on its operand's values, each
    /// counted where it is given, since the operation checks it next: every call that comes to it
    /// gives a divisor of 0, a shift's amount past its width and an index past its array. A claim
    /// the runs contradict is a problem with its call, and so is a refusal whose operation does
    /// not trap: a false refusal of Tier 1's, planted, of a divisor a call gives 1.
    #[test]
    fn test_an_operation_claim_is_checked_on_its_operand() {
        for body in [
            "pub fn f(x: u8, c: u8[0..=0]) -> u8 = x / c",
            "pub fn f(x: u16, k: u8[16..=20]) -> u16 = x << k",
            "pub fn f(xs: [3]u8, i: usize[3..=9]) -> u8 = xs[i]",
            // The divisor of seed 2606: `-p >> 15` works in `u16`, so where `p` is not 0 it
            // traps at its own narrowing and gives the division no value; where the division is
            // reached, it is 0.
            "pub fn f(v: i128, p: u16) -> i128 = v / (-p >> 15)",
        ] {
            let (seen, problems) = claims(&written(body));
            assert_eq!(problems, Vec::<String>::new(), "{}", body);
            assert_eq!(seen.len(), 1, "{}", body);
            assert!(seen[0].seen, "{}", body);
            assert!(seen[0].reached > 0, "{}: {:?}", body, seen);
        }
        let shift = written("pub fn f(x: u16, k: u8[16..=20]) -> u16 = x << k");
        let (_, problems) = claimed(&shift, "is at least 16", "is at least 17");
        assert_eq!(problems.len(), 1, "{:?}", problems);
        assert!(problems[0].ends_with("16 is below 17"), "{}", problems[0]);
        // A refusal Tier 1 does not make, of a divisor that may be 1: the runs see it is not 0.
        let p = written("pub fn f(x: u8, c: u8[0..=1]) -> u8 = x / c");
        let start = p.text.rfind('c').unwrap_or(0);
        let line_start = p.text[..start].rfind('\n').map_or(0, |at| at + 1);
        let span = Span {
            start,
            end: start + 1,
            line: 2,
            col: u32::try_from(start - line_start + 1).unwrap_or(0),
        };
        let d = mente_syntax::diagnostics::Diagnostic::error(
            "E0508",
            span,
            "Tier 1 proves `c` is 0 here, which no divisor may be, so this division always traps",
        );
        let kept = mente_sema::check_program_without_proofs(&p.text).unwrap();
        let mut problems = Vec::new();
        let seen = always_traps(&kept, &p, 0, &gate::Shown::without_fixes(d), &mut problems);
        assert!(seen.reached > 0, "{:?}", seen);
        assert_eq!(problems.len(), 1, "{:?}", problems);
        assert!(
            problems[0].ends_with("1 is not 0, so the operation does not trap"),
            "{}",
            problems[0]
        );
    }

    /// The search for a value that contradicts a claim steers toward the value farthest past it:
    /// the greatest for a claim of an upper bound, the least for one of a lower bound, and the
    /// farthest on either side for one of a value alone, so a false claim that a divisor is 0
    /// is sought among negative divisors as among positive ones.
    #[test]
    fn test_a_claim_is_searched_on_the_side_it_may_fail() {
        let probe = |values: &[i128]| Probe {
            values: values.iter().map(|&x| Int::from_i128(x)).collect(),
            progress: 0,
            end: String::new(),
        };
        let claim = |side: Side, bound: i128| Claim {
            side,
            bound,
            needs: Needs::NonZero,
            seen: true,
        };
        let zero = claim(Side::Is, 0);
        assert_eq!(probe(&[3, -7, 5]).nearest(&zero), Some(Int::from_i128(-7)));
        assert!(probe(&[-7]).serves(&probe(&[3]), &zero));
        assert!(!probe(&[3]).serves(&probe(&[-7]), &zero));
        let below = claim(Side::AtMost, -1);
        assert_eq!(probe(&[3, -7]).nearest(&below), Some(Int::from_i128(3)));
        let above = claim(Side::AtLeast, 256);
        assert_eq!(
            probe(&[300, 270]).nearest(&above),
            Some(Int::from_i128(270))
        );
        // Past the greatest magnitude a value holds, it is held there, still the farthest.
        let huge = Int::from_u128(u128::MAX);
        assert_eq!(
            Probe {
                values: vec![huge, Int::from_i128(5)],
                ..probe(&[])
            }
            .nearest(&claim(Side::AtMost, -10)),
            Some(huge)
        );
    }

    /// A value the expression took breaks a claim when it fits the type, so that the narrowing
    /// would not trap, or lies past the bound Tier 1 names on the other side of the type.
    #[test]
    fn test_a_value_inside_the_type_or_past_the_bound_breaks_a_claim() {
        let u8_ = *mente_sema::types::INT_TYPES
            .iter()
            .find(|t| t.name == "u8")
            .unwrap();
        let below = Claim {
            side: Side::AtMost,
            bound: -1,
            needs: Needs::Type(u8_),
            seen: true,
        };
        let above = Claim {
            side: Side::AtLeast,
            bound: 256,
            ..below
        };
        let broken = |c: &Claim, x: i128| c.broken_by(Int::from_i128(x));
        assert_eq!(broken(&below, -1), None);
        assert_eq!(broken(&below, -700), None);
        assert_eq!(
            broken(&below, 0).as_deref(),
            Some("0 fits `u8`, so the narrowing does not trap")
        );
        assert_eq!(broken(&below, 300).as_deref(), Some("300 is above -1"));
        assert_eq!(broken(&above, 256), None);
        assert_eq!(
            broken(&above, 255).as_deref(),
            Some("255 fits `u8`, so the narrowing does not trap")
        );
        assert_eq!(broken(&above, -3).as_deref(), Some("-3 is below 256"));
        // A divisor claimed 0 is broken by any other value; a shift's amount or an index past its
        // bounds by one within them, or past the bound claimed.
        let zero = Claim {
            side: Side::Is,
            bound: 0,
            needs: Needs::NonZero,
            seen: true,
        };
        assert_eq!(broken(&zero, 0), None);
        assert_eq!(
            broken(&zero, -2).as_deref(),
            Some("-2 is not 0, so the operation does not trap")
        );
        let past = Claim {
            side: Side::AtLeast,
            bound: 8,
            needs: Needs::Within(0, 7),
            seen: true,
        };
        assert_eq!(broken(&past, 8), None);
        assert_eq!(
            broken(&past, 7).as_deref(),
            Some("7 lies within 0 to 7, so the operation does not trap")
        );
        assert_eq!(broken(&past, -1).as_deref(), Some("-1 is below 8"));
        // A claim that leaves the operation a value it takes says nothing of a trap.
        assert!(zero.traps() && past.traps() && below.traps() && above.traps());
        for loose in [
            Claim { bound: 1, ..zero },
            Claim { bound: 7, ..past },
            Claim {
                side: Side::AtMost,
                bound: 0,
                ..past
            },
            Claim {
                bound: 255,
                ..above
            },
            Claim {
                side: Side::Is,
                ..past
            },
        ] {
            assert!(!loose.traps(), "{:?}", loose);
        }
    }

    /// The check runs the function: every call reaches a narrowing at its top and sees the
    /// value outside the type; a narrowing behind a branch is reached by the calls that take
    /// the branch; and a compound assignment's claim, about a value no expression of the
    /// program gives, is checked on the value the assignment computes. None of them is a
    /// problem, since each claim holds.
    #[test]
    fn test_an_always_trap_claim_is_checked_by_running_its_function() {
        let (seen, problems) = claims(&written(
            "pub fn f(x: u8) -> u8 {\n  val y: i16 = 0 - x - 1\n  y\n}",
        ));
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen.len(), 1);
        assert!(seen[0].seen && seen[0].calls > 0, "{:?}", seen[0]);
        assert_eq!(seen[0].reached, seen[0].calls, "{:?}", seen[0]);
        assert_eq!((seen[0].function.as_str(), seen[0].line), ("f", 4));

        let (seen, problems) = claims(&written(
            "pub fn f(x: u8, c: bool) -> u8 {\n  val y: i16 = 0 - x - 1\n  if c {\n    return y\n  }\n  x\n}",
        ));
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen.len(), 1);
        assert!(
            0 < seen[0].reached && seen[0].reached < seen[0].calls,
            "{:?}",
            seen[0]
        );

        let (seen, problems) = claims(&written(
            "pub fn f(x: u8) -> u8 {\n  var v: u8 = x\n  v += 300\n  v\n}",
        ));
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen.len(), 1);
        assert!(seen[0].seen && seen[0].calls == 256, "{:?}", seen[0]);
        assert_eq!(seen[0].reached, seen[0].calls, "{:?}", seen[0]);
        // The least sum is the nearest to the type: 0 + 300.
        assert_eq!(seen[0].nearest.as_deref(), Some("300"));
    }

    /// A run the interpreter panics in, or that reaches a state the checks rule out, is a problem
    /// of its own, neither a call that never reached the claim nor a claim that is wrong: here the
    /// last call of a recursion, on a segment of its own of the host stack, is of a function that
    /// has lost its bindings by hand, or its result's type.
    #[test]
    fn test_a_panic_while_a_claim_is_checked_is_a_problem() {
        let program = written(
            "pub fn f(x: u8) -> u8 {\n  if q(3000) > 1 {\n    return 1\n  }\n  val y: i16 = 0 - x - 1\n  y\n}\npub fn q(n: u32) -> u32 = if n > 0 {\nif n > 0 {\nif n > 0 {\nif n > 0 {\nif n > 0 {\nif n > 0 {\nif n > 0 {\nif n > 0 {\nq(n - 1)\n} else {\n  last(0)\n}\n} else {\n  last(0)\n}\n} else {\n  last(0)\n}\n} else {\n  last(0)\n}\n} else {\n  last(0)\n}\n} else {\n  last(0)\n}\n} else {\n  last(0)\n}\n} else {\n  last(0)\n}\npub fn last(a: u32) -> u32 = a\n",
        );
        let diagnostics = mente_sema::check_program(&program.text).err().unwrap();
        let kept = mente_sema::check_program_without_proofs(&program.text).unwrap();
        let last = kept.functions.len() - 1;
        let mut bare = kept.clone();
        let mut broken = kept;
        bare.functions[last]
            .as_mut()
            .unwrap()
            .resolution
            .bindings
            .clear();
        for ty in &mut broken.functions[last].as_mut().unwrap().syntax.tree.types {
            ty.kind = mente_syntax::tree::TypeKind::Bool;
        }
        for (module, said) in [
            (bare, "the interpreter panicked: index out of bounds"),
            (broken, "broken interpreter state: "),
        ] {
            let mut problems = Vec::new();
            always_traps(&module, &program, 0, &diagnostics[0], &mut problems);
            assert_eq!(problems.len(), 1, "{problems:?}");
            assert!(
                problems[0].contains("is not checked, since the reference interpreter fails: ")
                    && problems[0].contains(said),
                "{problems:?}"
            );
        }
    }

    /// The claim of a check that traps at two returns of a routed `ensures` is what both prove
    /// together, which holds at each: `at least 256` where both lie above the type, and `at most
    /// -5 or at least 300` where they lie on either side of it, or of an array's indexes. The final
    /// pass of 229 found the first return's claim alone, which this check called wrong.
    #[test]
    fn test_a_claim_of_a_check_trapping_at_two_returns_holds_at_each() {
        for (src, said) in [
            (
                "fn g(x: u8) -> bool = true
@checked
pub fn f(a: u8, c: bool) -> u16
  ensures g(result)
{
  if c {
    return 300
  }
  256
}",
                "is at least 256 here",
            ),
            (
                "fn g(x: u8) -> bool = true
@checked
pub fn f(a: u8, c: bool) -> i16
  ensures g(result)
{
  if c {
    return -5
  }
  300
}",
                "is at most -5 or at least 300 here",
            ),
            (
                "@checked
pub fn f(xs: [4]u8, c: bool) -> i16
  ensures xs[result] > 0
{
  if c {
    return -5
  }
  300
}",
                "is at most -5 or at least 300 here",
            ),
        ] {
            let (seen, problems) = claims(&written(src));
            assert_eq!(problems, Vec::<String>::new(), "{}", src);
            assert_eq!(seen.len(), 1, "{}", src);
            assert!(seen[0].message.contains(said), "{}", seen[0].message);
            assert!(seen[0].seen && seen[0].reached > 0, "{:?}", seen[0]);
        }
    }

    /// The generator writes such a check: now and then, first in the `ensures` of the routed
    /// function called from outside, in its first attempt, a shift of a parameter by itself times
    /// one more than its type's width, less 1, which traps below 0 at the early return of its
    /// `guard` and past the width at the end. Tier 1 refuses it with a claim of both sides, which
    /// the runs reach and see hold, and the function's next attempt, without it, checks (seed
    /// 299).
    #[test]
    fn test_the_generator_writes_a_check_trapping_on_either_side() {
        let first = generated(299, &[]);
        assert!(
            first.text.contains("ensures (p1 << (p1 * 17 - 1)) >= 0"),
            "{}",
            first.text
        );
        let c = checked(299);
        assert_eq!(c.problems, Vec::<String>::new());
        let either: Vec<&AlwaysTraps> = c
            .claims
            .iter()
            .filter(|cl| cl.message.contains("is at most -1 or at least 16 here"))
            .collect();
        assert_eq!(either.len(), 1, "{:?}", c.claims);
        assert!(either[0].seen && either[0].reached > 0, "{:?}", either[0]);
        assert!(
            !c.program.text.contains(" - 1)) >= 0"),
            "{}",
            c.program.text
        );
        // Of a 64-bit type too.
        assert!(generated(332, &[])
            .text
            .contains("ensures (p3 << (p3 * 65 - 1)) >= 0"));
    }

    /// The generator writes an array literal whose order a run fixes, in the `ensures` of the
    /// routed function called from outside, in its first attempt: its first element lands in a
    /// `u8` past every value at the end and fits at the early return, and its second divides by
    /// the parameter, 0 at the early return alone. Built in the run's order, the division is no
    /// error and the landing is refused with a claim the runs see hold (seed 590); walked with
    /// the first element narrowed into the place as it is built, the division is refused, with a
    /// claim the runs at the end contradict, which the check reports.
    #[test]
    fn test_the_generator_writes_a_literal_whose_order_a_run_fixes() {
        let first = generated(590, &[]);
        assert!(
            first.text.contains("val w: [2]u8 = [p0 * 300, 1 / p0]"),
            "{}",
            first.text
        );
        let c = checked(590);
        assert_eq!(c.problems, Vec::<String>::new());
        let landing: Vec<&AlwaysTraps> = c
            .claims
            .iter()
            .filter(|cl| cl.message.contains("`p0 * 300` is at least 300 here"))
            .collect();
        assert_eq!(landing.len(), 1, "{:?}", c.claims);
        assert!(
            landing[0].seen && landing[0].reached > 0,
            "{:?}",
            landing[0]
        );
        assert!(
            !c.claims.iter().any(|cl| cl.operation == "division"),
            "{:?}",
            c.claims
        );
    }

    /// A call narrows its arguments once all are evaluated (`core-calculus.md`, item 7), so a
    /// claim at a later argument takes an earlier argument's narrowing as a fact, and a run
    /// whose earlier narrowing traps never reaches the later one: the value given there is no
    /// counterexample (seed 12741). The runs that pass the earlier narrowing reach the claim.
    #[test]
    fn test_a_claim_at_a_later_argument_is_checked_where_its_narrowing_is_reached() {
        let (seen, problems) = claims(&written(
            "fn g(x: i8, y: i8) -> i8 = y\npub fn f(p: i32) -> i8 = g(26744 - p, p)",
        ));
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen.len(), 1, "{:?}", seen);
        assert!(
            seen[0].message.contains("is at least 26617"),
            "{}",
            seen[0].message
        );
        assert!(
            seen[0].seen && 0 < seen[0].reached && seen[0].reached < seen[0].calls,
            "{:?}",
            seen[0]
        );
    }

    /// An element assignment checks its index after its value has landed (`core-calculus.md`,
    /// item 10), so a value given at the index counts only where the run is not stopped first
    /// inside the statement: with `p` -1 the value divides by 0 before the index is checked,
    /// which says nothing of a claim that `p` is at most -2, and a claim that it is at most -3
    /// is caught where `p` is -2 and the value does not trap. The verification of 229 found the
    /// check counting such a value as soon as it was given (seed 1099511630950).
    #[test]
    fn test_an_assigned_index_counts_once_its_value_has_landed() {
        let program = written(
            "pub fn f(x: i8, p: i8[-3..=-1]) -> i8 {
  var xs: [2]i8 = [0, 0]
  xs[p] = x % (x % p)
  xs[0]
}",
        );
        let (_, problems) = claimed(&program, "at most -1", "at most -2");
        assert_eq!(problems, Vec::<String>::new());
        let (_, problems) = claimed(&program, "at most -1", "at most -3");
        assert_eq!(problems.len(), 1, "{:?}", problems);
        assert!(problems[0].contains("-2 is above -3"), "{}", problems[0]);
    }

    /// The `E0508`s of `program` with `from` in their messages replaced by `to`: a claim
    /// Tier 1 did not make, checked as one it did.
    fn claimed(program: &Program, from: &str, to: &str) -> (Vec<AlwaysTraps>, Vec<String>) {
        let diagnostics = mente_sema::check_program(&program.text)
            .err()
            .unwrap_or_default();
        let kept = mente_sema::check_program_without_proofs(&program.text).unwrap();
        let mut problems = Vec::new();
        let seen = diagnostics
            .iter()
            .filter(|d| d.code == "E0508")
            .map(|d| {
                assert!(d.message.contains(from), "{}", d.message);
                let d = gate::Shown::without_fixes(mente_syntax::diagnostics::Diagnostic::error(
                    d.code,
                    d.primary,
                    d.message.replace(from, to),
                ));
                always_traps(&kept, program, 0, &d, &mut problems)
            })
            .collect();
        (seen, problems)
    }

    /// A claim says the narrowing always traps only when its bound lies outside the type on
    /// the side it bounds: one whose bound a value of the type meets is wrong whatever the
    /// runs show, and is reported without one, a claim no run could reach included.
    #[test]
    fn test_a_claim_whose_bound_lies_within_the_type_is_wrong_without_a_run() {
        let ty = |name: &str| {
            *mente_sema::types::INT_TYPES
                .iter()
                .find(|t| t.name == name)
                .unwrap()
        };
        let traps = |name: &str, at_most: bool, bound: i128| {
            Claim {
                side: if at_most { Side::AtMost } else { Side::AtLeast },
                bound,
                needs: Needs::Type(ty(name)),
                seen: true,
            }
            .traps()
        };
        for (name, at_most, bound, says) in [
            ("u8", true, -1, true),
            ("u8", true, 0, false),
            ("u8", true, 255, false),
            ("u8", true, 256, false),
            ("u8", false, 256, true),
            ("u8", false, 255, false),
            ("u8", false, 0, false),
            ("u8", false, -1, false),
            ("i8", true, -129, true),
            ("i8", true, -128, false),
            ("i8", false, 128, true),
            ("i8", false, 127, false),
            ("i8", false, -129, false),
            ("u128", true, -1, true),
            ("u128", true, 0, false),
        ] {
            assert_eq!(
                traps(name, at_most, bound),
                says,
                "{} {} {}",
                name,
                at_most,
                bound
            );
        }
        // The narrowing below is never reached: its claim is still read.
        let dead = written(
            "pub fn f(x: u8, c: bool) -> u8 {\n  guard c and not c else {\n    return 0\n  }\n  val y: i16 = 0 - x - 1\n  y\n}",
        );
        let (seen, problems) = claims(&dead);
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!((seen.len(), seen[0].reached), (1, 0), "{:?}", seen);
        assert_eq!(seen[0].furthest, "it returns");
        let (seen, problems) = claimed(&dead, "at most -1", "at most 0");
        assert_eq!(seen[0].calls, 0);
        assert_eq!(problems.len(), 1, "{:?}", problems);
        assert!(
            problems[0].ends_with(
                "a value that is at most 0 may fit `u8`, so the claim does not say it always traps"
            ),
            "{}",
            problems[0]
        );
    }

    /// `meeting_arrays` writes each of its forms, every one of which checks: branches of arrays of
    /// two element types, as an `if` and as a `match`, at the edge of 128 bits too, a `u64`
    /// beside a signed type and a `u128` beside an unsigned one, an `if` of a `[n]u8` holding a literal past
    /// `u8`, a row of an exact literal read by index, and an element of one inside another; and
    /// branches and arms of no type beside those that meet, an `unreachable`, a `todo` and an
    /// `if` that leaves both ways, first or last, and an integer `if` holding a literal past
    /// `u8` beside one (the final review of PR 189). The
    /// first functions are pinned, so that a change to a choice shows. In a program the function
    /// lies before the recursion, which ends a program, named past the recursion's two.
    /// `leaving_values` writes each of its forms, every one of which checks and lowers: an `if`
    /// and a `match` whose every branch leaves in an operand, as a binding's initializer, an
    /// element, an operand and the expression body; a join one branch reaches, of integers and of
    /// arrays; an array literal with an element that leaves so, and a repeat of one; each operand
    /// leaving by `todo` and by an `if` that returns, over `x` and over literals alone. The
    /// lowering refused these where it decided by the type alone (the review of PR 272). And a
    /// branch of literals alone beside a typed branch that leaves, in an operand or before its
    /// last expression, under each operation that works in a type, which the reference
    /// interpreter once evaluated in no type (the final review of PR 272), beside a `u8` and
    /// beside an `i8`. And a row that leaves after a row of literals alone that `u8` cannot
    /// always hold, in each place the literal stands.
    #[test]
    fn test_values_that_leave_in_an_operand_are_generated() {
        let texts: Vec<String> = (0..2400)
            .map(|s| {
                let (name, text) = leaving_values(&mut Rng::new(s), 3);
                assert_eq!(name, "f3");
                text
            })
            .collect();
        for (s, text) in texts.iter().enumerate() {
            let source = format!("module m\n{}", text);
            let module = match mente_sema::check_program(&source) {
                Ok(m) => m,
                Err(d) => panic!("{}: {:?}\n{}", s, d, text),
            };
            if let Err(why) = mente_codegen::lower::lower(&module) {
                panic!("{}: {}\n{}", s, why, text);
            }
        }
        for form in [
            "  val y: u8 = if c {",
            "  val y: u8 = match c {",
            "  val a: [2]u8 = [x, if c {",
            "  val a: [2]u8 = [x, match c {",
            ") -> u8 = x + (if c {",
            ") -> u8 = if c {",
            ") -> u8 = match c {",
            "  val y: u8 = if c { x } else {",
            "  val a: [1]u8 = if c { [x] } else {",
            "  val a: [2]u8 = [x, x + ",
            "; 2]\n",
            "todo(\"not handled\")",
            "(if d { return ",
            " - x",
            "0 + ",
            "1 - ",
            "  val y: u128 = if c { w } else {\n    return ",
            "  val y: u128 = match c {\n    true => w\n    false => {\n    _ = todo(",
            "  val b: bool = (if c { 1 } else {\n    _ = 0 + todo(",
            "\n    -1\n  }",
            "\n    300\n  }",
            "\n  xs[x][if c { todo(",
            "\n  xs[x][if c { (if d { return ",
            "] = 5\n",
            "] += 5\n",
            "(mut xs[x][if c { ",
            "  _ = [[x, 0], [if c { 256 } else { ",
            "  _ = [[x, 0], [if c { 300 } else { ",
            "  _ = [[x, 0], [1, if c { ",
            ", 2], [todo(\"not handled\"), 1]]",
            ", 2], [(if d { return ",
            ", 2], [1, 0 + ",
            ", 1]].len\n",
            "  _ = [[[x, 0], [",
            "  _ = h3([[x, 0], [",
            "  val a: [3][2]u8 = [[x, 0], [",
        ] {
            assert!(
                texts.iter().any(|t| t.contains(form)),
                "no generated text holds {:?}",
                form
            );
        }
        // A branch of literals alone beside a typed branch that leaves, the case that returns an
        // `i32`: each operation, the `if`, the `else if` and the `match`, the literals first and
        // last, a nested `if` of literals, an indexed element, and each branch that leaves.
        let typed: Vec<&String> = texts.iter().filter(|t| t.contains(") -> i32 {")).collect();
        for form in [
            "  val y: i16 = ~(if c {",
            "(match c {\n    true => {",
            "  val y: bool = ~(",
            ") << 1\n",
            ") >> 1\n",
            ") ^ 255\n",
            ") & 255\n",
            ") | 255\n",
            ") ^ 127\n",
            ") & 127\n",
            ") | 127\n",
            "(x: u8, ",
            "(x: i8, ",
            "][0]",
            "if c { if d {",
            " else if d {",
            " else { x + todo(\"not handled\") }",
            " else { x + (if d { return ",
            "\n    x\n  } else {",
            "    _ = 0 + todo(\"not handled\")\n    x\n  }",
            "    _ = 0 + (if d { return ",
            "    _ = todo(\"not handled\")\n    x\n  }",
        ] {
            assert!(
                typed.iter().any(|t| t.contains(form)),
                "no generated text holds {:?}",
                form
            );
        }
        // Beside an `i8` that types them, literals its operation cannot hold: 200 itself, and
        // 127 shifted left.
        let beside = |held: &dyn Fn(&str) -> bool| {
            typed.iter().any(|t| {
                t.contains("(x: i8, ") && t.contains("x + ") && !t.contains("][0]") && held(t)
            })
        };
        assert!(beside(&|t| t.contains("200 }")), "no 200 beside an `i8`");
        assert!(
            beside(&|t| t.contains("127 }") && t.contains(") << 1\n")),
            "no 127 shifted left beside an `i8`"
        );
        let returns = |t: &&String| {
            let lines: Vec<&str> = t.lines().collect();
            lines
                .windows(2)
                .any(|w| w[0].starts_with("    return ") && w[1] == "    x")
        };
        assert!(typed.iter().any(returns), "no branch returns before x");
    }

    /// `leaving_operands` writes an operand of no type under every operator, in each place of
    /// `coverage::operand_places`, by each of its forms, beside a variable and beside a literal,
    /// and every function of them checks and lowers.
    #[test]
    fn test_operands_of_no_type_are_generated_under_every_operator() {
        let mut seen = BTreeSet::new();
        let mut texts = String::new();
        for s in 0..60 {
            let (name, text) = leaving_operands(&mut Rng::new(s), 3);
            assert_eq!(name, "f3");
            let module = match mente_sema::check_program(&format!("module m\n{}", text)) {
                Ok(m) => m,
                Err(d) => panic!("{}: {:?}\n{}", s, d, text),
            };
            if let Err(why) = mente_codegen::lower::lower(&module) {
                panic!("{}: {}\n{}", s, why, text);
            }
            let f = module.functions.iter().flatten().next().unwrap();
            coverage::reached_operands(f, &mut seen);
            texts.push_str(&text);
        }
        let places = coverage::operand_places();
        let rows: BTreeSet<String> = places.iter().map(|p| p.row()).collect();
        assert_eq!(rows.len(), places.len());
        assert_eq!(seen, rows);
        for form in [
            " { _ = ~todo(\"not handled\") }",
            " unreachable(\"ruled out\") }",
            " (if c { return 1 } else { return x }) }",
            " (if c { todo(\"not handled\") } else { unreachable(\"ruled out\") }) }",
            " { _ = x ",
            " { _ = 1 ",
            " { _ = c ",
            " { _ = (x < 1) ",
            " { z <<= ",
        ] {
            assert!(texts.contains(form), "no generated text holds {:?}", form);
        }
    }

    /// `refined_ranges` writes each of its forms, and every function of them checks and lowers. One
    /// whose parameter's refinement holds no value has one call, which traps at its entry.
    #[test]
    fn test_static_ranges_of_refined_names_are_generated() {
        let mut texts = String::new();
        for s in 0..300 {
            let (name, text) = refined_ranges(&mut Rng::new(s), 3);
            assert_eq!(name, "f3");
            let source = format!("module m\n{}", text);
            let module = match mente_sema::check_program(&source) {
                Ok(m) => m,
                Err(d) => panic!("{}: {:?}\n{}", s, d, text),
            };
            if let Err(why) = mente_codegen::lower::lower(&module) {
                panic!("{}: {}\n{}", s, why, text);
            }
            let plan = CallPlan {
                random: 4,
                exhaustive: 16,
            };
            let made = calls(&source, &module, s, plan);
            if text.contains(", w: ") {
                assert_eq!(made.len(), 1, "{}", text);
                let args = made[0].1.iter().map(|(_, v)| v.clone()).collect();
                let end = mente_interp::call(&module, "f3", args, Default::default());
                let end = format!("{:?}", end);
                assert!(end.contains("Refinement {"), "{}: {}", text, end);
            } else {
                assert_eq!(made.len(), plan.random, "{}", text);
            }
            texts.push_str(&text);
        }
        let equal = |n: u32| texts.contains(&format!("[{0}..{0}]", n));
        assert!((0..100).any(equal), "no refinement of equal ends");
        for form in [
            "..-128]",
            "..0]",
            "[256..=265]",
            "[18446744073709551616..=18446744073709551625]",
            " = x + w\n",
            " = w - x\n",
            " = (x + w) * 2\n",
            " = if x == 0 { x } else { w }\n",
            " = [x, w][0]\n",
            " = w + x * x\n",
            "..=-1]",
            "..=-129]",
            "..=-9223372036854775809]",
            "(c: u64, d: u64) -> u64 {\n",
            "(c: u64, d: u64) -> i64 {\n",
            "  y *= c * d\n",
            "  if c == 0 { y += c * d }\n",
        ] {
            assert!(texts.contains(form), "no generated text holds {:?}", form);
        }
    }

    #[test]
    fn test_arrays_that_meet_in_one_shape_are_generated() {
        let texts: Vec<String> = (0..200)
            .map(|s| {
                let (name, text) = meeting_arrays(&mut Rng::new(s), 3);
                assert_eq!(name, "f3");
                text
            })
            .collect();
        for (s, text) in texts.iter().enumerate() {
            assert!(text.starts_with("pub fn f3("), "{}: {}", s, text);
            let source = format!("module m\n{}", text);
            assert!(
                mente_sema::check_program(&source).is_ok(),
                "{}: {}",
                s,
                text
            );
            // Branches of two element types.
            if let Some(rest) = text.split_once(", x: ").map(|(_, r)| r) {
                let (a, rest) = rest.split_once(", y: ").unwrap_or((rest, ""));
                let b = rest.split(')').next().unwrap_or("");
                if !b.is_empty() {
                    assert_ne!(a, b, "{}: {}", s, text);
                }
            }
        }
        for form in [
            " = if c { [x, ",
            " = match k {",
            "{ [x; ",
            "    t\n  } else { [",
            "]][if k { 1 } else { 0 }]",
            "_u128][if k { 1 } else { 0 }], ",
            ", y: u64) -> [2]i64 = ",
            ", y: u128) -> [2]i64 = ",
            "] } else { unreachable(",
            "] } else { todo(",
            " = if c { unreachable(",
            " = if c { todo(",
            "else { if c { unreachable(\"ruled out\") } else { todo(",
            "  _ => unreachable(",
            "  _ => todo(",
            " = if c { x } else if d { ",
            " } else { if d { [",
        ] {
            assert!(texts.iter().any(|t| t.contains(form)), "no `{}`", form);
        }
        assert_eq!(
            texts[..PINNED.len()],
            PINNED,
            "{:#?}",
            &texts[..PINNED.len()]
        );
        // In a program, before the recursion, named past it, and followed only by the recursion, the
        // routed function a refined program ends with, the functions the loops' conjuncts call, those
        // of values that leave in an operand and of operands of no type, and the one of a refined
        // name's static range, which ends a program.
        let mut seen = 0;
        for seed in 0..300 {
            let p = program(seed);
            for (k, (name, at, _)) in p.functions.iter().enumerate() {
                let text = &p.text[at.clone()];
                let meeting = text.contains("]][if k { 1 } else { 0 }]")
                    || text.contains("_u128][if k { 1 } else { 0 }], ")
                    || text.contains("(c: bool, d: bool, x: ")
                    || text.contains("(c: bool, k: u8, x: ");
                if !meeting {
                    continue;
                }
                seen += 1;
                assert_eq!(*name, format!("f{}", k + 2), "seed {}", seed);
                assert!(
                    p.functions[k + 1..].iter().all(|(_, _, kind)| match kind {
                        Written::Deep
                        | Written::Routed
                        | Written::Helper
                        | Written::Leaving
                        | Written::Ranged => true,
                        Written::Own | Written::Meeting => false,
                    }),
                    "seed {}: only the recursion, the routed function, the loops' functions and what leaves follow",
                    seed
                );
            }
        }
        assert!(seen >= 30, "{} programs hold arrays that meet", seen);
    }

    /// The first functions of `meeting_arrays`, from random sources 0 and on.
    const PINNED: [&str; 8] = [
        "pub fn f3(c: bool, k: u8, x: i8, y: u64) -> [2]i64 = match k {\n  0 => [x, -87_i8]\n  1 => [y, 81_u64]\n  _ => [565; 2]\n}\n",
        "pub fn f3(k: bool) -> [2]i128 = [[-62_i32, 967083533817693959653399905997_u128][if k { 1 } else { 0 }], 16_i8]\n",
        "pub fn f3(k: bool) -> [2]i128 = [[-50_i64, 33], [439395929139861948437874669498_u128, 936904490330284766988950014917]][if k { 1 } else { 0 }]\n",
        "pub fn f3(c: bool, d: bool, x: u8) -> i64 {\n  val a: [2]i64 = if c {\n    val t: [2]u8 = [x; 2]\n    t\n  } else { [562; 2] }\n  a[1]\n}\n",
        "pub fn f3(c: bool, k: u8, x: i16, y: u64) -> [2]i64 = match k {\n  0 => [x, -52_i16]\n  1 => [y, 72_u64]\n  _ => [346; 2]\n}\n",
        "pub fn f3(c: bool, k: u8, x: i32, y: i64) -> [2]i64 = match k {\n  0 => [x, -50_i32]\n  1 => [y, 35_i64]\n  _ => todo(\"not handled\")\n}\n",
        "pub fn f3(c: bool, d: bool, x: u8) -> u16 {\n  val a: [3]u16 = if c { [x; 3] } else { if d { [353; 3] } else { unreachable(\"ruled out\") } }\n  a[2]\n}\n",
        "pub fn f3(c: bool, k: u8, x: u8, y: i16) -> [2]i64 = match k {\n  0 => [x, 64_u8]\n  1 => [y, 30_i16]\n  _ => [363; 2]\n}\n",
    ];

    /// Beside integers no standard type holds, a literal compared is a plain value, compared
    /// exactly, never literals under a bit operation, which take no type there (`E0212`);
    /// beside a type both kinds are written.
    #[test]
    fn test_a_literal_beside_integers_no_type_holds_does_not_depend_on_a_type() {
        let mut g = Gen::new(0, Mode::Plain);
        let wide = R {
            lo: Num::small(-128),
            hi: Num::new(false, u128::MAX),
        };
        let unheld = G {
            lit: None,
            e: E::Name("s".to_string()),
            cls: Cls::Mixed(None),
            r: wide,
            k: None,
        };
        let typed = G {
            lit: None,
            cls: Cls::One(IntT::named("u8").unwrap()),
            r: IntT::named("u8").unwrap().range(),
            ..unheld.clone()
        };
        // A bit operation, a shift or `~` anywhere in a literal.
        fn works_in_a_type(e: &E) -> bool {
            match e {
                E::BitNot(_) | E::Bits(..) => true,
                E::Bin(op, a, b) => {
                    matches!(op, Op::BitAnd | Op::BitOr | Op::BitXor | Op::Shl | Op::Shr)
                        || works_in_a_type(a)
                        || works_in_a_type(b)
                }
                E::Neg(x) => works_in_a_type(x),
                _ => false,
            }
        }
        let (mut plain, mut bits) = (0, 0);
        for _ in 0..2000 {
            if let Some(b) = g.literal_beside(&unheld) {
                assert!(!works_in_a_type(&b.e), "{:?}", b.e);
                plain += 1;
            }
            if let Some(b) = g.literal_beside(&typed) {
                bits += usize::from(works_in_a_type(&b.e));
            }
        }
        // Both kinds are written, the one that depends on a type only beside a type.
        assert!(plain > 0 && bits > 0, "{} {}", plain, bits);
    }

    /// The calls are searched for one that reaches the value: a narrowing behind a `guard`
    /// that one argument in four thousand million passes is reached through the literal the
    /// guard names, and one whose value meets a wrong bound on one argument alone is caught
    /// there. An operation of a 128-bit operand, checked at its operator, traps before it
    /// gives a value: its claim is checked on the result the trap holds.
    #[test]
    fn test_the_calls_are_searched_for_one_that_reaches_the_claim() {
        let behind = written(
            "pub fn f(x: u32, y: u32) -> u8 {\n  guard x == 77777 else {\n    return 0\n  }\n  val z: u8 = y + 300\n  z\n}",
        );
        let (seen, problems) = claims(&behind);
        assert_eq!(problems, Vec::<String>::new());
        assert!(seen[0].reached > 0, "{:?}", seen[0]);
        assert!(seen[0].calls > CLAIM_CALLS.random, "{:?}", seen[0]);
        // The nearest value a search brings is nearer than a first call's.
        let nearest: u128 = seen[0].nearest.as_deref().unwrap().parse().unwrap();
        assert!((300..100_000).contains(&nearest), "{:?}", seen[0]);

        // Past the guard `x` is 5000 or above 60000, and only 5000 gives -5300: the calls
        // that reach the value by chance pass above 60000, and the search finds the one that
        // contradicts the claim as changed.
        let peak = written(
            "pub fn f(x: u32[0..=100000]) -> u8 {\n  guard x == 5000 or x > 60000 else {\n    return 0\n  }\n  val y: u8 = 0 - x - 300\n  y\n}",
        );
        let (seen, problems) = claims(&peak);
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen[0].nearest.as_deref(), Some("-5300"), "{:?}", seen[0]);
        let (_, problems) = claimed(&peak, "at most -5300", "at most -5301");
        assert_eq!(problems.len(), 1, "{:?}", problems);
        assert!(
            problems[0].ends_with("in the call f(5000): -5300 is above -5301"),
            "{}",
            problems[0]
        );

        // A compound assignment to a 128-bit place traps at its operator, at its right side:
        // its claim reads the trap's value, and one planted wrong there is caught.
        let compound =
            written("pub fn f(p: u8) -> u128 {\n  var x: u128 = 0\n  x -= 1 + p\n  x\n}");
        let (seen, problems) = claims(&compound);
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen.len(), 1, "{:?}", seen);
        assert!(
            seen[0].calls > 0 && seen[0].reached == seen[0].calls,
            "{:?}",
            seen[0]
        );
        let (_, problems) = claimed(&compound, "at most -1", "at most -2");
        assert_eq!(problems.len(), 1, "{:?}", problems);
        assert!(problems[0].ends_with("-1 is above -2"), "{}", problems[0]);
        // A right side that is itself an operation on a 128-bit operand traps at the same span
        // before it gives a value: its trap is not the compound assignment's (seed 9247).
        let inner = written(
            "pub fn f(p: u128, q: u16) -> u32 {\n  var v: u32 = 5\n  guard q > 0 else {\n    return 0\n  }\n  v *= -34 - p / q\n  v\n}",
        );
        let (seen, problems) = claims(&inner);
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen.len(), 1, "{:?}", seen);
        assert_eq!(seen[0].reached, 0, "{:?}", seen[0]);

        let wide = written("pub fn f(x: u128) -> u128 {\n  var v = x\n  v = -4 - v\n  v\n}");
        let (seen, problems) = claims(&wide);
        assert_eq!(problems, Vec::<String>::new());
        assert_eq!(seen.len(), 1);
        // Every call but one whose result needs more than 128 bits, which the trap holds not.
        assert!(seen[0].reached > 200, "{:?}", seen[0]);
        assert_eq!(seen[0].nearest.as_deref(), Some("-4"));
    }

    /// A checker that panics is reported with what it said (`panic_message`), so that a run
    /// names the internal error and not only that there was one: the 18 programs the 4000 seeds
    /// of pull request 204 refused were each `the checker panicked`, and named nothing.
    #[test]
    fn test_a_panic_is_reported_with_what_it_said() {
        fn planted(n: u8) -> u8 {
            if n == 0 {
                panic!("internal error: planted at {}", n);
            }
            n
        }
        let said = |caught: std::thread::Result<u8>| match caught {
            Err(payload) => panic_message(&*payload),
            Ok(n) => n.to_string(),
        };
        assert_eq!(
            said(panic::catch_unwind(|| planted(0))),
            "internal error: planted at 0"
        );
        assert_eq!(
            said(panic::catch_unwind(|| -> u8 { panic::panic_any(7_u8) })),
            "a panic without a message"
        );
        assert_eq!(said(panic::catch_unwind(|| planted(3))), "3");
    }

    /// The check of the type a bit operation of literals alone takes (`literals_as_written`) holds
    /// each one the generator wrote against the checker's table: `~0` in `a + 3_u8 * ~0` with
    /// `a: u16`, written as a `u8`'s, is a problem, since the checker gives it `u16`; written as a
    /// `u16`'s it is not; and a span no expression has is a problem too.
    #[test]
    fn test_a_literal_written_in_another_type_than_the_checker_gives_is_a_problem() {
        let text = "module m\npub fn f(a: u16) -> u32 = a + 3_u8 * ~0\n".to_string();
        let start = text.find("~0").unwrap_or(0);
        let module = mente_sema::check_program(&text).ok();
        let Some(module) = module else {
            panic!("the program checks");
        };
        let written = |at: Range<usize>, t: &str| Program {
            seed: 7,
            mode: Mode::Plain,
            functions: Vec::new(),
            text: text.clone(),
            bits: vec![(at, IntT::named(t).unwrap_or(INTS[0]))],
            relating: Vec::new(),
        };
        assert_eq!(
            literals_as_written(&written(start..start + 2, "u8"), &module),
            ["seed 7: `~0` at 2:38 was written in u8, and the checker gives its literals u16"]
        );
        assert_eq!(
            literals_as_written(&written(start..start + 2, "u16"), &module),
            Vec::<String>::new()
        );
        assert_eq!(
            literals_as_written(&written(start..start + 1, "u16"), &module),
            ["seed 7: `~` at byte 46 was written in u16, and no expression of the checked program spans it"]
        );
    }

    /// `checked` holds every program it gives to the bound on a function's size: under a bound
    /// one below the largest function of seed 0, that function is the problem, and under the
    /// largest's own size, nothing is. Generator code is compiled for tests alone, so cargo-mutants
    /// lists no mutant of it, and only a test that drives the gate sees it removed.
    #[test]
    fn test_checked_holds_every_program_to_the_bound_of_a_functions_size() {
        // `checked` hands in the bound, whose value its derivation pins at compile time.
        assert_eq!(checked(0).bound, MAX_FUNCTION_NODES);
        assert_eq!(checked_within(0, 7).bound, 7);
        let (size, name) = checked(0).largest;
        assert!(size > 1, "{} holds {}", name, size);
        let c = checked_within(0, size - 1);
        let problem = format!(
            "{} holds {} expressions and statements, above the {} a generated function may hold: its text multiplies",
            name.replacen(" `", ": `", 1),
            size,
            size - 1
        );
        assert!(c.problems.contains(&problem), "{:?}", c.problems);
        assert_eq!(c.largest, (size, name));
        let c = checked_within(0, size);
        assert!(
            !c.problems.iter().any(|p| p.contains("its text multiplies")),
            "{:?}",
            c.problems
        );
    }

    /// A function of more expressions and statements than its bound is a problem, named with its
    /// size (`too_large`), and the largest is reported whatever its size: `f` holds the name `a`,
    /// the literal `1`, their sum and the `return`, four, and `g` one, its literal.
    #[test]
    fn test_a_function_past_the_bound_of_its_size_is_a_problem() {
        let text = "module m\npub fn f(a: u8) -> u16 {\n  return a + 1\n}\npub fn g() -> u8 = 0\n";
        let program = Program {
            seed: 9,
            mode: Mode::Plain,
            functions: Vec::new(),
            text: text.to_string(),
            bits: Vec::new(),
            relating: Vec::new(),
        };
        let (over, largest) = too_large(&program, 3);
        assert_eq!(
            over,
            ["seed 9: `f` holds 4 expressions and statements, above the 3 a generated function may hold: its text multiplies"]
        );
        assert_eq!(largest, (4, "seed 9 `f`".to_string()));
        assert_eq!(too_large(&program, 4).0, Vec::<String>::new());
    }

    /// A generated program keeps where each bit operation of literals alone lies and the type it
    /// was written in (`Program::bits`), read from the marks its functions' texts are stripped of
    /// (`unmarked`), and holds none of them: the span is the operation's text, its parentheses
    /// outside it, as the parser's span is.
    #[test]
    fn test_a_program_keeps_where_it_writes_literals_alone() {
        let marked = format!("x + ({}u8{}~3 & 1{}) * 2", MARK_OPEN, MARK_TYPE, MARK_CLOSE);
        let (text, spans) = unmarked(&marked);
        assert_eq!(text, "x + (~3 & 1) * 2");
        assert_eq!(spans, [(5..11, "u8".to_string())]);
        let mut written = 0;
        for seed in 0..40 {
            let p = program(seed);
            assert!(
                !p.text.contains([MARK_OPEN, MARK_TYPE, MARK_CLOSE]),
                "seed {}",
                seed
            );
            for (at, _) in &p.bits {
                let t = p.text.get(at.clone()).unwrap_or("");
                assert!(
                    t.starts_with('~') || t.contains(['&', '|', '^', '<']),
                    "seed {}: {:?}",
                    seed,
                    t
                );
                written += 1;
            }
        }
        assert!(written > 0);
    }

    /// A bit operation of literals alone takes the type of the whole arithmetic expression around
    /// it (`core-calculus.md`, item 5), not that of the operand it was written beside: in
    /// `a + 3_u8 * ~0` with `a: u16`, `~0` works in `u16`, and a run of `a = 0` gives 196605, where
    /// the generator, which wrote it as a `u8`'s, believed 765. The generator keeps the type it
    /// wrote such literals in (`G::lit`) and refuses the operation where the operands joined give
    /// them another (`Gen::joined_lit`), as the checker would refuse one with `E0212` or
    /// `E0222`, or run it otherwise; a comparison and a value that joins others are held by the
    /// checker's rule there, which gives the other values' type only to literals alone (root
    /// cause 8 of the nightly triage of 2026-11-21, issue 211).
    #[test]
    fn test_literal_bits_take_the_type_of_their_whole_expression() {
        let mut g = Gen::new(1, Mode::Plain);
        let typed = |t: IntT, e: E| G {
            lit: None,
            e,
            cls: Cls::One(t),
            r: t.range(),
            k: None,
        };
        let u8_ = INTS[0];
        let u16_ = IntT::named("u16").unwrap_or(u8_);
        let bits = g.literal_bits(u8_);
        assert_eq!(bits.lit, Some(u8_));
        // Beside a `u8` alone, it works in `u8` as written.
        let three = typed(u8_, E::Lit("3_u8".into()));
        let product = Gen::combined(Op::Mul, three, bits);
        assert_eq!(product.as_ref().map(|p| p.lit), Some(Some(u8_)));
        // Beside a `u16` around it, it would work in `u16`: refused.
        let wider = product.and_then(|p| Gen::combined(Op::Add, typed(u16_, E::name("a")), p));
        assert!(wider.is_none(), "{:?}", wider.map(|w| w.e));
        // Two written in two types never meet.
        assert_eq!(Gen::joined_lit(Cls::One(u8_), Some(u8_), Some(u16_)), None);
        // A whole value of literals alone takes `i64`; joined, it takes the type of the values
        // beside it, which the generator does not know, so it holds none of a type of its own.
        let alone = g.literal_bits(I64);
        assert!(Gen::closed(&alone, false));
        assert!(!Gen::closed(&alone, true));
        assert!(!Gen::closed(&g.literal_bits(u8_), false));
        // A value with operands of a type keeps its own wherever it stands.
        let open = G {
            lit: Some(u8_),
            ..typed(u8_, E::name("a"))
        };
        assert!(Gen::closed(&open, false));
        assert!(Gen::closed(&open, true));
        assert!(!Gen::closed(
            &G {
                lit: Some(u16_),
                ..typed(u8_, E::name("a"))
            },
            true
        ));
        // Compared, literals alone take the other side's type, `i64` beside literals alone, and
        // a side with operands of a type keeps its own.
        let bits = g.literal_bits(u8_);
        let plain = G {
            cls: Cls::Lit,
            ..typed(u8_, E::Lit("5".into()))
        };
        assert!(Gen::compared_as_written(&bits, &typed(u8_, E::name("b"))));
        assert!(!Gen::compared_as_written(&bits, &typed(u16_, E::name("b"))));
        assert!(!Gen::compared_as_written(&bits, &plain));
        assert!(Gen::compared_as_written(&alone, &plain));
        assert!(Gen::compared_as_written(&open, &typed(u16_, E::name("b"))));
    }

    /// A run is held to its bars, whatever its size: the functions it generates again for an
    /// `E0508` for each hundred functions written, and past the harnesses' allowance and past the
    /// variables Tier 1 relates for each ten thousand, and the claims of each hundred that no call
    /// reached. Each is reported with its count, the bars' shares are the figures of their
    /// derivations, and the summary names every claim never reached.
    #[test]
    fn test_a_run_is_held_to_the_bars_of_its_claims() {
        let claim_of = |operation: &str, reached: usize| AlwaysTraps {
            function: "f1".into(),
            operation: operation.into(),
            line: 7,
            col: 3,
            message: "Tier 1 proves the value is at least 300 here".into(),
            seen: true,
            calls: 424,
            reached,
            nearest: None,
            furthest: "it returns".into(),
        };
        let claim = |reached: usize| claim_of("narrowing", reached);
        let claims = |reached: usize, unreached: usize| -> Vec<(u64, AlwaysTraps)> {
            (0..reached)
                .map(|k| (k as u64, claim(1)))
                .chain((0..unreached).map(|k| (k as u64, claim(0))))
                .collect()
        };
        // Of 300 functions written, 200 of them the programs' own and 100 routed, the bar's
        // share and the few may be generated again for an `E0508`, of either kind, and no more.
        let written = Regenerated {
            own: 200,
            routed: 100,
            ..Regenerated::default()
        };
        // 4 in a hundred of 300 functions, 12, and the 6 any run may have.
        let most = 18;
        let again = |own_traps: usize, routed_traps: usize| Regenerated {
            own_traps,
            routed_traps,
            ..written
        };
        let none: [(u64, AlwaysTraps); 0] = [];
        assert_eq!(
            beyond_the_bars(&again(most, 0), &none),
            Vec::<String>::new()
        );
        assert_eq!(
            beyond_the_bars(&again(1, most - 1), &none),
            Vec::<String>::new()
        );
        assert_eq!(
            beyond_the_bars(&again(1, most), &none),
            ["19 functions were generated again for a narrowing that always traps, above the 18 \
              that 300 functions written may have: the generator writes more of them than it did"]
        );
        // The operations Tier 1 refuses have a bar of their own, of the functions written: 11 in
        // a hundred of 300, 33, and the 6.
        let refused = |operations: usize| Regenerated {
            operations,
            ..written
        };
        assert_eq!(beyond_the_bars(&refused(39), &none), Vec::<String>::new());
        assert_eq!(
            beyond_the_bars(&refused(40), &none),
            ["40 functions were generated again for an operation that always traps, above the 39 \
              that 300 functions written may have: the generator writes more of them than it did"]
        );
        // What is generated again for another reason is no `E0508`'s, and has bars of its own
        // in ten thousand functions written: of 300, none past the allowance and none past the
        // variables Tier 1 relates, with the 6 any run may have.
        let others = Regenerated {
            deep: 6,
            wide: 6,
            ..again(most, 0)
        };
        assert_eq!(beyond_the_bars(&others, &none), Vec::<String>::new());
        let past = |deep: usize, wide: usize| Regenerated {
            own: 20_000,
            routed: 10_000,
            deep,
            wide,
            ..Regenerated::default()
        };
        // Of 30,000, none and 3 past them, and the 6.
        assert_eq!(beyond_the_bars(&past(6, 9), &none), Vec::<String>::new());
        assert_eq!(
            beyond_the_bars(&past(7, 10), &none),
            [
                "7 functions were generated again past the harnesses' allowance, above the 6 \
                 that 30000 functions written may have: the generator writes more of them than it \
                 did",
                "10 functions were generated again past the variables Tier 1 relates, above the 9 \
                 that 30000 functions written may have: the generator writes more of them than it \
                 did"
            ]
        );
        // A run of few functions may have the few, and no more than its share with them: of 9,
        // none and the 6.
        let few = 6;
        let nine = |own_traps: usize| Regenerated {
            own: 9,
            own_traps,
            ..Regenerated::default()
        };
        assert_eq!(beyond_the_bars(&nine(few), &none), Vec::<String>::new());
        assert_eq!(beyond_the_bars(&nine(few + 1), &none).len(), 1);
        // Of a hundred claims, the bar's share and the few may be unreached.
        let allowed = MAX_UNREACHED_PER_HUNDRED + UNREACHED_ROOM;
        assert_eq!(
            beyond_the_bars(&written, &claims(100 - allowed, allowed)),
            Vec::<String>::new()
        );
        assert_eq!(
            beyond_the_bars(&written, &claims(100 - allowed - 1, allowed + 1)),
            [format!(
                "{} of 100 claims that a narrowing always traps were never reached by a run, \
                 above the {} that may be: they are not checked",
                allowed + 1,
                allowed
            )]
        );
        // An operation's claims have a bar of their own, and count nowhere in a narrowing's.
        let allowed_operations = MAX_UNREACHED_OPERATIONS_PER_HUNDRED + UNREACHED_ROOM;
        let operations = |reached: usize, unreached: usize| -> Vec<(u64, AlwaysTraps)> {
            (0..reached)
                .map(|k| (k as u64, claim_of("index", 1)))
                .chain((0..unreached).map(|k| (k as u64, claim_of("division", 0))))
                .collect()
        };
        let mixed = |reached: usize, unreached: usize| -> Vec<(u64, AlwaysTraps)> {
            let mut all = claims(100 - allowed, allowed);
            all.extend(operations(reached, unreached));
            all
        };
        assert_eq!(
            beyond_the_bars(
                &written,
                &mixed(100 - allowed_operations, allowed_operations)
            ),
            Vec::<String>::new()
        );
        assert_eq!(
            beyond_the_bars(
                &written,
                &mixed(100 - allowed_operations - 1, allowed_operations + 1)
            ),
            [format!(
                "{} of 100 claims that an operation always traps were never reached by a run, \
                 above the {} that may be: they are not checked",
                allowed_operations + 1,
                allowed_operations
            )]
        );
        // A narrowing's claims are held to theirs, however many of an operation's a run reaches.
        let mut over = claims(100 - allowed - 1, allowed + 1);
        over.extend(operations(1000, 0));
        assert_eq!(beyond_the_bars(&written, &over).len(), 1);
        // A few claims may all be unreached, and no more than the few.
        assert_eq!(
            beyond_the_bars(&nine(0), &claims(0, UNREACHED_ROOM)),
            Vec::<String>::new()
        );
        assert_eq!(
            beyond_the_bars(&nine(0), &claims(0, 3 * UNREACHED_ROOM)).len(),
            1
        );
        // The bars leave a run that reaches no claim at all no room.
        const {
            assert!(
                MAX_UNREACHED_PER_HUNDRED < 100
                    && MAX_UNREACHED_OPERATIONS_PER_HUNDRED < 100
                    && MAX_REGENERATED_PER_HUNDRED < 100
                    && MAX_OPERATIONS_PER_HUNDRED < 100
            )
        };
        let summed = Regenerated {
            own: 40,
            routed: 9,
            own_traps: 3,
            routed_traps: 1,
            operations: 2,
            deep: 2,
            wide: 1,
        };
        let mut summarised = claims(2, 1);
        summarised.push((0, claim_of("shift", 1)));
        assert_eq!(
            claims_summary(&summed, &summarised),
            "49 functions written, 40 of the programs' own and 9 routed; generated again for a \
             narrowing Tier 1 proved always traps (E0508) 3 times of the own, 7.5 in a hundred, \
             and 1 of the routed, 11.1 in a hundred; for an operation that always traps 2 times, \
             4.1 in a hundred; past the harnesses' allowance 2 times, 408.2 in ten thousand, past \
             the variables Tier 1 relates 1, 204.1 in ten thousand: 4 claims, 3 of them seen to \
             hold in a run, 1 never reached; 3 of a narrowing, 1 of them never reached, and 1 of an \
             operation, 0 of them never reached\nnever reached: seed 0 `f1` 7:3, where the \
             furthest of 424 calls ends: it returns\n  Tier 1 proves the value is at least 300 \
             here"
        );
        assert_eq!(per_hundred(0, 0), "0.0");
        assert_eq!(
            (per_hundred(71, 2666), per_hundred(69, 2666)),
            ("2.7".into(), "2.6".into())
        );
        let mut twice = summed;
        twice += summed;
        assert_eq!((twice.written(), twice.traps(), twice.total()), (98, 8, 18));
    }

    /// A parameter of `u32`, and a signature of such parameters, for the tests of the guards a
    /// call's arguments need.
    fn u32_param(name: &str, is_mut: bool, refine: Option<Refine>) -> Param {
        Param {
            name: name.into(),
            is_mut,
            ty: Ty::Int(INTS[2]),
            refine,
        }
    }

    fn u32_sig(name: &str, params: Vec<Param>, ret: Option<Ty>) -> Sig {
        Sig {
            name: name.into(),
            params,
            ret,
            ret_range: None,
            requires: Vec::new(),
            cost: 0,
        }
    }

    fn two_to_79() -> Refine {
        Refine {
            lo: Bnd::Lit(Num::small(2)),
            hi: Bnd::Lit(Num::small(79)),
            inclusive: true,
        }
    }

    /// The arguments of a call are generated in the order they are evaluated, a `mut` place's
    /// path at its own position (`core-calculus.md`, item 10), so a `guard` a call in that path
    /// needs states nothing of what an argument before it changed. In `f(bump(mut j), mut
    /// v[h(mut w, j) % 2])`, `h`'s refined `b` reads `j` after `bump` changed it, and Tier 1
    /// refuses a `guard` of `j` before the statement (`E0502`): each call `f` the generator
    /// writes here, with its guards, Tier 1 accepts.
    #[test]
    fn test_a_guard_a_place_needs_states_nothing_an_argument_before_it_changed() {
        let ret = Some(Ty::Int(INTS[2]));
        let bump = u32_sig("bump", vec![u32_param("a", true, None)], ret.clone());
        let h = u32_sig(
            "h",
            vec![
                u32_param("w", true, None),
                u32_param("b", false, Some(two_to_79())),
            ],
            ret,
        );
        let f = u32_sig(
            "f",
            vec![u32_param("a", false, None), u32_param("b", true, None)],
            None,
        );
        let mut indexed = 0;
        for seed in 0..30_000 {
            let mut g = Gen::new(seed, Mode::Refined);
            g.sigs = vec![bump.clone(), h.clone(), f.clone()];
            g.scopes = vec![Vec::new()];
            for name in ["j", "w"] {
                g.declare(name.into(), Ty::Int(INTS[2]), Kind::Var, None);
            }
            g.declare(
                "v".into(),
                Ty::Array(2, Box::new(Ty::Int(INTS[2]))),
                Kind::Var,
                None,
            );
            let Some(call) = g.arguments(&f, false, 0) else {
                continue;
            };
            let call = call.text();
            // Only a call of `h` needs a `guard` Tier 1 may refuse.
            if !call.contains("h(") {
                continue;
            }
            indexed += usize::from(call.contains("mut v[h("));
            let guards: String = g
                .pending
                .iter()
                .map(|c| format!("  guard {} else {{\n    return 0\n  }}\n", c.text()))
                .collect();
            let text = format!(
                "module probe\n\
                 fn bump(mut a: u32) -> u32 {{\n  a = 0\n  0\n}}\n\
                 fn h(mut w: u32, b: u32[2..=79]) -> u32 {{\n  w = b\n  0\n}}\n\
                 fn f(a: u32, mut b: u32) {{\n  b = a\n}}\n\
                 pub fn g(j0: u32, w0: u32) -> u32 {{\n  var j: u32 = j0\n  var w: u32 = w0\n  \
                 var v: [2]u32 = [j0, w0]\n{}  {}\n  w = j\n  j = w\n  v[0] = w\n  j ^ w ^ v[0] ^ v[1]\n}}\n",
                guards, call
            );
            // Every diagnostic fails the test but `E0508`, an index this probe writes outside
            // the array apart from any `guard` (`v[2]`, as on main), which is not the class
            // this test holds.
            let found: Vec<_> = mente_sema::check_program(&text)
                .err()
                .unwrap_or_default()
                .into_iter()
                .filter(|d| d.code != "E0508")
                .collect();
            assert!(
                found.is_empty(),
                "seed {}:\n{}\n{}",
                seed,
                text,
                found
                    .iter()
                    .map(|d| format!("{}: {}", d.code, d.message))
                    .collect::<Vec<_>>()
                    .join("\n")
            );
        }
        assert!(
            indexed > 300,
            "a place indexed by a call in {} seeds",
            indexed
        );
    }

    /// A refined argument is read where it is evaluated, before a later argument's call passes
    /// the same binding `mut` (`core-calculus.md`, items 10 and 12): the `guard` before the
    /// statement states the value it reads, so the generator writes `outer(x, inner(mut x))`,
    /// whose check Tier 1 erases, as often as `outer(x, inner(mut y))`.
    #[test]
    fn test_a_guard_holds_an_argument_read_before_a_later_call_changes_it() {
        let outer = u32_sig(
            "outer",
            vec![
                u32_param("a", false, Some(two_to_79())),
                u32_param("b", false, None),
            ],
            None,
        );
        let inner = u32_sig(
            "inner",
            vec![u32_param("a", true, None)],
            Some(Ty::Int(INTS[2])),
        );
        let (mut same, mut other) = (0, 0);
        for seed in 0..5000 {
            let mut g = Gen::new(seed, Mode::Refined);
            g.sigs = vec![inner.clone()];
            g.scopes = vec![Vec::new()];
            for name in ["x", "y"] {
                g.declare(name.into(), Ty::Int(INTS[2]), Kind::Var, None);
            }
            let Some(call) = g.arguments(&outer, false, 0) else {
                continue;
            };
            let call = call.text();
            same += usize::from(call == "outer(x, inner(mut x))");
            other += usize::from(call == "outer(x, inner(mut y))");
        }
        assert!(
            same > 50 && same * 3 > other * 2,
            "outer(x, inner(mut x)) in {} seeds, outer(x, inner(mut y)) in {}",
            same,
            other
        );
    }

    /// What a `guard` before a statement told of a binding holds past the statement only where
    /// the statement leaves the binding as it was: after `needs(x)` and `changes(mut x)`, the
    /// generator knows nothing of `x`.
    #[test]
    fn test_a_guard_teaches_nothing_of_a_binding_its_statement_changes() {
        let needs = u32_sig(
            "needs",
            vec![u32_param("a", false, Some(two_to_79()))],
            None,
        );
        let changes = u32_sig("changes", vec![u32_param("a", true, None)], None);
        let mut guarded = 0;
        for seed in 0..400 {
            let mut g = Gen::new(seed, Mode::Refined);
            g.scopes = vec![Vec::new()];
            let x = g.declare("x".into(), Ty::Int(INTS[2]), Kind::Var, None);
            g.arguments(&needs, false, 0).expect("a call");
            guarded += usize::from(!g.pending.is_empty());
            g.arguments(&changes, false, 0).expect("a call");
            g.flush();
            assert_eq!(g.binds[x].known, None, "seed {}", seed);
        }
        assert!(guarded > 100, "x guarded in {} seeds", guarded);
    }

    /// Every route that hoists a `guard` before a statement states nothing of a binding a call
    /// evaluated earlier in it changes, and each one guards that binding where no call changed
    /// it: a call's refined argument and its `requires`, a value a refinement needs, a bound
    /// guarded into place, a divisor guarded positive, a narrowing and a refined initializer.
    #[test]
    fn test_no_route_hoists_a_guard_of_what_an_earlier_call_changed() {
        let x = ["x".to_string()];
        // A route by its name, and a call of it on a generator.
        type Route = (&'static str, fn(&mut Gen));
        let routes: [Route; 7] = [
            ("refinement", |g| {
                let needs = u32_sig(
                    "needs",
                    vec![u32_param("a", false, Some(two_to_79()))],
                    None,
                );
                let _ = g.arguments(&needs, false, 0);
            }),
            ("requires", |g| {
                let mut needs = u32_sig("needs", vec![u32_param("a", false, None)], None);
                needs.requires = vec![Req::Bound(0, Op::Le, Num::small(50))];
                let _ = g.arguments(&needs, false, 0);
            }),
            ("refined value", |g| {
                g.refined_value(R {
                    lo: Num::small(2),
                    hi: Num::small(79),
                });
            }),
            ("bound", |g| {
                let _ = g.bound_guard(&E::name("x"), INTS[2].range(), 79);
            }),
            ("divisor", |g| {
                let b = G {
                    e: E::name("x"),
                    cls: Cls::One(INTS[2]),
                    r: INTS[2].range(),
                    k: None,
                    lit: None,
                };
                g.divisor(b, false);
            }),
            ("narrowing", |g| {
                g.guarded_narrowing(INTS[2]);
            }),
            ("initializer", |g| {
                g.refined_init(INTS[2]);
            }),
        ];
        let changes = u32_sig("changes", vec![u32_param("a", true, None)], None);
        for (route, call) in routes {
            let mut before = 0;
            for seed in 0..400 {
                let mut g = Gen::new(seed, Mode::Refined);
                g.scopes = vec![Vec::new()];
                g.declare("x".into(), Ty::Int(INTS[2]), Kind::Var, None);
                let m = g.mark();
                call(&mut g);
                before += usize::from(g.pending.iter().any(|c| Gen::reads_any(c, &x)));
                g.restore(m);
                g.arguments(&changes, false, 0).expect("a call");
                call(&mut g);
                let stale: Vec<String> = g
                    .pending
                    .iter()
                    .filter(|c| Gen::reads_any(c, &x))
                    .map(E::text)
                    .collect();
                assert!(
                    stale.is_empty(),
                    "{} at seed {}: guard {}",
                    route,
                    seed,
                    stale.join(", ")
                );
            }
            assert!(before > 50, "{}: x guarded in {} seeds", route, before);
        }
    }

    /// `Hoisted` keeps a statement's conditions and what it changes in the order they are
    /// generated: a mark restores both, a block's statements start with nothing changed and
    /// hand the statement back what it had, a condition at a point is refused only over what
    /// was changed before it, and a flush gives the conditions and the names changed and
    /// starts the next statement empty.
    #[test]
    fn test_hoisted_keeps_a_statement_in_the_order_it_runs() {
        let mut g = Gen::new(0, Mode::Refined);
        g.scopes = vec![Vec::new()];
        let x = g.declare("x".into(), Ty::Int(INTS[2]), Kind::Var, None);
        let y = g.declare("y".into(), Ty::Int(INTS[2]), Kind::Var, None);
        let (ex, ey) = (E::name("x"), E::name("y"));
        let mut h = Hoisted::new();
        let start = h.now();
        h.own(ex.clone());
        h.change(x);
        assert_eq!(h.changed(), &[x]);
        let m = h.mark();
        assert!(!h.state(ex.clone(), &g.binds));
        assert!(h.state_at(ex.clone(), &[(&ex, start)], &g.binds));
        assert!(!h.state_at(ex.clone(), &[(&ey, start), (&ex, h.now())], &g.binds));
        // A condition that reads a binding none of its operands reads is refused.
        assert!(!h.state_at(ey.clone(), &[(&ex, start)], &g.binds));
        h.change(y);
        assert!(!h.state(ey.clone(), &g.binds));
        assert_eq!(h.len(), 2);
        h.restore(m);
        assert_eq!((h.len(), h.changed()), (1, &[x][..]));
        let outer = h.enter();
        assert!(h.changed().is_empty());
        assert!(h.state(ex.clone(), &g.binds));
        h.leave(outer);
        assert_eq!(h.changed(), &[x]);
        let (conds, names) = h.flush(&g.binds);
        assert_eq!(conds.iter().map(E::text).collect::<Vec<_>>(), ["x", "x"]);
        assert_eq!(names, ["x"]);
        assert_eq!((h.len(), h.changed().len()), (0, 0));
        assert_eq!(h.mark(), (0, 0));
    }

    /// An assignment changes its place once its value is evaluated, so what a `guard` its value
    /// needs told of the place holds no more after it: `x = 100`, after a value's `guard` held
    /// `x` within 2 to 79, leaves `x` known to be 100, and the statement reachable.
    #[test]
    fn test_an_assignment_keeps_what_it_assigns_past_the_guards_of_its_value() {
        let mut g = Gen::new(0, Mode::Refined);
        g.scopes = vec![Vec::new()];
        let x = g.declare("x".into(), Ty::Int(INTS[2]), Kind::Var, None);
        let guard = E::bin(
            Op::And,
            E::bin(Op::Ge, E::name("x"), E::Lit("2".into())),
            E::bin(Op::Le, E::name("x"), E::Lit("79".into())),
        );
        assert!(g.state(guard));
        let out = g.assign(
            x,
            E::name("x"),
            &Ty::Int(INTS[2]),
            "=",
            E::Lit("100".into()),
        );
        assert_eq!(out.len(), 2);
        assert_eq!(g.binds[x].known, Some(R::point(Num::small(100))));
        assert!(!g.doomed);
    }

    /// A remainder is written into a small refined range only where Tier 1 proves it there: each
    /// one the generator writes checks, and none is of an `i128` declared to lie wholly near the
    /// end of its type, whose sign Tier 1 does not know. A `guard` leaves the sign known.
    #[test]
    fn test_a_remainder_is_written_only_where_tier_1_proves_it() {
        let (i128, u128) = (INTS[10], INTS[4]);
        let top = i128.max();
        let below = |n: i64| top.add(Num::small(-n)).unwrap();
        let from = |lo: Num, t: IntT| R { lo, hi: t.max() };
        for (t, declared, guarded, written) in [
            (i128, from(top, i128), None, false),
            (i128, from(below(1), i128), None, false),
            (i128, from(Num::small(5), i128), None, true),
            (i128, from(Num::ZERO, i128), Some(below(9)), true),
            (i128, from(Num::ZERO, i128), Some(Num::small(9)), true),
            (u128, from(top, u128), None, true),
            (u128, from(u128.max(), u128), None, true),
        ] {
            let mut g = Gen::new(0, Mode::Refined);
            g.scopes = vec![Vec::new()];
            g.declare("x".into(), Ty::Int(t), Kind::Param, Some(declared));
            let guard = guarded.map(|n| E::bin(Op::Ge, E::name("x"), E::num(n)));
            let rest = g.proven_rest(2).map(|(e, _)| e.text());
            assert_eq!(rest.is_some(), written, "{:?} {:?}", declared, guarded);
            let src = format!(
                "module m\npub fn f(x: {}[{}..={}]) -> u8 {{\n{}  val y: u8[0..2] = {}\n  y\n}}\n",
                t.name,
                declared.lo,
                declared.hi,
                guard.map_or(String::new(), |c| format!(
                    "  guard {} else {{ return 0 }}\n",
                    c.text()
                )),
                rest.unwrap_or("x % 2".into())
            );
            assert_eq!(mente_sema::check_source(&src).is_ok(), written, "{}", src);
        }
    }
}
