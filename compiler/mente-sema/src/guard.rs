//! Where a `guard` that states a failed check may stand: only where every run that passes the
//! `guard`'s place goes on to the check, unless a step between traps, and nothing between them
//! changes what the check reads. A `guard` elsewhere would stop a run that is right, or let one
//! that is wrong go on (`ghost-contracts-and-totality.md`, item 1).
//!
//! What stands between comes from the one order of evaluation ([`Tree::evaluated`]) and the one
//! account of what a step does ([`effects`]). A way from the check to the place that this module
//! does not know is refused, so that a new construct offers no `guard` until it is named here.

use mente_syntax::tree::{
    BinaryOp, BlockId, Body, ExprId, ExprKind, Holder, Site, Step, StmtId, StmtKind, Tree,
};

use crate::effects::{self, Effects};

/// Where a `guard` goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Anchor {
    /// On its own line before the statement.
    Before(StmtId),
    /// After the block's last statement.
    After(BlockId),
    /// At the start of an expression body, turned into a block.
    Body(ExprId),
    /// At the start of a `match` arm written as an expression, turned into a block.
    Arm(ExprId),
    Nowhere,
}

/// When a check runs, among the steps of the code its `guard` would stand before.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Moment {
    /// Once the value of this expression lands where what holds it takes it.
    Lands(ExprId),
    /// Once the operands of this expression are in.
    Acts(ExprId),
    /// Where the `guard` stands, with nothing between them.
    Now,
}

/// Why some run passes the place of a `guard` and never reaches the check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Apart {
    /// The check is reached only where this expression holds.
    Where(ExprId),
    /// The check is reached only where this expression does not hold.
    Unless(ExprId),
    /// The check is in a measure, which is read only where its loop runs a round.
    Round,
    /// The check is in a clause, which no statement comes before.
    Clause,
    /// The check is on one path of several.
    Path,
}

/// What a run does from the place `anchor` to the check at `when`, the steps the check itself
/// waits for included, or why some run never gets there. `targets` is the tree's
/// [`Tree::loop_targets`].
pub(crate) fn between(
    tree: &Tree,
    targets: &[Option<StmtId>],
    anchor: Anchor,
    when: Moment,
) -> Result<Effects, Apart> {
    let mut out = Effects::default();
    let (start, mut landing) = match when {
        Moment::Now => return Ok(out),
        Moment::Lands(e) => {
            add(&mut out, effects::of(tree, Body::Expr(e), targets));
            (e, true)
        }
        Moment::Acts(e) => {
            for step in tree.evaluated(Site::Expr(e)) {
                if step == Step::Acts {
                    break;
                }
                add(&mut out, does(tree, targets, step));
            }
            (e, false)
        }
    };
    let holders = tree.holders();
    let mut at = start;
    loop {
        if anchor == Anchor::Body(at) || anchor == Anchor::Arm(at) {
            return Ok(out);
        }
        let holder = holders.exprs[at.0 as usize].ok_or(Apart::Clause)?;
        let site = match holder {
            Holder::Expr(e) => Site::Expr(e),
            Holder::Stmt(s) => Site::Stmt(s),
        };
        let steps = tree.evaluated(site);
        // Where the check is in `at`, what holds it has not yet gone past evaluating it; where
        // the value of `at` lands, it has.
        let lands = steps.iter().position(|s| landing && *s == Step::Lands(at));
        let reached = lands.or_else(|| steps.iter().position(|s| evaluates(*s, at)));
        let reached = reached.ok_or(Apart::Path)?;
        match steps[reached] {
            Step::Region(_) => always(tree, site, at)?,
            Step::Operand(_)
            | Step::Indexes(_)
            | Step::Reads(_)
            | Step::Lands(_)
            | Step::Acts
            | Step::Writes(_) => {}
        }
        for &step in &steps[..reached] {
            add(&mut out, does(tree, targets, step));
        }
        landing = false;
        match holder {
            Holder::Expr(e) => at = e,
            Holder::Stmt(s) if anchor == Anchor::Before(s) => return Ok(out),
            Holder::Stmt(_) => return Err(Apart::Path),
        }
    }
}

/// Whether `step` evaluates `at`, an operand, a place or a region of the node it is a step of.
fn evaluates(step: Step, at: ExprId) -> bool {
    match step {
        Step::Operand(e) | Step::Indexes(e) | Step::Region(Body::Expr(e)) => e == at,
        Step::Region(Body::Block(_))
        | Step::Reads(_)
        | Step::Lands(_)
        | Step::Acts
        | Step::Writes(_) => false,
    }
}

