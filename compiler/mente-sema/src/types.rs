//! The types of M1 (`spec/core-calculus.md`, items 2 to 5), and M2's structs and enums (items 13
//! and 14).
//!
//! An integer type is a range, and any integer value flows into any integer type, checked where
//! it is narrowed; so the type checker compares integer types only where the spec makes one
//! type matter: an unannotated binding, the operands of `&`, `|` and `^`, and a `mut` argument.
//! Refinements are Tier 1's to prove and are not part of a [`Ty`].

use mente_syntax::diagnostics::{Applicability, Diagnostic};
use mente_syntax::tree::{Bound, Tree, TypeId, TypeKind};

/// A standard integer type. `usize` is 64 bits wide and unsigned, and a type of its own.
///
/// Its width is private to this file: a reader outside it asks the method named for its
/// question (the amounts a shift takes, the bytes a value fills, the bits it is kept in, or
/// whether an operation is checked at its operator, [`Int::checked_at_operator`]), so that no
/// reader writes a copy of one of those facts from the width.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IntTy {
    pub name: &'static str,
    pub signed: bool,
    bits: u32,
}

/// The standard integer types, smallest range first, as a suggestion picks them.
pub const INT_TYPES: [IntTy; 11] = [
    int("u8", false, 8),
    int("i8", true, 8),
    int("u16", false, 16),
    int("i16", true, 16),
    int("u32", false, 32),
    int("i32", true, 32),
    int("u64", false, 64),
    int("usize", false, 64),
    int("i64", true, 64),
    int("u128", false, 128),
    int("i128", true, 128),
];

const fn int(name: &'static str, signed: bool, bits: u32) -> IntTy {
    IntTy { name, signed, bits }
}

/// `E0235` for the integer type `t` of `tree` when a literal bound of its refinement lies
/// below `i128` (`refinement-and-fixed-point.md`, item 1). Tier 1, the lowering and native code
/// keep a refinement's bounds exactly in `i128` or `u128`, and no literal lies above `u128`, so
/// only a negative one can lie beyond them. As a lower bound it bounds nothing the type does not,
/// and the fix, certain, writes the type's least value in its place; as an upper bound it leaves
/// the refinement no value, and no fix can say which was meant.
pub fn bound_beyond_128_bits(tree: &Tree, t: TypeId) -> Option<Diagnostic> {
    let node = tree.ty(t);
    let (name, r) = match &node.kind {
        TypeKind::Int {
            name,
            refinement: Some(r),
        } => (name, r),
        TypeKind::Int {
            refinement: None, ..
        }
        | TypeKind::Bool
        | TypeKind::Array { .. }
        | TypeKind::Named(_)
        | TypeKind::Enum(_)
        | TypeKind::Error => return None,
    };
    let beyond = |b: &Bound| match b {
        Bound::Int { negative, value } => *negative && *value > I128_LEAST_MAGNITUDE,
        Bound::Name(_) | Bound::Len(_) => false,
    };
    let text = |b: &Bound| match b {
        Bound::Int { negative, value } => format!("{}{}", if *negative { "-" } else { "" }, value),
        Bound::Name(n) => n.clone(),
        Bound::Len(n) => format!("{}.len", n),
    };
    let dots = if r.inclusive { "..=" } else { ".." };
    if beyond(&r.hi) {
        return Some(Diagnostic::error(
            "E0235",
            node.span,
            format!(
                "the bound `{}` lies below `i128`, where a refinement's bounds are kept, and below every value of `{}`, so `{}` holds no value; write the bound the values of `{}` should stay below",
                text(&r.hi),
                name,
                tree.render_type(t),
                name
            ),
        ));
    }
    if !beyond(&r.lo) {
        return None;
    }
    let message = format!(
        "the bound `{}` lies below `i128`, where a refinement's bounds are kept; every value of `{}` lies above it, so it bounds nothing `{}` does not",
        text(&r.lo),
        name,
        name
    );
    let d = Diagnostic::error("E0235", node.span, message);
    Some(match IntTy::named(name) {
        Some(ty) => {
            let least = if ty.signed {
                format!("-{}", ty.min_magnitude())
            } else {
                "0".to_string()
            };
            d.with_fix(
                Applicability::MachineApplicable,
                format!("write `{}`, the least value of `{}`", least, name),
                node.span,
                format!("{}[{}{}{}]", name, least, dots, text(&r.hi)),
            )
        }
        None => d,
    })
}

