//! The integer type of each expression of a function, as the interpreter derives it on its own
//! (`spec/core-calculus.md`, item 5).
//!
//! The checker gives every expression a type, and MIR and native code read it, among them the
//! type of an expression of operators, which its literals take. The interpreter reads from the
//! checker only the types of the leaves of such an expression, the names, calls, fields and
//! literals among its operands, a suffixed literal's included, and derives the type of every
//! operator, branch, arm and indexed element over them here, with a join of its own taken from
//! the ranges of the types; so a slip in the checker's join, or in which operators make one
//! expression, shows as a difference when the paths are compared. What types each branch and
//! arm, its last expression where it gives a value or leaves in an operand, so that it keeps its
//! operation's type, and nothing where it leaves itself, is read from the checker's one
//! definition (`mente_sema::ends::Branch::typed`, item 6), as every path reads it, and never
//! from whether it gives a value: a branch such as `x + todo("a")` gives none, yet types its
//! `if` (the escape `branch-type-read-from-whether-it-gives-a-value`).

use mente_sema::ends;
use mente_sema::types::{IntTy, Ty, INT_TYPES};
use mente_sema::CheckedFn;
use mente_syntax::tree::{BinaryOp, ExprId, ExprKind, UnaryOp};

/// The integer type of an expression as derived here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    /// Literals alone, which have no type of their own; and an expression of no type (item 6),
    /// which never gives a value and so gives its operator no type either.
    Literal,
    /// Integers of a type, an array's through its elements: the smallest standard type that
    /// holds the range of every operand's, where one does.
    Typed(Option<IntTy>),
    /// No integer: a `bool`, a struct, an enum or unit.
    Other,
}

impl Kind {
    /// The type an expression of this kind gives the literals among its operands.
    pub(crate) fn ty(self) -> Option<IntTy> {
        match self {
            Kind::Typed(t) => t,
            Kind::Literal | Kind::Other => None,
        }
    }

    /// The kind of a leaf of static type `t`, an array's through its elements.
    pub(crate) fn of(t: &Ty) -> Kind {
        match t {
            Ty::Int(i) if i.is_literal() => Kind::Literal,
            Ty::Any => Kind::Literal,
            Ty::Int(i) => Kind::Typed(i.holder()),
            Ty::Array(_, elem) => Kind::of(elem),
            Ty::Bool | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit => Kind::Other,
        }
    }

    /// The kind of an operator over operands of kinds `self` and `other`: literals take the
    /// other operand's; two types make the smallest standard type that holds both.
    pub(crate) fn join(self, other: Kind) -> Kind {
        match (self, other) {
            (Kind::Literal, k) | (k, Kind::Literal) => k,
            (Kind::Typed(Some(a)), Kind::Typed(Some(b))) => Kind::Typed(holding(a, b)),
            (Kind::Typed(None), Kind::Typed(_)) | (Kind::Typed(Some(_)), Kind::Typed(None)) => {
                Kind::Typed(None)
            }
            (Kind::Other, Kind::Typed(_) | Kind::Other) | (Kind::Typed(_), Kind::Other) => {
                Kind::Other
            }
        }
    }
}

/// The smallest standard type whose range holds both `a`'s and `b`'s, `a` or `b` itself where
/// it does, if one does.
fn holding(a: IntTy, b: IntTy) -> Option<IntTy> {
    let holds = |t: IntTy, u: IntTy| t.max() >= u.max() && t.min_magnitude() >= u.min_magnitude();
    [a, b]
        .into_iter()
        .chain(INT_TYPES)
        .find(|&t| holds(t, a) && holds(t, b))
}

/// The kind of every expression of `f`, by its id.
pub(crate) fn kinds(f: &CheckedFn) -> Vec<Kind> {
    let mut out = vec![None; f.typing.exprs.len()];
    for i in 0..out.len() {
        kind(f, ExprId(i as u32), &mut out);
    }
    out.into_iter().map(|k| k.unwrap_or(Kind::Other)).collect()
}

