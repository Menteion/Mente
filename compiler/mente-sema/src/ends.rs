//! Whether a value is given: the one definition of `core-calculus.md`, item 6, and its two
//! halves. Control reaches the end of an expression or a block (`expr_ends`, `block_ends`),
//! or it leaves, by `return`, `break`, `continue`, `todo` or `unreachable`, in the expression or
//! in an operand of it; and a value that is itself one that leaves has any type
//! (`value_leaves`, `block_leaves`), while one that leaves through an operand keeps its
//! operation's type. An expression gives no value when its type has none
//! (`Ty::has_no_value`) or control never reaches its end (`Typing::gives_no_value`).
//!
//! Both halves, and `Ty::has_no_value`, are this crate's own. Every other crate asks the tables
//! the checker fills once for each function (`Typing::ends`, `Typing::block_ends`,
//! `Typing::gives_no_value`, `Typing::gives`, `arm_gives`), so no crate outside this one
//! builds a copy of the fact from its pieces: one written so does not compile. Which branches of
//! an `if` or a `match` give a value, and which expression gives it, is [`branches`] alone: the
//! last expression of a block is read here and nowhere else, so that no reader takes a block's
//! last expression for its value where control never reaches it. Five bugs came of readers
//! that took a type or a block's last expression for the fact (the escapes
//! `every-branch-leaves-unlowered` and `join-reached-by-no-branch`, and the reviews of pull
//! requests 189 and 272, twice).
//!
//! What holds the fact where it is computed by running is a check of agreement at the one entry
//! of each path: the lowering's `Lower::expr` and `Lower::body` in `mente-codegen`, and the
//! reference interpreter's `Machine::eval_as`, each of which reports an expression whose value
//! comes where this module says control never reaches, or never comes where it says control
//! does. A lint over this module's words (`compiler/mente-cli/tests/lints.rs`) is a tripwire
//! beside them, not the guard.
//!
//! One gap is deliberate: no contract clause is read. A `requires`, an `ensures`, or a loop's
//! `invariant` or `decreases`, that reaches `todo` or `unreachable` traps where it is evaluated,
//! on every path (`core-calculus.md`, item 9), but leaves its statement ending here, though
//! control never passes it then: the checker checks the code after it, which never runs, and
//! the lowering lowers what would have checked the clause, a measure's comparison among it, into
//! a block nothing reaches. The gap errs on the safe side, since it checks more and never less.

use mente_syntax::tree::{
    ArmBody, BinaryOp, BlockId, Control, Else, ExprId, ExprKind, Payload, StmtKind, Tree,
};

use crate::check::Typing;

/// What an expression or a branch gives (`core-calculus.md`, item 6).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Gives {
    /// A value: control reaches its end.
    Value,
    /// No value, though it has its operation's type: control leaves in an operand of it, as in
    /// `x + todo("a")`, and never reaches its end.
    InAnOperand,
    /// No value, of no type: it leaves itself, as `todo`, `unreachable` or an `if` whose every
    /// branch leaves do, or its type has no value.
    NoType,
}

impl Typing {
    /// Whether control can reach the end of the expression `e`.
    pub fn ends(&self, e: ExprId) -> bool {
        self.ends[e.0 as usize]
    }

    /// Whether control can reach the end of the block `b`.
    pub fn block_ends(&self, b: BlockId) -> bool {
        self.block_ends[b.0 as usize]
    }

    /// Whether `e` gives no value: its type has none, or control never reaches its end.
    pub fn gives_no_value(&self, e: ExprId) -> bool {
        self.gives(e) != Gives::Value
    }

    /// What the expression `e` gives.
    pub fn gives(&self, e: ExprId) -> Gives {
        if self.exprs[e.0 as usize].has_no_value() {
            Gives::NoType
        } else if !self.ends(e) {
            Gives::InAnOperand
        } else {
            Gives::Value
        }
    }
}

/// What the branch or the arm `body` of an `if` or a `match` of the tree `tree` gives.
pub fn arm_gives(tree: &Tree, typing: &Typing, body: ArmBody) -> Gives {
    match body {
        ArmBody::Expr(x) => typing.gives(x),
        ArmBody::Block(b) if block_leaves(tree, b) => Gives::NoType,
        ArmBody::Block(b) if !typing.block_ends(b) => Gives::InAnOperand,
        ArmBody::Block(_) => Gives::Value,
    }
}

