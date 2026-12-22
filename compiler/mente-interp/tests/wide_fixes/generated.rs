//! Generated programs around an operation `E0222` refuses: every chain of its fixes, followed
//! until the program checks, gives what the first program means.
//!
//! That meaning is worked out here, from the generator's own tree and never from the source, by
//! the text of `core-calculus.md`: exact arithmetic and its checks at the operator (item 4), the
//! types literals take (item 5), `mut` arguments (item 7) and the order of evaluation (item 10).
//! It reads nothing of the checker's or the interpreter's, and is itself held to the interpreter
//! by each generated program that checks as it is written. An operation on an `i128` and a `u128`,
//! which item 4 gives no meaning, is taken as exact: a fix may choose either type to check it.
//!
//! The lists of [`super`] hold the shapes a person thought of. Twice a review found one that
//! nobody had, by programs such as these.

use mente_sema::check_program_without_proofs;
use mente_syntax::diagnostics::apply_fix;

use super::{compare, declared, follow, Check, AT_THE_OPERATOR};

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
    /// An array literal of two, indexed by a literal.
    Pick(Box<[E; 2]>, usize),
    Add(Box<[E; 2]>),
    Low(Box<E>),
    Bump(usize),
}

#[derive(Clone, Debug)]
enum Arm {
    Value(E),
    Return(u128),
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
}

struct Program {
    /// Whether `i` and `a` are refined to `-9..=9`, which changes the fixes offered.
    refined: bool,
    result: T,
    first: Option<S>,
    last: E,
    /// Whether `last` is written after `return`.
    returns: bool,
}

fn operand(e: &E, bare_from: u8) -> String {
    let bare = match e {
        E::Lit(_) | E::Name(_) | E::Add(_) | E::Low(_) | E::Bump(_) | E::Pick(..) => true,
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
            arm(&arms[0]),
            arm(&arms[1]),
            arm(&arms[2])
        ),
        E::Pick(of, at) => format!("[{}, {}][{at}]", text(&of[0]), text(&of[1])),
        E::Add(of) => format!("add({}, {})", text(&of[0]), text(&of[1])),
        E::Low(e) => format!("low({})", text(e)),
        E::Bump(n) => format!("bump{}(mut {})", NAMES[*n].1.bits, NAMES[*n].0),
    }
}