/// The kind of `e`: an operator's from its operands', a leaf's from its static type.
fn kind(f: &CheckedFn, e: ExprId, out: &mut [Option<Kind>]) -> Kind {
    if let Some(k) = out[e.0 as usize] {
        return k;
    }
    let (tree, exprs) = (&f.syntax.tree, &f.typing.exprs);
    let mut of = |x: ExprId| kind(f, x, out);
    let k = match &tree.expr(e).kind {
        ExprKind::Unary { op, operand } => match op {
            UnaryOp::Neg | UnaryOp::BitNot => of(*operand),
            UnaryOp::Not => Kind::Other,
        },
        ExprKind::Binary { op, lhs, rhs } => match op {
            BinaryOp::Add
            | BinaryOp::Sub
            | BinaryOp::Mul
            | BinaryOp::Div
            | BinaryOp::Rem
            | BinaryOp::BitAnd
            | BinaryOp::BitOr
            | BinaryOp::BitXor => {
                let l = of(*lhs);
                l.join(of(*rhs))
            }
            // A shift's amount is a count, which gives the shift no type.
            BinaryOp::Shl | BinaryOp::Shr => of(*lhs),
            BinaryOp::And
            | BinaryOp::Or
            | BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge => Kind::Other,
        },
        // The elements of an array literal make its element type, each the others' operand.
        ExprKind::Array(items) => items.iter().fold(Kind::Literal, |k, &i| k.join(of(i))),
        ExprKind::Repeat { value, .. } => of(*value),
        // An element read from an array has the array's element kind.
        ExprKind::Index { base, .. } => of(*base),
        // An `if` without `else` gives no integer.
        ExprKind::If {
            otherwise: None, ..
        } => Kind::Other,
        // The branches and the arms give each other their kinds: the kind of the expression
        // that types each, one that leaves in an operand included, and none of one that leaves.
        ExprKind::If { .. } | ExprKind::Match { .. } => {
            ends::branches(tree, e).iter().fold(Kind::Literal, |k, b| {
                k.join(match b.typed() {
                    ends::Typed::By(x) => of(x),
                    ends::Typed::Unit => Kind::Other,
                    ends::Typed::None => Kind::Literal,
                })
            })
        }
        ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Name(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Field { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Error => Kind::of(&exprs[e.0 as usize]),
    };
    out[e.0 as usize] = Some(k);
    k
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(name: &str) -> IntTy {
        IntTy::named(name).expect("a standard type")
    }

    /// The kind of the first `if` of the function `name` of `text`.
    fn if_kind(text: &str, name: &str) -> Kind {
        let module = match mente_sema::check_program_without_proofs(text) {
            Ok(m) => m,
            Err(d) => panic!("{:?}\n{}", d, text),
        };
        let Some(Some(f)) = module.index(name).map(|i| module.functions[i].as_ref()) else {
            panic!("no function {}", name);
        };
        let tree = &f.syntax.tree;
        let Some(e) = (0..tree.exprs.len())
            .map(|k| ExprId(k as u32))
            .find(|&e| matches!(tree.expr(e).kind, ExprKind::If { .. }))
        else {
            panic!("no if in {}", name);
        };
        kinds(f)[e.0 as usize]
    }

    /// A branch that leaves in an operand gives no value but types its `if` (item 6), so the
    /// literal of the other branch takes its type: `~` of a `u8` `1` is 254 in every path. A
    /// branch that leaves itself types nothing, so the `if` is of literals alone. The
    /// interpreter once read the kind from whether a branch gives a value, and gave `-2`.
    #[test]
    fn test_a_branch_that_leaves_in_an_operand_types_its_if() {
        let text = "module m\n\
            pub fn simple(c: bool, x: u8) -> u16 {\n  val y: u16 = ~(if c { 1 } else { x + todo(\"a\") })\n  y\n}\n\
            pub fn tail(c: bool, x: u8) -> u8 = ~(if c { 1 } else {\n  _ = 0 + todo(\"a\")\n  x\n})\n\
            pub fn shl_ret(c: bool, x: u8) -> u16 {\n  val y: u16 = (if c { 255 } else {\n    return 0\n    x\n  }) << 1\n  y\n}\n";
        let u8 = Kind::Typed(Some(t("u8")));
        assert_eq!(if_kind(text, "simple"), u8);
        assert_eq!(if_kind(text, "tail"), u8);
        assert_eq!(if_kind(text, "shl_ret"), Kind::Literal);
    }

    #[test]
    fn test_the_interpreter_joins_types_by_their_ranges() {
        let typed = |n: &str| Kind::Typed(Some(t(n)));
        let cases = [
            (typed("u8"), typed("u8"), typed("u8")),
            (typed("u8"), typed("u32"), typed("u32")),
            (typed("u32"), typed("u8"), typed("u32")),
            (typed("u8"), typed("i8"), typed("i16")),
            (typed("i32"), typed("u32"), typed("i64")),
            (typed("u64"), typed("i64"), typed("i128")),
            (typed("usize"), typed("u8"), typed("usize")),
            (typed("u8"), typed("usize"), typed("usize")),
            (typed("u128"), typed("i8"), Kind::Typed(None)),
            (Kind::Typed(None), typed("u8"), Kind::Typed(None)),
            (Kind::Literal, typed("u16"), typed("u16")),
            (typed("u16"), Kind::Literal, typed("u16")),
            (Kind::Literal, Kind::Literal, Kind::Literal),
            (Kind::Other, typed("u8"), Kind::Other),
        ];
        for (a, b, joined) in cases {
            assert_eq!(a.join(b), joined, "{:?} with {:?}", a, b);
        }
    }
}