/// One branch of an `if` or one arm of a `match`: its body, and the expression whose value it
/// gives, none where it gives none or ends in a statement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Branch {
    pub body: ArmBody,
    pub value: Option<ExprId>,
}

/// The branches of the `if` or the arms of the `match` `e`, in order, and none of any other
/// expression: an `if`'s block, then its `else` block or the `if` of its `else if`, as
/// `ArmBody::Expr`. A branch's value is the expression whose value it gives, its last
/// expression or the arm or `else if` itself, only where the branch gives a value
/// ([`arm_gives`] is [`Gives::Value`]): never where control leaves it, by a statement before
/// its last expression or in an operand, nor where its type has no value.
pub fn branches(tree: &Tree, typing: &Typing, e: ExprId) -> Vec<Branch> {
    branches_where(tree, e, |body| {
        arm_gives(tree, typing, body) == Gives::Value
    })
}

/// The branches of `e` as [`branches`] gives them, a branch's value decided by control alone,
/// for the checker's own readers, which run before its types are known: a branch gives its
/// value where control reaches its end.
pub(crate) fn branches_by_control(tree: &Tree, e: ExprId) -> Vec<Branch> {
    branches_where(tree, e, |body| match body {
        ArmBody::Expr(x) => expr_ends(tree, x),
        ArmBody::Block(b) => block_ends(tree, b),
    })
}