/// The magnitude of `i128::MIN`, the least bound a refinement keeps.
const I128_LEAST_MAGNITUDE: u128 = 1 << 127;

/// The type an expression of literals alone takes.
pub const I64: IntTy = int("i64", true, 64);
/// The type of `a.len`.
pub const USIZE: IntTy = int("usize", false, 64);

impl IntTy {
    pub fn named(name: &str) -> Option<IntTy> {
        INT_TYPES.iter().copied().find(|t| t.name == name)
    }

    /// The largest value of the type.
    pub fn max(self) -> u128 {
        match (self.signed, self.bits) {
            (false, 128) => u128::MAX,
            (false, bits) => (1 << bits) - 1,
            (true, bits) => (1 << (bits - 1)) - 1,
        }
    }

    /// The amounts a shift of a value of the type may take are 0 up to one below this
    /// (`core-calculus.md`, item 4).
    pub fn shift_amounts(self) -> u32 {
        self.bits
    }

    /// The width of the machine integer a value of the type is kept in, which the lowering
    /// gives its MIR type.
    pub fn machine_bits(self) -> u8 {
        self.bits as u8
    }

    /// The bytes a value of the type fills in memory.
    pub fn byte_size(self) -> u32 {
        self.bits / 8
    }

    /// The bits a value of the type is kept in, as a mask of the low bits of a `u128`.
    pub fn mask(self) -> u128 {
        u128::MAX >> (128 - self.bits)
    }

    /// The bit of that mask that holds the sign of a value of a signed type, in two's complement.
    pub fn sign_bit(self) -> u128 {
        1 << (self.bits - 1)
    }

    /// The magnitude of the smallest value of the type: 0, or 2^(N-1) for `iN`.
    pub fn min_magnitude(self) -> u128 {
        if self.signed {
            1 << (self.bits - 1)
        } else {
            0
        }
    }

    /// The range of the type, as a diagnostic writes it: "0 to 255", "-128 to 127".
    pub fn range_text(self) -> String {
        if self.signed {
            format!("-{} to {}", self.min_magnitude(), self.max())
        } else {
            format!("0 to {}", self.max())
        }
    }

    /// Whether every value of `other` is a value of `self`.
    pub fn holds(self, other: IntTy) -> bool {
        match (self.signed, other.signed) {
            (true, false) => self.bits > other.bits,
            (false, true) => false,
            _ => self.bits >= other.bits,
        }
    }
}

/// The smallest standard type that holds both, preferring either one itself.
pub fn smallest_holding(a: IntTy, b: IntTy) -> Option<IntTy> {
    if a.holds(b) {
        return Some(a);
    }
    if b.holds(a) {
        return Some(b);
    }
    INT_TYPES.iter().copied().find(|t| t.holds(a) && t.holds(b))
}

/// The integer type of an expression. Its representation is this module's alone: every other
/// reads it through the questions below, each defined once, so that no two readers can take an
/// expression of mixed types as two types (`check-identity`, the review of pull request 264).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Int(Repr);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Repr {
    /// Literals alone, without a suffix: the type of what they meet, or `i64`.
    Literal,
    /// Operands of one type.
    One(IntTy),
    /// Operands of different types, with the smallest standard type that holds them all, if
    /// there is one.
    Mixed(Option<IntTy>),
}

