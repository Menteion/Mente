//! Whether a value is given: the one definition of `core-calculus.md`, item 6, and its two
//! halves. Control reaches the end of an expression or a block (`expr_ends`, `block_ends`),
//! or it leaves, by `return`, `break`, `continue`, `todo` or `unreachable`, in the expression or
//! in an operand of it; and a value that is itself one that leaves has any type
//! (`value_leaves`, `block_leaves`), while one that leaves through an operand keeps its
//! operation's type. An expression gives no value when its type has none
//! (`Ty::has_no_value`) or control never reaches its end (`Typing::gives_no_value`).
//!
//! A branch of an `if` or an arm of a `match` has two facts of item 6: whether it gives a value,
//! and which expression gives it, (V), [`Branch::value`]; and what types it, (T),
//! [`Branch::typed`], its last expression where it gives a value or leaves in an operand, Unit
//! where it ends in a statement that is no expression, and nothing where it leaves itself. Both
//! are read from one predicate over the branch's syntax, [`Branch::gives`], which the checker
//! reads before types are known ([`branch_ty`]); each accessor matches every case of [`Gives`],
//! so a new case fails to compile in both, and the predicates they are read from are private to
//! this module. A branch's (T) is never [`Typing::gives`], which judges a whole expression by
//! its type.
//!
//! Both halves, and `Ty::has_no_value`, are this crate's own. Every other crate asks the tables
//! the checker fills once for each function (`Typing::ends`, `Typing::block_ends`,
//! `Typing::gives_no_value`, `Typing::gives`) and [`branches`], so no crate outside this one
//! builds a copy of the fact from its pieces: one written so does not compile. Which branches of
//! an `if` or a `match` give a value, and which expression gives it or types it, is
//! [`branches`] alone, and the last statement of a block is read here and nowhere else
//! ([`last`], which `Checker::block` reads for a block's type), so that no reader takes a
//! block's last expression for its value where control never reaches it, nor reads a branch's
//! type from whether it gives a value. `Branch::body` stays public, for the readers that walk a
//! branch's statements, so a walk of a body that picks its last statement for itself still
//! compiles: the lint over this module's words and over the spellings of a block's last
//! statement (`compiler/mente-cli/tests/lints.rs`) is the tripwire for it. Bugs came of readers
//! that took a type or a block's last expression for the fact, or a branch's (V) for its (T):
//! the escapes `every-branch-leaves-unlowered`, `join-reached-by-no-branch`,
//! `branch-value-read-from-its-last-expression` and
//! `branch-type-read-from-whether-it-gives-a-value`, and the review of pull request 189.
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
    ArmBody, BinaryOp, BlockId, Body, Control, Else, ExprId, ExprKind, Payload, StmtKind, Tree,
};

use crate::check::Typing;
use crate::types::Ty;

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

    /// What the expression `e` gives, judged by its type and whether control reaches its end.
    /// Never what a branch of an `if` or an arm of a `match` gives, nor what types it: that is
    /// [`Branch::gives`] and [`Branch::typed`], read from the branch's syntax, since an arm of no
    /// value's type, such as `[todo("a")]`, still has a type that its `if` reads.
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

/// What the branch or the arm `body` of an `if` or a `match` gives, by its syntax alone, so
/// that the checker reads it before types are known: no type where it leaves itself, its
/// operation's type and no value where control leaves it in an operand, and a value where
/// control reaches its end. Read through [`Branch::gives`] and [`branch_ty`], never by itself.
fn arm_gives(tree: &Tree, body: ArmBody) -> Gives {
    if arm_leaves(tree, body) {
        Gives::NoType
    } else if !arm_ends(tree, body) {
        Gives::InAnOperand
    } else {
        Gives::Value
    }
}

/// The last statement of a block, or an arm that is an expression: an expression, or a
/// statement that is none.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Last {
    /// The expression of the last statement, or the arm itself.
    Expr(ExprId),
    /// A last statement that is no expression, or none at all.
    Statement,
}

