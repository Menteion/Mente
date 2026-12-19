//! Which operations are checked at their operator, against which type, and with which operands
//! (`core-calculus.md`, item 4): the one definition Tier 1, the static ranges of `wide.rs` and
//! the lowering to MIR read, so that the check Tier 1 records is the one MIR keeps or leaves out.
//!
//! A child of `types`, so that it reads an integer type's width as `types` alone may: every other
//! reader asks [`at_operator`]. Its every match names each case it takes, with no wildcard, so
//! that a new operator, expression or statement does not compile until it says whether it is
//! checked here.

use mente_syntax::checks::{CheckId, Performer, Role};
use mente_syntax::tree::{AssignOp, BinaryOp, ExprId, ExprKind, StmtKind, Tree, UnaryOp};

use super::{Int, IntTy};
use crate::check::Typing;
use crate::literals::Exact;

/// The operands of an operation checked at its operator, as it evaluates them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operands {
    /// A negation's.
    One(ExprId),
    /// A binary operation's, or a compound assignment's, whose place is the left one.
    Two(ExprId, ExprId),
}

/// An operation checked at its operator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AtOperator {
    /// The 128-bit type its result is checked against. Each operand keeps its exact value,
    /// and none is narrowed into it.
    pub against: IntTy,
    pub operands: Operands,
    /// The check's one identity: its performer's result.
    pub site: CheckId,
}

/// What item 4 makes of a node at its operator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Check {
    /// Checked at its operator against a 128-bit type.
    At(AtOperator),
    /// Not checked there: an arithmetic operation computed exactly, with the static range of
    /// `wide.rs`, and narrowed where it lands, or no arithmetic operation at all.
    Not,
    /// An arithmetic operation whose operands are taken as `i128` and `u128`, one each: an
    /// error (`E0222`), as Norman decided on 2026-12-19. No type holds both, and a check against
    /// either would depend on the order of the operands, so no path computes one. Each operand
    /// with the type it is taken as, in the order they stand.
    Refused([(ExprId, IntTy); 2]),
}

/// What item 4 makes of the node `performer` of a function whose types are `typing`: a negation,
/// one of the five arithmetic operators or a compound assignment by one is checked at its
/// operator where [`against`] says so.
pub fn at_operator(tree: &Tree, typing: &Typing, performer: Performer) -> Check {
    let site = CheckId::new(performer, Role::Result, None);
    let int = |e: ExprId| typing.exprs[e.0 as usize].as_int();
    match performer {
        Performer::Expr(e) => match &tree.expr(e).kind {
            ExprKind::Unary { op, operand } => match op {
                UnaryOp::Neg => checked(
                    against([(*operand, int(*operand))]),
                    Operands::One(*operand),
                    site,
                ),
                UnaryOp::BitNot | UnaryOp::Not => Check::Not,
            },
            ExprKind::Binary { op, lhs, rhs } => binary(*op, (*lhs, *rhs), int, site),
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => Check::Not,
        },
        Performer::Stmt(s) => match &tree.stmt(s).kind {
            StmtKind::Assign {
                place, op, value, ..
            } => match op {
                AssignOp::Compound(op) => binary(*op, (*place, *value), int, site),
                AssignOp::Set => Check::Not,
            },
            StmtKind::Binding { .. }
            | StmtKind::While { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Return(_)
            | StmtKind::Break
            | StmtKind::Continue
            | StmtKind::Discard(_)
            | StmtKind::Expr(_) => Check::Not,
        },
        Performer::End => Check::Not,
    }
}

/// The exact value of the negation of `x` where `x` is an integer literal, of any suffix: a
/// constant, which the type a check at its operator is against holds or not ([`Exact::fits`]).
/// Tier 1 judges that check by it, beyond the reach of its intervals, and the lowering folds the
/// negation into it only where no check of it traps. The negation of anything else is not a
/// constant here, a negated literal's included, whose own check may trap first.
pub fn negated_literal(tree: &Tree, x: ExprId) -> Option<Exact> {
    let ExprKind::Int { value, .. } = tree.expr(x).kind else {
        return None;
    };
    Some(Exact::new(false, value).negated())
}

/// A binary operation's, or a compound assignment's, on the operands `(l, r)`.
fn binary(
    op: BinaryOp,
    (l, r): (ExprId, ExprId),
    int: impl Fn(ExprId) -> Option<Int>,
    site: CheckId,
) -> Check {
    match op {
        BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Rem => checked(
            against([(l, int(l)), (r, int(r))]),
            Operands::Two(l, r),
            site,
        ),
        BinaryOp::Or
        | BinaryOp::And
        | BinaryOp::Eq
        | BinaryOp::Ne
        | BinaryOp::Lt
        | BinaryOp::Le
        | BinaryOp::Gt
        | BinaryOp::Ge
        | BinaryOp::BitOr
        | BinaryOp::BitXor
        | BinaryOp::BitAnd
        | BinaryOp::Shl
        | BinaryOp::Shr => Check::Not,
    }
}

fn checked(against: Against<ExprId>, operands: Operands, site: CheckId) -> Check {
    match against {
        Against::Type(against) => Check::At(AtOperator {
            against,
            operands,
            site,
        }),
        Against::None => Check::Not,
        Against::Pair(pair) => Check::Refused(pair),
    }
}

/// What an arithmetic operation on operands of the types `operands` is checked against at its
/// operator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Against<K> {
    /// The 128-bit type that an operand is taken as, where no other is taken as the other one.
    Type(IntTy),
    /// None: no operand is taken as a 128-bit type, and the operation is computed exactly.
    None,
    /// One operand is taken as `i128` and another as `u128`: each with its type, in order.
    Pair([(K, IntTy); 2]),
}