impl Int {
    /// Literals alone, without a suffix.
    pub const LITERAL: Int = Int(Repr::Literal);

    /// Operands of the one type `t`.
    pub const fn one(t: IntTy) -> Int {
        Int(Repr::One(t))
    }

    /// Operands of different types, which `holder` holds all, if any standard type does.
    pub const fn mixed(holder: Option<IntTy>) -> Int {
        Int(Repr::Mixed(holder))
    }

    /// Whether these are literals alone, of no type of their own.
    pub fn is_literal(self) -> bool {
        self.0 == Repr::Literal
    }

    /// The one type operands have of their own, where they all have it: none for literals
    /// alone or operands of different types, even where an operation on them is checked
    /// against a type. It answers what a value is kept in and whether it narrows where it
    /// lands; what an operation is checked against at its operator, and so what its value
    /// lies within, is [`Int::operand_type`] and [`Int::checked_at_operator`].
    pub fn type_of_its_own(self) -> Option<IntTy> {
        match self.0 {
            Repr::One(t) => Some(t),
            Repr::Literal | Repr::Mixed(_) => None,
        }
    }

    /// Whether this is one type of its own, and one of the 128-bit types: every value an
    /// expression of it gives lies within it, as no value is computed past its range without a
    /// check at its operator (`core-calculus.md`, item 4).
    pub fn is_one_128_bit_type(self) -> bool {
        self.type_of_its_own().is_some_and(|t| t.bits == 128)
    }

    /// Whether these are operands of different types.
    pub fn is_mixed(self) -> bool {
        match self.0 {
            Repr::Mixed(_) => true,
            Repr::Literal | Repr::One(_) => false,
        }
    }

    /// The type of an operation on operands of these types (item 5).
    pub fn join(self, other: Int) -> Int {
        match (self.0, other.0) {
            (Repr::Literal, _) => other,
            (_, Repr::Literal) => self,
            (Repr::One(a), Repr::One(b)) if a == b => self,
            (Repr::One(_) | Repr::Mixed(_), Repr::One(_) | Repr::Mixed(_)) => Int::mixed(
                self.holder()
                    .zip(other.holder())
                    .and_then(|(a, b)| smallest_holding(a, b)),
            ),
        }
    }

    /// The type an operation takes an operand of these types as (item 4): its one type, or the
    /// smallest standard type that holds them all, so that `y -= x + w` for a `u16` `x` and a
    /// `u128` `w` is an operation with a `u128` operand, checked against `u128`. Literals alone,
    /// and types no standard type holds together, give none. Tier 1 and the lowering to MIR
    /// both read it, so that a check Tier 1 records is the one MIR keeps or leaves out.
    pub fn operand_type(self) -> Option<IntTy> {
        match self.0 {
            Repr::One(t) | Repr::Mixed(Some(t)) => Some(t),
            Repr::Literal | Repr::Mixed(None) => None,
        }
    }

    /// The 128-bit type an operation on operands of the types `operands` is checked against at
    /// its operator, where it is one (item 4): the type it takes an operand as, where that is an
    /// `i128` or a `u128`, as for `x - w` with a `u16` `x` and a `u128` `w`. An operation of no
    /// such operand is computed exactly and narrowed where it lands, though only a 128-bit type
    /// holds its operands together, as `b * b + a` with a `u64` `b` and an `i8` `a`: so it is
    /// the operands' types that tell, and the operation's own type does not. The value of an
    /// operation checked so already lies within the type: the lowering makes the check by this,
    /// and Tier 1 proves nothing more of a `match` that reads it.
    pub fn checked_at_operator(operands: impl IntoIterator<Item = Int>) -> Option<IntTy> {
        operands
            .into_iter()
            .find_map(|i| i.operand_type().filter(|t| t.bits == 128))
    }