/// What types a branch or an arm (`core-calculus.md`, item 6, (T)).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Typed {
    /// The expression whose type the branch has, its last expression or the arm itself: where
    /// it gives a value, and where control leaves it in an operand, so that it keeps the
    /// operation's type.
    By(ExprId),
    /// Unit: the branch ends in a statement that is no expression.
    Unit,
    /// Nothing: the branch leaves itself, and has any type.
    None,
}

/// One branch of an `if` or one arm of a `match`, with the two facts item 6 gives it, each
/// read through its accessor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Branch {
    /// The branch's block, or the arm or the `else if` that is an expression.
    pub body: ArmBody,
    gives: Gives,
    last: Last,
}

impl Branch {
    /// What the branch gives.
    pub fn gives(&self) -> Gives {
        self.gives
    }

    /// (V): the expression whose value the branch gives, its last expression or the arm itself,
    /// only where it gives a value: never where control leaves it, by a statement before its
    /// last expression or in an operand, nor where it ends in a statement.
    pub fn value(&self) -> Option<ExprId> {
        match (self.gives, self.last) {
            (Gives::Value, Last::Expr(x)) => Some(x),
            (Gives::Value, Last::Statement) | (Gives::InAnOperand | Gives::NoType, _) => None,
        }
    }

    /// (T): what types the branch, the type of its `if` or `match` joins: its last expression
    /// where it gives a value or leaves in an operand, Unit where it ends in a statement, and
    /// nothing where it leaves itself.
    pub fn typed(&self) -> Typed {
        match (self.gives, self.last) {
            (Gives::Value | Gives::InAnOperand, Last::Expr(x)) => Typed::By(x),
            (Gives::Value | Gives::InAnOperand, Last::Statement) => Typed::Unit,
            (Gives::NoType, _) => Typed::None,
        }
    }
}

