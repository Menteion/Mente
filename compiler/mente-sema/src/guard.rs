//! What a run does from the place where a fix writes something that can stop it to the check
//! the fix is for. A `guard` that states a failed check may stand only where every run that
//! passes its place goes on to the check, unless a step between traps, and nothing between them
//! changes what the check reads; an `unreachable` in the place of an operand, only where nothing
//! between leaves, writes or never ends. Elsewhere either would stop a run that is right, or let
//! one that is wrong go on (`ghost-contracts-and-totality.md`, item 1; `diagnostics.md`, item
//! 4). Every producer of such a fix asks this one walk, and says only where its text goes and
//! when the check runs.
//!
//! What stands between comes from the one order of evaluation ([`Tree::evaluated`]) and the one
//! account of what a step does ([`effects`]). A way from the check to the place that this module
//! does not know is refused, so that a new construct offers no `guard` until it is named here.

use mente_syntax::tree::{
    BinaryOp, BlockId, Body, ExprId, ExprKind, Holder, Site, Step, StmtId, StmtKind, Tree,
};

use crate::effects::{self, Effects};

/// Where the text of a fix goes: a `guard`, or an `unreachable`.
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
    /// In the place of an expression, an operand of what checks it: a `guard` goes nowhere here.
    Operand(ExprId),
    Nowhere,
}

/// When a check runs, or a value is read, among the steps of the code the fix would stand in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Moment {
    /// Once this expression has its value.
    Has(ExprId),
    /// Once the value of this expression lands, its refinement entered ([`Tree::lands_with`]).
    Lands(ExprId),
    /// Once the operands of this node are in.
    Acts(Site),
    /// Once the indexes of this place, which is written, are checked.
    Reaches(ExprId),
    /// Where the fix stands, with nothing between them.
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

/// What a run does from the place `anchor` to `when`, the steps the check itself waits for and
/// the operand `anchor` names included, or why some run never gets there. `targets` is the tree's
/// [`Tree::loop_targets`].
pub(crate) fn between(
    tree: &Tree,
    targets: &[Option<StmtId>],
    anchor: Anchor,
    when: Moment,
) -> Result<Effects, Apart> {
    let holders = tree.holders();
    let held = |e: ExprId| match holders.exprs[e.0 as usize] {
        Some(Holder::Expr(h)) => Ok(Site::Expr(h)),
        Some(Holder::Stmt(s)) => Ok(Site::Stmt(s)),
        None => Err(Apart::Clause),
    };
    let mut out = Effects::default();
    let mut from = match when {
        Moment::Now => return Ok(out),
        Moment::Has(e) => From::Value(e),
        Moment::Lands(e) => From::Landed(tree.lands_with(e)),
        Moment::Acts(site) => From::Node(site, before(tree, site, |s| s == Step::Acts)?),
        Moment::Reaches(p) => {
            let site = held(p)?;
            let checks = |s| s == Step::Reads(p) || s == Step::Writes(p);
            From::Node(site, before(tree, site, checks)?)
        }
    };
    match from {
        From::Value(e) | From::Landed(e) => {
            add(&mut out, effects::of(tree, Body::Expr(e), targets));
        }
        From::Node(..) => {}
    }
    loop {
        let (site, steps) = match from {
            From::Node(site, steps) => (site, steps),
            From::Value(e) | From::Landed(e)
                if anchor == Anchor::Body(e) || anchor == Anchor::Arm(e) =>
            {
                return Ok(out)
            }
            From::Value(e) if anchor == Anchor::Operand(e) => return Ok(out),
            From::Value(e) => {
                let site = held(e)?;
                (site, evaluating(tree, site, e)?)
            }
            From::Landed(e) => {
                let site = held(e)?;
                let lands = before(tree, site, |s| s == Step::Lands(e));
                (site, lands.or_else(|_| evaluating(tree, site, e))?)
            }
        };
        // What a node does before the operand the fix takes the place of is not on the way.
        let mut here = Effects::default();
        let mut reached = false;
        for (operand, does) in steps.iter().flat_map(|s| does(tree, targets, *s)) {
            if operand.is_some_and(|e| anchor == Anchor::Operand(e)) {
                here = Effects::default();
                reached = true;
            }
            add(&mut here, does);
        }
        add(&mut out, here);
        if reached {
            return Ok(out);
        }
        from = match site {
            Site::Expr(e) => From::Value(e),
            Site::Stmt(s) if anchor == Anchor::Before(s) => return Ok(out),
            Site::Stmt(_) => return Err(Apart::Path),
        };
    }
}

/// Where the walk of [`between`] stands, on its way out from the check.
enum From {
    /// In this node, once these steps of it are done.
    Node(Site, Vec<Step>),
    /// At this expression, which has its value.
    Value(ExprId),
    /// At this expression, whose value has landed.
    Landed(ExprId),
}

/// The steps of `site` before the first that `is` holds of.
fn before(tree: &Tree, site: Site, is: impl Fn(Step) -> bool) -> Result<Vec<Step>, Apart> {
    let mut steps = tree.evaluated(site);
    let at = steps.iter().position(|s| is(*s)).ok_or(Apart::Path)?;
    steps.truncate(at);
    Ok(steps)
}