/// Whether every run that reaches `site` evaluates its region `at`, or why not: a loop reads
/// its invariants and its condition wherever it is reached, and every other region runs on a
/// condition.
fn always(tree: &Tree, site: Site, at: ExprId) -> Result<(), Apart> {
    match site {
        Site::Expr(e) => Err(match &tree.expr(e).kind {
            ExprKind::Binary { op, lhs, .. } => match op {
                BinaryOp::And => Apart::Where(*lhs),
                BinaryOp::Or => Apart::Unless(*lhs),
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
                | BinaryOp::Rem => Apart::Path,
            },
            // The one expression an `if` holds as a region is the `if` of its `else`.
            ExprKind::If { cond, .. } => Apart::Unless(*cond),
            ExprKind::Match { .. }
            | ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::Error => Apart::Path,
        }),
        Site::Stmt(s) => match &tree.stmt(s).kind {
            StmtKind::While { decreases, .. } if decreases.contains(&at) => Err(Apart::Round),
            StmtKind::While { .. } => Ok(()),
            StmtKind::Binding { .. }
            | StmtKind::Assign { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Return(_)
            | StmtKind::Break
            | StmtKind::Continue
            | StmtKind::Discard(_)
            | StmtKind::Expr(_) => Err(Apart::Path),
        },
    }
}

/// What a step before the check does.
fn does(tree: &Tree, targets: &[Option<StmtId>], step: Step) -> Effects {
    let of = |e: ExprId| effects::of(tree, Body::Expr(e), targets);
    match step {
        Step::Operand(e) => of(e),
        Step::Region(part) => effects::of(tree, part, targets),
        Step::Indexes(p) => {
            let mut out = Effects::default();
            for i in tree.place(p).1 {
                add(&mut out, of(i));
            }
            out
        }
        Step::Writes(p) => Effects {
            writes: vec![p],
            ..Effects::default()
        },
        // These give a value or trap, and change nothing.
        Step::Reads(_) | Step::Lands(_) | Step::Acts => Effects::default(),
    }
}

/// Adds to `out` what changes a place or leaves; a trap between a `guard` and its check stops
/// the run either way.
fn add(out: &mut Effects, more: Effects) {
    out.writes.extend(more.writes);
    out.leaves |= more.leaves;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The tree of the function whose body is `body`, and the statements of that body.
    fn parsed(body: &str) -> (Tree, Vec<StmtId>) {
        let src = format!("module m\npub fn d(x: i32) -> i32 {{\n{}\n}}\n", body);
        let module = mente_syntax::parse_module(&src).unwrap();
        let p = mente_syntax::parse_bodies(&src, &module).remove(0);
        assert!(p.errors.is_empty(), "{}: {:?}", body, p.errors);
        let f = p.syntax.unwrap();
        let Some(Body::Block(b)) = f.body else {
            panic!("{}", body)
        };
        let stmts = f.tree.block(b).stmts.clone();
        (f.tree, stmts)
    }

    /// The value the statement `s` discards.
    fn discarded(tree: &Tree, s: StmtId) -> ExprId {
        let StmtKind::Discard(e) = tree.stmt(s).kind else {
            panic!()
        };
        e
    }

    /// A `guard` before a statement stands for a check of that statement alone: one that names
    /// another place is refused, whatever the way between them.
    #[test]
    fn test_a_guard_before_one_statement_states_no_check_of_another() {
        let (tree, stmts) = parsed("_ = x\n_ = f(x)");
        let targets = tree.loop_targets();
        let when = Moment::Acts(discarded(&tree, stmts[1]));
        let at = |anchor| between(&tree, &targets, anchor, when);
        assert_eq!(at(Anchor::Before(stmts[1])), Ok(Effects::default()));
        assert_eq!(at(Anchor::Before(stmts[0])), Err(Apart::Path));
        assert_eq!(at(Anchor::Nowhere), Err(Apart::Path));
    }

    /// The write of a `mut` payload comes before the variant's own step, so it stands between a
    /// `guard` before the statement and a check there.
    #[test]
    fn test_what_a_node_writes_before_its_own_step_stands_between() {
        let (tree, stmts) = parsed("_ = Shape.Box(mut x, 1)");
        let e = discarded(&tree, stmts[0]);
        let out = between(
            &tree,
            &tree.loop_targets(),
            Anchor::Before(stmts[0]),
            Moment::Acts(e),
        );
        let ExprKind::Variant { payload, .. } = &tree.expr(e).kind else {
            panic!()
        };
        let mente_syntax::tree::Payload::Positional(args) = payload else {
            panic!()
        };
        assert_eq!(out.map(|o| o.writes), Ok(vec![args[0].value]));
    }
}