/// The branches of the `if` or the arms of the `match` `e`, in order, and none of any other
/// expression: an `if`'s block, then its `else` block or the `if` of its `else if`, as
/// `ArmBody::Expr`. The one place a branch's two facts are decided, by its syntax alone.
pub fn branches(tree: &Tree, e: ExprId) -> Vec<Branch> {
    let branch = |body: ArmBody| Branch {
        body,
        gives: arm_gives(tree, body),
        last: match body {
            ArmBody::Expr(x) => Last::Expr(x),
            ArmBody::Block(b) => last(tree, b),
        },
    };
    match &tree.expr(e).kind {
        ExprKind::If {
            then, otherwise, ..
        } => std::iter::once(ArmBody::Block(*then))
            .chain(otherwise.map(else_body))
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

/// The body of an `else`: its block, or the `if` of an `else if`.
pub(crate) fn else_body(o: Else) -> ArmBody {
    match o {
        Else::Block(b) => ArmBody::Block(b),
        Else::If(i) => ArmBody::Expr(i),
    }
}

/// The type of the branch or the arm `body`, whose own is `ty`, as its `if` or `match` joins
/// it: any type where it leaves itself, and `ty` otherwise, its operation's where control leaves
/// it in an operand (item 6). The checker's one reading of what a branch gives.
pub(crate) fn branch_ty(tree: &Tree, body: ArmBody, ty: Ty) -> Ty {
    match arm_gives(tree, body) {
        Gives::NoType => Ty::Any,
        Gives::Value | Gives::InAnOperand => ty,
    }
}

/// The last statement of `b`: its expression, or a statement that is none. The one place a
/// block's last statement is read for its value or its type.
pub(crate) fn last(tree: &Tree, b: BlockId) -> Last {
    let Some(&s) = tree.block(b).stmts.last() else {
        return Last::Statement;
    };
    match &tree.stmt(s).kind {
        StmtKind::Expr(e) => Last::Expr(*e),
        StmtKind::Binding { .. }
        | StmtKind::Assign { .. }
        | StmtKind::While { .. }
        | StmtKind::Guard { .. }
        | StmtKind::Return(_)
        | StmtKind::Break
        | StmtKind::Continue
        | StmtKind::Discard(_) => Last::Statement,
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

/// The last expression of a function's own `body`, where control never reaches that body's end:
/// the checker narrows it into no result (`Checker::body`). An expression body is narrowed
/// whatever ends.
pub(crate) fn never_a_result(tree: &Tree, body: Option<Body>) -> Option<ExprId> {
    match body {
        Some(Body::Block(b)) if !block_ends(tree, b) => match last(tree, b) {
            Last::Expr(e) => Some(e),
            Last::Statement => None,
        },
        Some(Body::Block(_) | Body::Expr(_)) | None => None,
    }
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
                    Some(o) => block_ends(tree, *then) || arm_ends(tree, else_body(*o)),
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
fn arm_ends(tree: &Tree, body: ArmBody) -> bool {
    match body {
        ArmBody::Expr(x) => expr_ends(tree, x),
        ArmBody::Block(b) => block_ends(tree, b),
    }
}

/// Whether the branch `b` leaves, so that it has any type (`core-calculus.md`, item 6): a
/// statement of it is `return`, `break` or `continue`, or holds a value that leaves. An operand
/// that leaves does not: the branch then gives its operation's type, which its `if` or `match`
/// shares, though control never reaches its end ([`block_ends`]).
fn block_leaves(tree: &Tree, b: BlockId) -> bool {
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
fn value_leaves(tree: &Tree, e: ExprId) -> bool {
    let kind = &tree.expr(e).kind;
    if !goes_on(kind.control()) {
        return true;
    }
    match kind {
        ExprKind::If {
            then,
            otherwise: Some(o),
            ..
        } => block_leaves(tree, *then) && arm_leaves(tree, else_body(*o)),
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
fn arm_leaves(tree: &Tree, body: ArmBody) -> bool {
    match body {
        ArmBody::Expr(x) => value_leaves(tree, x),
        ArmBody::Block(b) => block_leaves(tree, b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The one expression the checker does not narrow into the result: the last of a block body
    /// whose end control never reaches.
    #[test]
    fn test_a_dead_last_expression_of_a_block_body_is_never_a_result() {
        for (body, dead) in [
            ("{\n  return 1\n  x\n}", Some("x")),
            ("{\n  _ = 1 + todo(\"a\")\n  x + 1\n}", Some("x + 1")),
            ("{\n  x + todo(\"a\")\n}", Some("x + todo(\"a\")")),
            ("{\n  if c { return 1 }\n  x\n}", None),
            ("{\n  x\n}", None),
            ("{\n  return x\n}", None),
            ("= x + todo(\"a\")", None),
        ] {
            let src = format!("fn f(c: bool, x: u8) -> u8 {}\n", body);
            let f = mente_syntax::parse_text(&src).expect("a function");
            let found = never_a_result(&f.tree, f.body).map(|e| f.tree.expr(e).span);
            assert_eq!(found.map(|s| &src[s.start..s.end]), dead, "{}", src);
        }
    }

    /// What each branch gives, which expression gives its value (V), and what types it (T), by
    /// item 6: a branch that ends gives its last expression's value and type; one that leaves in
    /// an operand, or by a statement that leaves in an operand before its last expression, gives
    /// no value but its last expression's type; one that leaves itself, `todo` or a `return`
    /// before a dead last expression, gives neither; and one that ends in a statement gives Unit.
    /// An array whose element leaves, `[todo("a")]`, leaves in an operand and keeps its type,
    /// whatever its element type; and a name bound to a value of no type, which control never
    /// reaches, gives its value as a name does, read from syntax and never from its type. The
    /// interpreter once took the type of a branch that leaves in an operand from its (V), so
    /// that `~(if c { 1 } else { x + todo("a") })` gave `-2` (the escape
    /// `branch-type-read-from-whether-it-gives-a-value`).
    #[test]
    fn test_each_branch_gives_and_types_what_item_6_says() {
        let src = "module m\n\
            pub fn f(c: bool, x: u8) -> u8 = if c { x } else { x + todo(\"a\") }\n\
            pub fn g(x: u8) -> u8 = match x {\n  0 => x\n  1 => x + todo(\"a\")\n  _ => todo(\"b\")\n}\n\
            pub fn blocks(c: bool, d: bool, x: u8) -> u8 = if c {\n  _ = 0 + todo(\"a\")\n  x\n} else if d {\n  return 0\n  x\n} else {\n  todo(\"b\")\n}\n\
            pub fn arrays(c: bool, d: bool, k: u8) -> u8 {\n  val a: [1]u8 = match k {\n    0 => [todo(\"a\")]\n    1 => if d { [todo(\"b\")] } else { [todo(\"c\"); 1] }\n    _ => [1]\n  }\n  val b: [2]u8 = if c { [todo(\"d\"); 2] } else { [2; 2] }\n  _ = b\n  a[0]\n}\n\
            pub fn statements(c: bool, x: u8) -> u8 {\n  var y: u8 = x\n  if c {\n    y = 1\n  } else {\n    y = 2\n  }\n  y\n}\n\
            pub fn unbound(c: bool, x: u8) -> u8 {\n  val y = todo(\"a\")\n  val z: u8 = match c {\n    true => y\n    false => x\n  }\n  if c { y } else { z }\n}\n";
        let module = match crate::check_program_without_proofs(src) {
            Ok(m) => m,
            Err(d) => panic!("{:?}", d),
        };
        let text = |tree: &Tree, e: ExprId| {
            src[tree.expr(e).span.start..tree.expr(e).span.end].to_string()
        };
        // The facts of each branch of each `if` and `match` of the function `name`, the joins in
        // the order they start, each expression written as its text.
        let facts = |name: &str| -> Vec<Vec<(Gives, Option<String>, String)>> {
            let f = module.functions[module.index(name).unwrap()]
                .as_ref()
                .unwrap();
            let tree = &f.syntax.tree;
            let mut joins: Vec<ExprId> = (0..tree.exprs.len())
                .map(|k| ExprId(k as u32))
                .filter(|&e| {
                    matches!(
                        tree.expr(e).kind,
                        ExprKind::If { .. } | ExprKind::Match { .. }
                    )
                })
                .collect();
            joins.sort_by_key(|&e| tree.expr(e).span.start);
            joins
                .into_iter()
                .map(|e| {
                    branches(tree, e)
                        .iter()
                        .map(|b| {
                            let typed = match b.typed() {
                                Typed::By(x) => format!("By({})", text(tree, x)),
                                Typed::Unit => "Unit".to_string(),
                                Typed::None => "None".to_string(),
                            };
                            (b.gives(), b.value().map(|x| text(tree, x)), typed)
                        })
                        .collect()
                })
                .collect()
        };
        let value = |x: &str| (Gives::Value, Some(x.to_string()), format!("By({})", x));
        let operand = |x: &str| (Gives::InAnOperand, None, format!("By({})", x));
        let none = || (Gives::NoType, None, "None".to_string());
        let unit = || (Gives::Value, None, "Unit".to_string());
        assert_eq!(facts("f"), [vec![value("x"), operand("x + todo(\"a\")")]]);
        assert_eq!(
            facts("g"),
            [vec![value("x"), operand("x + todo(\"a\")"), none()]]
        );
        let else_if = "if d {\n  return 0\n  x\n} else {\n  todo(\"b\")\n}";
        assert_eq!(
            facts("blocks"),
            [vec![operand("x"), none()], vec![none(), none()]],
            "the `else if` leaves itself, as both its branches do: {}",
            else_if
        );
        let inner = "if d { [todo(\"b\")] } else { [todo(\"c\"); 1] }";
        assert_eq!(
            facts("arrays"),
            [
                vec![operand("[todo(\"a\")]"), operand(inner), value("[1]")],
                vec![operand("[todo(\"b\")]"), operand("[todo(\"c\"); 1]")],
                vec![operand("[todo(\"d\"); 2]"), value("[2; 2]")],
            ]
        );
        assert_eq!(facts("statements"), [vec![unit(), unit()]]);
        assert_eq!(
            facts("unbound"),
            [vec![value("y"), value("x")], vec![value("y"), value("z")]]
        );
    }
}