/// The steps of `site` before the one that evaluates `at`, an operand, a place or a region of
/// it, or why some run that reaches `site` evaluates no `at`.
fn evaluating(tree: &Tree, site: Site, at: ExprId) -> Result<Vec<Step>, Apart> {
    let region = |s| s == Step::Region(Body::Expr(at));
    if let Ok(steps) = before(tree, site, region) {
        return always(tree, site, at).map(|()| steps);
    }
    before(tree, site, |s| {
        s == Step::Operand(at) || s == Step::Indexes(at)
    })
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

/// What a step before the check does, part by part, each with the operand it evaluates where it
/// evaluates one.
fn does(tree: &Tree, targets: &[Option<StmtId>], step: Step) -> Vec<(Option<ExprId>, Effects)> {
    let of = |e: ExprId| (Some(e), effects::of(tree, Body::Expr(e), targets));
    match step {
        Step::Operand(e) => vec![of(e)],
        Step::Region(part) => vec![(None, effects::of(tree, part, targets))],
        Step::Indexes(p) => tree.place(p).1.into_iter().map(of).collect(),
        Step::Writes(p) => {
            let mut out = Effects::default();
            out.writes.push(p);
            vec![(None, out)]
        }
        // These give a value or trap, and change nothing.
        Step::Reads(_) | Step::Lands(_) | Step::Acts => Vec::new(),
    }
}

/// Adds to `out` what changes a place, leaves or may never end; a trap between a fix and its
/// check stops the run either way.
fn add(out: &mut Effects, more: Effects) {
    out.writes.extend(more.writes);
    out.leaves |= more.leaves;
    out.endless |= more.endless;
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
        let when = Moment::Acts(Site::Expr(discarded(&tree, stmts[1])));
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
            Moment::Acts(Site::Expr(e)),
        );
        let ExprKind::Variant { payload, .. } = &tree.expr(e).kind else {
            panic!()
        };
        let mente_syntax::tree::Payload::Positional(args) = payload else {
            panic!()
        };
        assert_eq!(out.map(|o| o.writes), Ok(vec![args[0].value]));
    }

    /// An `unreachable` in the place of an operand skips what the node does from that operand
    /// on, up to its own step, and nothing it did before it.
    #[test]
    fn test_what_a_node_does_before_an_operand_is_not_skipped_with_it() {
        let (tree, stmts) = parsed("_ = (if x == 0 { return 1 } else { 2 }) / x");
        let e = discarded(&tree, stmts[0]);
        let ExprKind::Binary { lhs, rhs, .. } = tree.expr(e).kind else {
            panic!()
        };
        let leaves = |anchor| {
            let when = Moment::Acts(Site::Expr(e));
            between(&tree, &tree.loop_targets(), anchor, when).map(|o| o.leaves)
        };
        assert_eq!(leaves(Anchor::Operand(e)), Ok(true));
        assert_eq!(leaves(Anchor::Operand(lhs)), Ok(true));
        assert_eq!(leaves(Anchor::Operand(rhs)), Ok(false));
        assert_eq!(leaves(Anchor::Nowhere), Err(Apart::Path));
    }

    /// An element has its value before the next is evaluated, and its refinement is entered only
    /// once the whole literal is in, so what a later element does stands before that check alone.
    #[test]
    fn test_an_element_lands_after_the_whole_literal_is_in() {
        let (tree, stmts) = parsed("_ = [[x], if x == 0 { return 1 } else { [2] }]");
        let e = discarded(&tree, stmts[0]);
        let ExprKind::Array(rows) = &tree.expr(e).kind else {
            panic!()
        };
        let ExprKind::Array(first) = &tree.expr(rows[0]).kind else {
            panic!()
        };
        let leaves = |when| {
            let anchor = Anchor::Before(stmts[0]);
            between(&tree, &tree.loop_targets(), anchor, when).map(|o| o.leaves)
        };
        assert_eq!(leaves(Moment::Has(first[0])), Ok(false));
        assert_eq!(leaves(Moment::Lands(first[0])), Ok(true));
        assert_eq!(leaves(Moment::Now), Ok(false));
    }

    /// A place that is written is checked once every index of it and the value are in.
    #[test]
    fn test_a_written_place_is_reached_after_its_indexes_and_the_value() {
        for (body, want) in [
            ("ys[x][if x == 0 { return 1 } else { 0 }] = 2", Ok(true)),
            ("ys[x][0] = if x == 0 { return 1 } else { 2 }", Ok(true)),
            ("ys[x][0] = 2", Ok(false)),
        ] {
            let (tree, stmts) = parsed(body);
            let StmtKind::Assign { place, .. } = tree.stmt(stmts[0]).kind else {
                panic!()
            };
            let anchor = Anchor::Before(stmts[0]);
            let out = between(&tree, &tree.loop_targets(), anchor, Moment::Reaches(place));
            assert_eq!(out.map(|o| o.leaves), want, "{}", body);
        }
    }
}