fn arm(a: &Arm) -> String {
    match a {
        Arm::Value(e) => text(e),
        Arm::Return(v) => format!("return {v}"),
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
        let of = if self.refined { "[-9..=9]" } else { "" };
        let mut head = format!(
            "{HELPERS}pub fn f(c: bool, k: u8, x: u64, y: u64, i: i64{of}, v: i8, a: i128{of}, b: u128) -> {}",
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
        };
        let all = format!("{first}  {last}");
        let mut locals = String::new();
        for (n, from) in LOCALS {
            let (name, t) = NAMES[n];
            let mut words = all.split(|c: char| !c.is_ascii_alphanumeric());
            if words.any(|w| w == name) {
                let assigned = matches!(&self.first, Some(S::Assign(to, ..)) if *to == n);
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
        E::Add(_) => Kind::one(U128),
        E::Low(_) => Kind::one(U64),
        E::Bump(_) => Kind::one(I128),
    }
}

/// An arm that leaves adds no type.
fn kind_of_arm(a: &Arm) -> Kind {
    match a {
        Arm::Value(e) => kind(e),
        Arm::Return(_) => LITERALS,
    }
}

/// One call of a program: its arguments, and its names' values now.
struct Run {
    flag: bool,
    k: usize,
    values: [Int; NAMES.len()],
    result: T,
}

impl Run {
    /// The value of an expression that starts at `e`: its literals take the type of its own
    /// operands, or, with none, that of `around`.
    fn start(&mut self, e: &E, around: Kind) -> Result<Int, Stop> {
        self.eval(e, kind(e).or(around))
    }

    /// The value of `e`, a part of an expression whose literals take the type of `whole`.
    fn eval(&mut self, e: &E, whole: Kind) -> Result<Int, Stop> {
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
                self.arm(taken, whole)
            }
            E::Match(arms) => {
                let whole = kind(e).or(whole);
                self.arm(&arms[self.k.min(2)], whole)
            }
            E::Pick(of, at) => {
                let own = kind(e);
                let mut built = Vec::new();
                for x in of.iter() {
                    let v = self.start(x, own.or(whole))?;
                    // Elements of one integer type are narrowed into it as they are built.
                    built.push(match own.holder() {
                        Some(t) if !own.mixed => t.narrow(v)?,
                        Some(_) | None => v,
                    });
                }
                Ok(built[*at])
            }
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

/// xorshift64.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from((self.0 >> 33) % n as u64).expect("below a usize")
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
        match self.below(8) {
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

    fn condition(&mut self) -> C {
        match self.below(6) {
            0 => C::Less(self.name(), self.beside()),
            _ => C::Flag,
        }
    }

    /// An arm beside the one that holds the operation refused.
    fn arm(&mut self) -> Arm {
        match self.below(10) {
            0 => Arm::Return(4),
            1..=3 => Arm::Value(bin(Op::Add, E::Name(self.of(&[B, A])), self.name())),
            _ => Arm::Value(self.beside()),
        }
    }

    /// `e` in one more place.
    fn around(&mut self, e: E) -> E {
        let value = |e| Box::new(Arm::Value(e));
        match self.below(16) {
            0..=3 => bin(self.of(&[Op::Add, Op::Sub]), e, self.beside()),
            4..=6 => bin(self.of(&[Op::Add, Op::Sub]), self.beside(), e),
            7 => bin(self.of(&[Op::Mul, Op::Div, Op::Rem]), e, self.beside()),
            8 | 9 => E::If(Box::new(self.condition()), value(e), Box::new(self.arm())),
            10 => E::If(Box::new(self.condition()), Box::new(self.arm()), value(e)),
            11 | 12 => E::Match(Box::new([
                self.arm(),
                Arm::Value(e),
                Arm::Value(self.beside()),
            ])),
            13 => {
                let at = self.below(2);
                let mut of = [e, self.beside()];
                if self.below(2) == 0 {
                    of.reverse();
                }
                E::Pick(Box::new(of), at)
            }
            14 => E::Neg(Box::new(e)),
            _ => match self.below(3) {
                0 => E::Low(Box::new(e)),
                1 => E::Add(Box::new([self.beside(), e])),
                _ => E::Add(Box::new([e, self.beside()])),
            },
        }
    }

    fn refused(&mut self) -> E {
        let mut e = self.core();
        for _ in 0..self.below(4) {
            e = self.around(e);
        }
        e
    }

    fn first(&mut self) -> Option<S> {
        match self.below(10) {
            0 => {
                let op = self.of(&[Op::Add, Op::Sub, Op::Mul, Op::Div]);
                Some(S::Assign(self.of(&[XM, AM, BM]), Some(op), self.refused()))
            }
            1 => Some(S::Assign(self.of(&[XM, AM, BM]), None, self.refused())),
            2 => Some(S::Bind(self.of(&[U128, I128]), self.refused())),
            3 => {
                let less = Box::new(C::Less(self.refused(), self.beside()));
                let flag = Box::new(C::Flag);
                Some(S::Guard(match self.below(4) {
                    0 => C::And(flag, less),
                    1 => C::Or(less, flag),
                    _ => *less,
                }))
            }
            _ => None,
        }
    }

    fn program(&mut self) -> Program {
        let first = self.first();
        // What a first statement writes is read after it.
        let last = match &first {
            Some(S::Assign(n, ..)) => bin(Op::Add, E::Name(*n), self.beside()),
            Some(S::Bind(..) | S::Guard(_)) => self.beside(),
            None => self.refused(),
        };
        Program {
            refined: self.below(3) == 0,
            result: self.of(&[U128, I128, I128, U64, I64]),
            first,
            last,
            returns: self.below(6) == 0,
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
];

fn values(&(flag, k, x, y, i, v, a, b): &Call, result: T) -> Run {
    let (x, a, b) = (Int::new(false, x.into()), Int::of(a), Int::new(false, b));
    let y = Int::new(false, y.into());
    Run {
        flag,
        k,
        values: [x, y, Int::of(i.into()), Int::of(v.into()), a, b, x, a, b],
        result,
    }
}

/// How many programs are generated, a quarter from each of [`SEEDS`].
const PROGRAMS: usize = 6_000;
const SEEDS: [u64; 4] = [0x9E37_79B9, 0x2545_F491, 0xD1B5_4A32, 0x85EB_CA6B];
/// Without Tier 1, which refuses a program it proves to trap, and which `E0222` keeps from running:
/// such a program runs here, and traps as its text says.
const CHECK: Check = check_program_without_proofs;
/// The least each kind of comparison is made, so that a change of the generator, or of the
/// checker, that leaves the test with nothing to compare fails it.
const LEAST_AS_WRITTEN: usize = 400;
const LEAST_FIXED: usize = 1_000;

#[test]
fn test_every_chain_of_fixes_of_e0222_keeps_what_a_generated_program_means() {
    let mut problems = Vec::new();
    let mut as_written = 0;
    let mut fixed = 0;
    for seed in SEEDS {
        let mut rng = Rng(seed);
        for _ in 0..PROGRAMS / SEEDS.len() {
            let program = rng.program();
            let src = program.source();
            let checked = CHECK(&src);
            let known = CALLS.iter().filter_map(|call| {
                let (c, k, x, y, i, v, a, b) = call;
                let want = values(call, program.result).outcome(&program)?;
                Some((format!("f({c}, {k}, {x}, {y}, {i}, {v}, {a}, {b})"), want))
            });
            let known: Vec<(String, String)> = match &checked {
                Ok(_) => known.collect(),
                Err(found) if found.iter().all(|d| d.code == "E0222") => known
                    .map(|(call, want)| (call, format!("{want}{AT_THE_OPERATOR}")))
                    .collect(),
                Err(_) => continue,
            };
            let calls: Vec<(&str, &str)> = known
                .iter()
                .map(|(call, want)| (call.as_str(), want.as_str()))
                .collect();
            match checked {
                Ok(module) => {
                    as_written += 1;
                    let as_it_is = (&module, src.as_str());
                    compare("as written", as_it_is, &Vec::new(), &calls, &mut problems);
                }
                Err(found) => {
                    for fix in found.iter().flat_map(|d| &d.fixes) {
                        let next = apply_fix(&src, fix).expect("edits that apply");
                        let bound = vec![declared(&fix.message)];
                        fixed += follow(CHECK, &src, &next, &bound, &calls, &mut problems);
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
    assert!(
        as_written >= LEAST_AS_WRITTEN && fixed >= LEAST_FIXED,
        "{as_written} programs compared as written, and {fixed} that fixes left"
    );
}