/// The 128-bit type an arithmetic operation on operands of the types `operands` is checked
/// against at its operator (item 4): the type an operand is taken as ([`Int::operand_type`]),
/// where that is an `i128` or a `u128`, as for `x - w` with a `u16` `x` and a `u128` `w`, on
/// either side. An operation of no such operand is computed exactly and narrowed where it lands,
/// though only a 128-bit type holds its operands together, as `b * b + a` with a `u64` `b` and
/// an `i8` `a`: so it is the operands' types that tell, and the operation's own type does not.
/// An operand of a mix no type holds is taken as neither type, and literals alone as none. One
/// operand taken as `i128` and another as `u128`, whichever stands first, is the pair item 4
/// refuses. `K` names an operand, as the pair gives it back.
fn against<K: Copy>(operands: impl IntoIterator<Item = (K, Option<Int>)>) -> Against<K> {
    let wide: Vec<(K, IntTy)> = operands
        .into_iter()
        .filter_map(|(k, i)| Some((k, i?.operand_type()?)))
        .filter(|(_, t)| t.bits == 128)
        .collect();
    match wide.as_slice() {
        [] => Against::None,
        [(_, t)] => Against::Type(*t),
        [a, b] if a.1 == b.1 => Against::Type(a.1),
        [a, b] => Against::Pair([*a, *b]),
        // An operation has at most two operands, so this is never reached; were it, the first
        // pair of different types refuses it, and one type alone is checked against.
        [a, rest @ ..] => match rest.iter().find(|b| b.1 != a.1) {
            Some(b) => Against::Pair([*a, *b]),
            None => Against::Type(a.1),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::I64;

    fn t(name: &str) -> IntTy {
        IntTy::named(name).unwrap_or(I64)
    }

    /// An operation is checked at its operator against a 128-bit type where its operands are of
    /// that one type or only that type holds them together, whatever type of its own they have
    /// or lack; not where no type holds them, nor of literals alone; and refused where one
    /// operand is taken as `i128` and another as `u128`, whichever stands first.
    #[test]
    fn test_an_operation_is_checked_at_its_operator_against_its_128_bit_operand_type() {
        let one = |n: &str| Int::one(t(n));
        let at = |operands: &[Int]| against(operands.iter().copied().map(|i| ((), Some(i))));
        let pair = |a: &str, b: &str| Against::Pair([((), t(a)), ((), t(b))]);
        let type_named = |n: &str| Against::Type(t(n));
        // `x - w`, and `-w`, of a `u128` `w`, whichever side it stands on.
        assert_eq!(at(&[one("u16"), one("u128")]), type_named("u128"));
        assert_eq!(at(&[one("u128"), one("u16")]), type_named("u128"));
        assert_eq!(at(&[one("u128")]), type_named("u128"));
        assert_eq!(at(&[one("u128"), one("u128")]), type_named("u128"));
        assert_eq!(at(&[one("i16"), one("i128")]), type_named("i128"));
        // An operand of mixed types that only a 128-bit type holds: `(x - w) + 1`.
        let of_two = one("u16").join(one("u128"));
        assert_eq!(of_two.type_of_its_own(), None);
        assert_eq!(at(&[of_two, Int::LITERAL]), type_named("u128"));
        // `b * b + a`: no operand of 128 bits, though only an `i128` holds them together.
        assert_eq!(at(&[one("u64"), one("i8")]), Against::None);
        assert_eq!(
            one("u64").join(one("i8")).operand_type().map(|t| t.name),
            Some("i128")
        );
        assert_eq!(at(&[one("u64"), one("i64")]), Against::None);
        assert_eq!(at(&[Int::mixed(None), one("u8")]), Against::None);
        assert_eq!(at(&[Int::LITERAL, Int::LITERAL]), Against::None);
        assert_eq!(at(&[]), Against::None);
        // A mix no type holds is taken as neither type, so beside an `i128` the operation is
        // checked against `i128`, on either side.
        assert_eq!(at(&[Int::mixed(None), one("i128")]), type_named("i128"));
        assert_eq!(at(&[one("i128"), Int::mixed(None)]), type_named("i128"));
        // One `i128` and one `u128`, of their own or as the type a mix is taken as, whichever
        // stands first.
        assert_eq!(at(&[one("i128"), one("u128")]), pair("i128", "u128"));
        assert_eq!(at(&[one("u128"), one("i128")]), pair("u128", "i128"));
        let held_by_i128 = one("u64").join(one("i8"));
        assert_eq!(at(&[held_by_i128, one("u128")]), pair("i128", "u128"));
        assert_eq!(at(&[one("u128"), held_by_i128]), pair("u128", "i128"));
        assert_eq!(at(&[of_two, one("i128")]), pair("u128", "i128"));
        // Each operand of the pair is given back with its type, in order.
        assert_eq!(
            against([
                (1, Some(one("u128"))),
                (2, Some(Int::LITERAL)),
                (3, Some(one("i128")))
            ]),
            Against::Pair([(1, t("u128")), (3, t("i128"))])
        );
        // An operand of no integer type adds none.
        assert_eq!(
            against([(0, None), (1, Some(one("u128")))]),
            Against::Type(t("u128"))
        );
    }
}
