//! The condition of a `guard` that states a failed check, and whether Tier 1 can use it. A guard on
//! a value Tier 1 does not follow narrows nothing, so [`Stated`] is made only with a [`Read`],
//! which only the asking gives: no check offers a guard without having asked.

use mente_syntax::tree::{ExprId, ExprKind, Tree};

use crate::guard::Moment;

/// What a failed obligation offers: a `guard` that states it, or the reason there is none,
/// which its message then gives (Guardrail #1).
pub(super) enum Offer {
    Guard(Stated),
    Not(String),
}

/// A condition that states a failed check in this function's terms.
pub(super) struct Stated {
    cond: String,
    from: Sources,
    when: Moment,
}

/// What a `guard` repeats and what it reads itself, gathered as its clause is written.
#[derive(Default)]
pub(super) struct Sources {
    /// The expressions of this function the guard repeats whole, whose values the check takes
    /// from where each is evaluated.
    pub(super) repeats: Vec<ExprId>,
    /// The bindings of this function it names beside them, which the check reads itself.
    pub(super) reads: Vec<usize>,
}

/// Whether Tier 1 follows every value a condition reads.
#[derive(Clone, Copy)]
pub(super) struct Read {
    every: bool,
}

impl Read {
    /// Whether it follows every value `e`, a clause in the Tier-1 fragment, reads: `read` tells
    /// it for a name, or a chain of fields of one, and a literal reads nothing.
    pub(super) fn of(tree: &Tree, e: ExprId, read: &dyn Fn(ExprId) -> Option<bool>) -> Read {
        Read {
            every: every(tree, e, read),
        }
    }

    /// Of a value that enters a refined type, which may be any expression: a guard on one that
    /// is not followed whole may still narrow it, as `n / 2 < 5` does `n`, so the reading of
    /// the function with the guard tells (`asked/guards.rs`), which withholds one that does not.
    pub(super) fn told_by_the_proof() -> Read {
        Read { every: true }
    }
}

impl Offer {
    /// A guard that says `cond`, checked at `when`, where Tier 1 follows every value it reads, so
    /// that the guard narrows what the check reads; otherwise none, and `why`.
    pub(super) fn stated(
        read: Read,
        cond: String,
        (when, from): (Moment, Sources),
        why: impl FnOnce(&str) -> String,
    ) -> Offer {
        if read.every {
            Offer::Guard(Stated { cond, from, when })
        } else {
            Offer::Not(why(&cond))
        }
    }
}

impl Stated {
    pub(super) fn cond(&self) -> &str {
        &self.cond
    }

    pub(super) fn from(&self) -> &Sources {
        &self.from
    }

    /// When the check runs, among the steps after the `guard`.
    pub(super) fn when(&self) -> Moment {
        self.when
    }
}

/// [`Read::of`], and false where `e` holds anything else.
fn every(tree: &Tree, e: ExprId, read: &dyn Fn(ExprId) -> Option<bool>) -> bool {
    if let Some(followed) = read(e) {
        return followed;
    }
    match &tree.expr(e).kind {
        ExprKind::Unary { operand, .. } => every(tree, *operand, read),
        ExprKind::Binary { lhs, rhs, .. } => every(tree, *lhs, read) && every(tree, *rhs, read),
        ExprKind::Int { .. } | ExprKind::Bool(_) => true,
        ExprKind::Name(_)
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
        | ExprKind::Error => false,
    }
}