/// The branches of `e`, a branch's value given where `gives` says it gives one. The one place a
/// block's last expression is read for its value.
fn branches_where(tree: &Tree, e: ExprId, gives: impl Fn(ArmBody) -> bool) -> Vec<Branch> {
    let branch = |body: ArmBody| Branch {
        body,
        value: match (gives(body), body) {
            (true, ArmBody::Expr(x)) => Some(x),
            (true, ArmBody::Block(b)) => last_expression(tree, b),
            (false, _) => None,
        },
    };
    match &tree.expr(e).kind {
        ExprKind::If {
            then, otherwise, ..
        } => std::iter::once(ArmBody::Block(*then))
            .chain(otherwise.map(|o| match o {
                Else::Block(b) => ArmBody::Block(b),
                Else::If(i) => ArmBody::Expr(i),
            }))
            .map(branch)
            .collect(),
        ExprKind::Match { arms, .. } => arms.iter().map(|a| branch(a.body)).collect(),
        ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Name(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Unary { .. }
        | ExprKind::Binary { .. }
        | ExprKind::Index { .. }
        | ExprKind::Field { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Error => Vec::new(),
    }
}

/// The expression of the last statement of `b`, where that statement is an expression.
fn last_expression(tree: &Tree, b: BlockId) -> Option<ExprId> {
    match &tree.stmt(*tree.block(b).stmts.last()?).kind {
        StmtKind::Expr(e) => Some(*e),
        StmtKind::Binding { .. }
        | StmtKind::Assign { .. }
        | StmtKind::While { .. }
        | StmtKind::Guard { .. }
        | StmtKind::Return(_)
        | StmtKind::Break
        | StmtKind::Continue
        | StmtKind::Discard(_) => None,
    }
}

/// The tables of `tree`: whether control reaches the end of each expression, and of each block.
pub(crate) fn tables(tree: &Tree) -> (Vec<bool>, Vec<bool>) {
    let exprs = (0..tree.exprs.len())
        .map(|k| expr_ends(tree, ExprId(k as u32)))
        .collect();
    let blocks = (0..tree.blocks.len())
        .map(|k| block_ends(tree, BlockId(k as u32)))
        .collect();
    (exprs, blocks)
}

/// Whether control goes on past a node of a kind that does `c` with it: the one reading here of
/// what a kind does by itself (`Control`, `core-calculus.md`, item 10). A kind that leaves or
/// traps is classified so where it is added, and each of the four walks below reads it here, so
/// that none of them names the kinds that leave. What each walk still matches on a kind is what
/// the node evaluates, which is its own.
fn goes_on(c: Control) -> bool {
    match c {
        Control::Goes | Control::Loops => true,
        Control::Traps | Control::Leaves(_) => false,
    }
}

/// Whether control can reach the end of `b`, rather than leave it by `return`, `break`,
/// `continue`, `todo` or `unreachable`.
pub(crate) fn block_ends(tree: &Tree, b: BlockId) -> bool {
    tree.block(b).stmts.iter().all(|&s| {
        let kind = &tree.stmt(s).kind;
        goes_on(kind.control())
            && match kind {
                StmtKind::Expr(e) | StmtKind::Discard(e) | StmtKind::Binding { init: e, .. } => {
                    expr_ends(tree, *e)
                }
                // The place's indexes are evaluated before the value.
                StmtKind::Assign { place, value, .. } => {
                    expr_ends(tree, *place) && expr_ends(tree, *value)
                }
                // A `guard`'s `else` never reaches its end (`E0211`), and a loop's body may not
                // run: either ends where its condition does.
                StmtKind::While { cond, .. } | StmtKind::Guard { cond, .. } => {
                    expr_ends(tree, *cond)
                }
                // That these leave is their control's, read above; nothing they evaluate is
                // read here.
                StmtKind::Return(_) | StmtKind::Break | StmtKind::Continue => true,
            }
    })
}

/// Whether control can reach the end of `e`: every operand it always evaluates does, in the
/// order it evaluates them. The right operand of `and` and `or` may not run, so it never stops
/// its operation from ending.
pub(crate) fn expr_ends(tree: &Tree, e: ExprId) -> bool {
    let all = |items: Vec<ExprId>| items.into_iter().all(|x| expr_ends(tree, x));
    let kind = &tree.expr(e).kind;
    if !goes_on(kind.control()) {
        return false;
    }
    match kind {
        // That these trap is their control's, read above.
        ExprKind::Todo(_) | ExprKind::Unreachable(_) => true,
        ExprKind::Int { .. } | ExprKind::Bool(_) | ExprKind::Name(_) | ExprKind::Error => true,
        ExprKind::Unary { operand, .. } => expr_ends(tree, *operand),
        ExprKind::Binary {
            op: BinaryOp::And | BinaryOp::Or,
            lhs,
            ..
        } => expr_ends(tree, *lhs),
        ExprKind::Binary {
            op:
                BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge
                | BinaryOp::BitOr
                | BinaryOp::BitXor
                | BinaryOp::BitAnd
                | BinaryOp::Shl
                | BinaryOp::Shr
                | BinaryOp::Add
                | BinaryOp::Sub
                | BinaryOp::Mul
                | BinaryOp::Div
                | BinaryOp::Rem,
            lhs,
            rhs,
        } => expr_ends(tree, *lhs) && expr_ends(tree, *rhs),
        ExprKind::Index { base, index } => expr_ends(tree, *base) && expr_ends(tree, *index),
        ExprKind::Field { base, .. } => expr_ends(tree, *base),
        ExprKind::Call { args, .. } => all(args.iter().map(|a| a.value).collect()),
        ExprKind::Construct { fields, .. } => all(fields.iter().map(|f| f.value).collect()),
        ExprKind::Variant { payload, .. } => match payload {
            Payload::None => true,
            Payload::Named(fields) => all(fields.iter().map(|f| f.value).collect()),
            Payload::Positional(args) => all(args.iter().map(|a| a.value).collect()),
        },
        ExprKind::Array(items) => all(items.clone()),
        ExprKind::Repeat { value, .. } => expr_ends(tree, *value),
        ExprKind::If {
            cond,
            then,
            otherwise,
        } => {
            expr_ends(tree, *cond)
                && match otherwise {
                    Some(o) => block_ends(tree, *then) || else_ends(tree, *o),
                    // Without `else`, the `if` ends whenever its condition is false.
                    None => true,
                }
        }
        // A `match` is exhaustive, so its end is reached only through an arm that ends.
        ExprKind::Match { scrutinee, arms } => {
            expr_ends(tree, *scrutinee) && arms.iter().any(|a| arm_ends(tree, a.body))
        }
    }
}

/// Whether control can reach the end of an arm.
pub(crate) fn arm_ends(tree: &Tree, body: ArmBody) -> bool {
    match body {
        ArmBody::Expr(x) => expr_ends(tree, x),
        ArmBody::Block(b) => block_ends(tree, b),
    }
}

pub(crate) fn else_ends(tree: &Tree, o: Else) -> bool {
    match o {
        Else::Block(b) => block_ends(tree, b),
        Else::If(i) => expr_ends(tree, i),
    }
}

/// Whether the branch `b` leaves, so that it has any type (`core-calculus.md`, item 6): a
/// statement of it is `return`, `break` or `continue`, or holds a value that leaves. An operand
/// that leaves does not: the branch then gives its operation's type, which its `if` or `match`
/// shares, though control never reaches its end ([`block_ends`]).
pub(crate) fn block_leaves(tree: &Tree, b: BlockId) -> bool {
    tree.block(b).stmts.iter().any(|&s| {
        let kind = &tree.stmt(s).kind;
        !goes_on(kind.control())
            || match kind {
                StmtKind::Expr(e)
                | StmtKind::Discard(e)
                | StmtKind::Binding { init: e, .. }
                | StmtKind::Assign { value: e, .. } => value_leaves(tree, *e),
                StmtKind::While { .. } | StmtKind::Guard { .. } => false,
                // That these leave is their control's, read above.
                StmtKind::Return(_) | StmtKind::Break | StmtKind::Continue => false,
            }
    })
}

/// Whether the value `e` is itself one that leaves: `todo`, `unreachable`, or an `if` or a
/// `match` whose every branch leaves.
pub(crate) fn value_leaves(tree: &Tree, e: ExprId) -> bool {
    let kind = &tree.expr(e).kind;
    if !goes_on(kind.control()) {
        return true;
    }
    match kind {
        ExprKind::If {
            then,
            otherwise: Some(o),
            ..
        } => block_leaves(tree, *then) && else_leaves(tree, *o),
        // Without `else`, an `if` gives no value, and runs on when its condition is false.
        ExprKind::If {
            otherwise: None, ..
        } => false,
        ExprKind::Match { arms, .. } => arms.iter().all(|a| arm_leaves(tree, a.body)),
        // That these trap is their control's, read above.
        ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Name(_)
        | ExprKind::Unary { .. }
        | ExprKind::Binary { .. }
        | ExprKind::Index { .. }
        | ExprKind::Field { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Error => false,
    }
}

/// Whether an arm leaves, so that it has any type.
pub(crate) fn arm_leaves(tree: &Tree, body: ArmBody) -> bool {
    match body {
        ArmBody::Expr(x) => value_leaves(tree, x),
        ArmBody::Block(b) => block_leaves(tree, b),
    }
}

pub(crate) fn else_leaves(tree: &Tree, o: Else) -> bool {
    match o {
        Else::Block(b) => block_leaves(tree, b),
        Else::If(i) => value_leaves(tree, i),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mente_syntax::tree::Body;

    /// What a branch gives, by item 6: a block that ends gives a value, one that leaves in an
    /// operand none though it has a type, and one that leaves itself none and no type; an arm
    /// that is an expression gives what the expression does.
    #[test]
    fn test_each_branch_gives_what_item_6_says() {
        let src = "module m\npub fn f(c: bool, x: u8) -> u8 = if c { x } else if x > 3 { x + todo(\"a\") } else { todo(\"b\") }\npub fn g(x: u8) -> u8 = match x {\n  0 => 1\n  1 => x + todo(\"a\")\n  _ => todo(\"b\")\n}\n";
        let module = match crate::check_program(src) {
            Ok(m) => m,
            Err(d) => panic!("{:?}", d),
        };
        let gives = |name: &str| -> Vec<Gives> {
            let f = module.functions[module.index(name).unwrap()]
                .as_ref()
                .unwrap();
            let tree = &f.syntax.tree;
            let Some(Body::Expr(e)) = f.syntax.body else {
                panic!("{} has no expression body", name);
            };
            let mut out = Vec::new();
            let mut at = e;
            while let ExprKind::If {
                then, otherwise, ..
            } = &tree.expr(at).kind
            {
                out.push(arm_gives(tree, &f.typing, ArmBody::Block(*then)));
                match otherwise {
                    Some(Else::If(i)) => at = *i,
                    Some(Else::Block(b)) => {
                        out.push(arm_gives(tree, &f.typing, ArmBody::Block(*b)));
                        break;
                    }
                    None => break,
                }
            }
            if let ExprKind::Match { arms, .. } = &tree.expr(at).kind {
                out.extend(arms.iter().map(|a| arm_gives(tree, &f.typing, a.body)));
            }
            out
        };
        let want = [Gives::Value, Gives::InAnOperand, Gives::NoType];
        assert_eq!(gives("f"), want);
        assert_eq!(gives("g"), want);
    }
}