    /// The smallest standard type that holds these values, `i64` for literals alone; none for
    /// types no standard type holds together.
    pub fn holder(self) -> Option<IntTy> {
        match self.0 {
            Repr::Literal => Some(I64),
            Repr::One(t) => Some(t),
            Repr::Mixed(t) => t,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ty {
    Int(Int),
    Bool,
    Array(u128, Box<Ty>),
    /// A struct of the module, by its name: two structs are one type only when they are one
    /// declaration, and a module declares a name once.
    Struct(String),
    /// An enum of the module, by its name, likewise.
    Enum(String),
    /// What a statement produces, and a call of a function without a result type: no value.
    Unit,
    /// `todo`, `unreachable`, and what a diagnostic replaced: any type, so that one mistake is
    /// reported once.
    Any,
}

impl Ty {
    pub fn int(t: IntTy) -> Ty {
        Ty::Int(Int::one(t))
    }

    /// The integer types of an integer, and none of any other type: what an operand gives
    /// [`Int::checked_at_operator`]. The one reading of a type as an integer's: no reader
    /// writes its own match for it.
    pub fn as_int(&self) -> Option<Int> {
        match self {
            Ty::Int(i) => Some(*i),
            Ty::Bool | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit | Ty::Any => None,
        }
    }

    /// The integer type an operation takes a value of this type as ([`Int::operand_type`]),
    /// and none for a value of any other type.
    pub fn operand_type(&self) -> Option<IntTy> {
        self.as_int().and_then(Int::operand_type)
    }

    /// The type a type expression names, its refinement aside.
    pub fn of(tree: &Tree, t: TypeId) -> Ty {
        match &tree.ty(t).kind {
            TypeKind::Int { name, .. } => IntTy::named(name).map_or(Ty::Any, Ty::int),
            TypeKind::Bool => Ty::Bool,
            TypeKind::Array { len, elem } => Ty::Array(*len, Box::new(Ty::of(tree, *elem))),
            TypeKind::Named(name) => Ty::Struct(name.clone()),
            TypeKind::Enum(name) => Ty::Enum(name.clone()),
            TypeKind::Error => Ty::Any,
        }
    }

    /// The type both of two values have, for the branches of an `if` and the elements of an
    /// array literal; `None` when they have none.
    pub fn join(&self, other: &Ty) -> Option<Ty> {
        match (self, other) {
            (Ty::Any, t) | (t, Ty::Any) => Some(t.clone()),
            (Ty::Int(a), Ty::Int(b)) => Some(Ty::Int(a.join(*b))),
            (Ty::Array(n, a), Ty::Array(m, b)) if n == m => {
                a.join(b).map(|e| Ty::Array(*n, Box::new(e)))
            }
            (a, b) if a == b => Some(a.clone()),
            _ => None,
        }
    }

    /// Whether a value of type `value` may flow into a place of this type, narrowed where it
    /// enters (item 4).
    pub fn accepts(&self, value: &Ty) -> bool {
        match (self, value) {
            (Ty::Any, _) | (_, Ty::Any) => true,
            (Ty::Int(_), Ty::Int(_)) => true,
            (Ty::Array(n, a), Ty::Array(m, b)) => n == m && a.accepts(b),
            (a, b) => a == b,
        }
    }

    /// Whether a place of type `place` may be passed as `mut` to a parameter of this type:
    /// the call writes the parameter back into the place, so their types are the same, and
    /// the write-back never fails (`core-calculus.md`, item 7).
    pub fn same_as(&self, place: &Ty) -> bool {
        match (self, place) {
            (Ty::Any, _) | (_, Ty::Any) => true,
            (Ty::Array(n, a), Ty::Array(m, b)) => n == m && a.same_as(b),
            (a, b) => a == b,
        }
    }

    /// Whether no value of this type exists: no type, which a value that leaves has, or an
    /// array of at least one element of such a type (`core-calculus.md`, item 6). An array
    /// type of no element has one value, `[]`, whatever its element type.
    pub(crate) fn has_no_value(&self) -> bool {
        match self {
            Ty::Any => true,
            Ty::Array(n, elem) => *n > 0 && elem.has_no_value(),
            Ty::Int(_) | Ty::Bool | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit => false,
        }
    }

    /// The type an unannotated binding takes: literals alone become `i64`.
    pub fn settled(&self) -> Ty {
        match self {
            Ty::Int(Int(Repr::Literal)) => Ty::int(I64),
            Ty::Array(n, e) => Ty::Array(*n, Box::new(e.settled())),
            t @ (Ty::Int(Int(Repr::One(_) | Repr::Mixed(_)))
            | Ty::Bool
            | Ty::Struct(_)
            | Ty::Enum(_)
            | Ty::Unit
            | Ty::Any) => t.clone(),
        }
    }

    /// Whether this type mixes integer types, with the smallest standard type that holds
    /// them all, if there is one.
    pub fn mixed(&self) -> Option<Option<IntTy>> {
        match self {
            Ty::Int(Int(Repr::Mixed(t))) => Some(*t),
            Ty::Array(_, e) => e.mixed(),
            Ty::Int(Int(Repr::Literal | Repr::One(_)))
            | Ty::Bool
            | Ty::Struct(_)
            | Ty::Enum(_)
            | Ty::Unit
            | Ty::Any => None,
        }
    }

    /// The type with `holder` in place of its mixed integers, as a suggestion spells it.
    pub fn with_int(&self, holder: IntTy) -> Ty {
        match self {
            Ty::Int(_) => Ty::int(holder),
            Ty::Array(n, e) => Ty::Array(*n, Box::new(e.with_int(holder))),
            t @ (Ty::Bool | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit | Ty::Any) => t.clone(),
        }
    }

    /// How a diagnostic names the type: `` `u8` ``, `` `[4]u8` ``, "an integer", "no value".
    pub fn describe(&self) -> String {
        match self {
            Ty::Int(Int(Repr::One(_))) | Ty::Bool | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) => {
                format!("`{}`", self.spelling())
            }
            Ty::Int(_) => "an integer".to_string(),
            Ty::Unit => "no value".to_string(),
            Ty::Any => "any type".to_string(),
        }
    }

    /// The type as Mente writes it.
    pub fn spelling(&self) -> String {
        match self {
            Ty::Int(Int(Repr::One(t))) => t.name.to_string(),
            Ty::Int(_) => "integer".to_string(),
            Ty::Bool => "bool".to_string(),
            Ty::Array(n, e) => format!("[{}]{}", n, e.spelling()),
            Ty::Struct(name) | Ty::Enum(name) => name.clone(),
            Ty::Unit => "()".to_string(),
            Ty::Any => "_".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(name: &str) -> IntTy {
        IntTy::named(name).unwrap_or(I64)
    }

    #[test]
    fn test_integer_types_hold_the_ranges_of_their_names() {
        assert!(t("u16").holds(t("u8")));
        assert!(t("u8").holds(t("u8")));
        assert!(!t("u8").holds(t("u16")));
        assert!(t("i16").holds(t("u8")));
        assert!(!t("i8").holds(t("u8")));
        assert!(!t("u64").holds(t("i8")));
        assert!(t("usize").holds(t("u64")) && t("u64").holds(t("usize")));
        assert_eq!(IntTy::named("u7"), None);
    }

    #[test]
    fn test_integer_types_know_their_bounds() {
        assert_eq!(t("u8").max(), 255);
        assert_eq!(t("u16").max(), 65_535);
        assert_eq!(t("i8").max(), 127);
        assert_eq!(t("u128").max(), u128::MAX);
        assert_eq!(t("i128").max(), (1 << 127) - 1);
        assert_eq!(t("u64").min_magnitude(), 0);
        assert_eq!(t("i8").min_magnitude(), 128);
        assert_eq!(t("i128").min_magnitude(), 1 << 127);
        assert_eq!(t("u8").range_text(), "0 to 255");
        assert_eq!(t("i16").range_text(), "-32768 to 32767");
    }

    #[test]
    fn test_mixed_operands_suggest_the_smallest_type_that_holds_both() {
        let holder = |a: &str, b: &str| smallest_holding(t(a), t(b)).map(|t| t.name);
        assert_eq!(holder("u8", "u32"), Some("u32"));
        assert_eq!(holder("u32", "u8"), Some("u32"));
        assert_eq!(holder("i32", "u32"), Some("i64"));
        assert_eq!(holder("u8", "i8"), Some("i16"));
        assert_eq!(holder("u64", "i64"), Some("i128"));
        assert_eq!(holder("usize", "u32"), Some("usize"));
        assert_eq!(holder("u128", "i8"), None);
    }

    #[test]
    fn test_an_expression_takes_the_one_type_of_its_operands() {
        let one = |n: &str| Int::one(t(n));
        assert_eq!(Int::LITERAL.join(one("u8")), one("u8"));
        assert_eq!(one("u8").join(Int::LITERAL), one("u8"));
        assert_eq!(Int::LITERAL.join(Int::LITERAL), Int::LITERAL);
        assert_eq!(one("u8").join(one("u8")), one("u8"));
        assert_eq!(one("u8").join(one("u32")), Int::mixed(Some(t("u32"))));
        assert_eq!(
            one("u8").join(one("u32")).join(one("i8")),
            Int::mixed(Some(t("i64")))
        );
        assert_eq!(
            Int::mixed(Some(t("u16"))).join(Int::LITERAL),
            Int::mixed(Some(t("u16")))
        );
        assert_eq!(one("u128").join(one("i8")), Int::mixed(None));
        assert_eq!(Int::mixed(None).join(one("u8")), Int::mixed(None));
    }

    /// An operation is checked at its operator against a 128-bit type where its operands are of
    /// that one type or only that type holds them together, whatever type of its own they have
    /// or lack; not where no type holds them, nor of literals alone.
    #[test]
    fn test_an_operation_is_checked_at_its_operator_against_its_128_bit_operand_type() {
        let one = |n: &str| Int::one(t(n));
        let at =
            |operands: &[Int]| Int::checked_at_operator(operands.iter().copied()).map(|t| t.name);
        // `x - w`, and `-w`, of a `u128` `w`, whichever side it stands on.
        assert_eq!(at(&[one("u16"), one("u128")]), Some("u128"));
        assert_eq!(at(&[one("u128"), one("u16")]), Some("u128"));
        assert_eq!(at(&[one("u128")]), Some("u128"));
        assert_eq!(at(&[one("i16"), one("i128")]), Some("i128"));
        // An operand of mixed types that only a 128-bit type holds: `(x - w) + 1`.
        let of_two = one("u16").join(one("u128"));
        assert_eq!(of_two.type_of_its_own(), None);
        assert_eq!(at(&[of_two, Int::LITERAL]), Some("u128"));
        // `b * b + a`: no operand of 128 bits, though only an `i128` holds them together.
        assert_eq!(at(&[one("u64"), one("i8")]), None);
        assert_eq!(
            one("u64").join(one("i8")).operand_type().map(|t| t.name),
            Some("i128")
        );
        assert_eq!(at(&[one("u64"), one("i64")]), None);
        assert_eq!(at(&[Int::mixed(None), one("u8")]), None);
        assert_eq!(at(&[Int::LITERAL, Int::LITERAL]), None);
        assert_eq!(at(&[]), None);
    }

    #[test]
    fn test_values_flow_into_places_of_their_kind() {
        let u8_ = Ty::int(t("u8"));
        let arr = |n: u128, e: Ty| Ty::Array(n, Box::new(e));
        assert!(u8_.accepts(&Ty::int(t("i128"))));
        assert!(!u8_.accepts(&Ty::Bool) && !Ty::Bool.accepts(&u8_));
        assert!(!u8_.accepts(&Ty::Unit));
        assert!(Ty::Unit.accepts(&Ty::Unit));
        assert!(u8_.accepts(&Ty::Any) && Ty::Any.accepts(&Ty::Bool));
        assert!(arr(4, u8_.clone()).accepts(&arr(4, Ty::Int(Int::LITERAL))));
        assert!(!arr(4, u8_.clone()).accepts(&arr(3, u8_.clone())));
        assert!(!arr(4, u8_.clone()).accepts(&arr(4, Ty::Bool)));
    }

    #[test]
    fn test_a_mut_argument_has_its_parameters_type_exactly() {
        let u8_ = Ty::int(t("u8"));
        let arr = |n: u128, e: Ty| Ty::Array(n, Box::new(e));
        assert!(u8_.same_as(&u8_));
        assert!(!u8_.same_as(&Ty::int(t("u16"))));
        assert!(!Ty::int(t("u64")).same_as(&Ty::int(t("usize"))));
        assert!(Ty::Bool.same_as(&Ty::Any) && Ty::Any.same_as(&Ty::Bool));
        assert!(!Ty::Bool.same_as(&u8_));
        assert!(arr(2, u8_.clone()).same_as(&arr(2, u8_.clone())));
        assert!(arr(2, u8_.clone()).same_as(&arr(2, Ty::Any)));
        assert!(!arr(2, u8_.clone()).same_as(&arr(3, u8_.clone())));
        assert!(!arr(2, u8_.clone()).same_as(&arr(2, Ty::int(t("u16")))));
    }

    #[test]
    fn test_join_settle_and_spell_types() {
        let u8_ = Ty::int(t("u8"));
        let lit = Ty::Int(Int::LITERAL);
        let arr = |n: u128, e: Ty| Ty::Array(n, Box::new(e));
        assert_eq!(Ty::Any.join(&Ty::Bool), Some(Ty::Bool));
        assert_eq!(Ty::Bool.join(&Ty::Any), Some(Ty::Bool));
        assert_eq!(u8_.join(&lit), Some(u8_.clone()));
        assert_eq!(Ty::Bool.join(&Ty::Bool), Some(Ty::Bool));
        assert_eq!(Ty::Bool.join(&u8_), None);
        assert_eq!(
            arr(2, lit.clone()).join(&arr(2, u8_.clone())),
            Some(arr(2, u8_.clone()))
        );
        assert_eq!(arr(2, lit.clone()).join(&arr(3, u8_.clone())), None);
        assert_eq!(arr(2, Ty::Bool).join(&arr(2, u8_.clone())), None);
        assert_eq!(arr(2, lit.clone()).settled(), arr(2, Ty::int(I64)));
        assert_eq!(u8_.settled(), u8_);
        let mixed = Ty::Int(Int::mixed(Some(t("u32"))));
        assert_eq!(arr(3, mixed.clone()).mixed(), Some(Some(t("u32"))));
        assert_eq!(arr(3, u8_.clone()).mixed(), None);
        assert_eq!(
            arr(3, mixed.clone()).with_int(t("u32")).spelling(),
            "[3]u32"
        );
        assert_eq!(Ty::Bool.with_int(t("u32")), Ty::Bool);
        assert_eq!(arr(2, arr(3, Ty::Bool)).spelling(), "[2][3]bool");
        assert_eq!(u8_.describe(), "`u8`");
        assert_eq!(lit.describe(), "an integer");
        assert_eq!(mixed.spelling(), "integer");
        assert_eq!(Ty::Unit.describe(), "no value");
        assert_eq!(Ty::Unit.spelling(), "()");
        assert_eq!(Ty::Any.describe(), "any type");
        assert_eq!(Ty::Any.spelling(), "_");
    }
}
