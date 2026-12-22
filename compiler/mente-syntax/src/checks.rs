//! What identifies a run-time check (`mir-and-codegen.md`, item 2, `check-identity`): the node of
//! the tree whose evaluation performs it, its role there, and the evaluation it belongs to where
//! one node's check runs at several points. Tier 1 records each obligation under the identity of
//! its check, the lowering leaves a check out only where the obligation of its identity is proven,
//! and the independent encoding names its sites the same way. A span is where a check is reported,
//! never what identifies it: two checks reported at one span are two identities.

use crate::tree::{ExprId, StmtId};

/// A run-time check, unique in its function by construction: one node performs each role at most
/// once in one evaluation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct CheckId {
    /// What performs the check.
    pub by: Performer,
    /// What the check is to what performs it.
    pub role: Role,
    /// The evaluation it belongs to, where the node it stands in is evaluated at several points:
    /// an `ensures` clause at each return. None where it is evaluated at one.
    pub at: Option<Point>,
}

/// The node whose evaluation performs a check.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Performer {
    Expr(ExprId),
    Stmt(StmtId),
    /// The end of the function's body, where it returns without a `return`.
    End,
}

/// What a check is to what performs it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Role {
    /// The result of an operation in the operation's type: a 128-bit arithmetic operation's or
    /// negation's, checked at its operator (`core-calculus.md`, item 4), a shift's, a compound
    /// assignment's.
    Result,
    /// A division's or a remainder's divisor, not 0.
    Divisor,
    /// A shift's amount, within its operand's width.
    Shift,
    /// An index, inside its array.
    Index,
    /// An index of a compound assignment's place, checked again where the result is stored
    /// (`core-calculus.md`, item 10).
    IndexAgain,
    /// A value narrowed into the plain integer type of where it lands.
    Lands,
    /// A value entering the refinement of where it lands.
    Refines,
    /// The value a call left in its `mut` argument, entering that place's refinement.
    Back,
    /// A call's callee clause `requires` of this index.
    Requires(u16),
    /// The function's `ensures` of this index, at a return.
    Ensures(u16),
    /// A loop's written invariant of this index, checked once at its head, which serves its
    /// entry and each round alike.
    Invariant(u16),
    /// A loop's or a callee's `decreases` measure of this index, never negative.
    Measure(u16),
    /// The `decreases` measures together, smaller than before.
    Smaller,
}

/// The evaluation a check belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Point {
    /// At this `return`.
    Return(StmtId),
    /// At the end of the function's body.
    End,
}

impl CheckId {
    /// The check of `role` that `by` performs, in the evaluation `at`.
    pub fn new(by: Performer, role: Role, at: Option<Point>) -> CheckId {
        CheckId { by, role, at }
    }

    /// The check at whatever evaluation: one node's check in a clause is one site of the source
    /// however many returns evaluate it, so that it always traps only where it traps at each.
    pub fn site(self) -> CheckId {
        CheckId { at: None, ..self }
    }

    /// The identity as four words, opaque to whatever carries it, such as a trap site of MIR,
    /// which depends on nothing: [`CheckId::decode`] reads it back.
    pub fn encode(self) -> [u32; 4] {
        let (bk, b) = match self.by {
            Performer::Expr(e) => (0, e.0),
            Performer::Stmt(s) => (1, s.0),
            Performer::End => (2, 0),
        };
        let (rk, r) = match self.role {
            Role::Result => (0, 0),
            Role::Divisor => (1, 0),
            Role::Shift => (2, 0),
            Role::Index => (3, 0),
            Role::IndexAgain => (4, 0),
            Role::Lands => (5, 0),
            Role::Refines => (6, 0),
            Role::Back => (7, 0),
            Role::Requires(k) => (8, k),
            Role::Ensures(k) => (9, k),
            Role::Invariant(k) => (10, k),
            Role::Measure(k) => (11, k),
            Role::Smaller => (12, 0),
        };
        let (ak, a) = match self.at {
            None => (0, 0),
            Some(Point::Return(s)) => (1, s.0),
            Some(Point::End) => (2, 0),
        };
        // The three kinds, a byte each, from the top: no bit of one is another's.
        [u32::from_be_bytes([bk, rk, ak, 0]), b, u32::from(r), a]
    }

    /// The identity [`CheckId::encode`] wrote, and none for words it never writes.
    pub fn decode(words: [u32; 4]) -> Option<CheckId> {
        let [kinds, b, r, a] = words;
        let [bk, rk, ak, _] = kinds.to_be_bytes();
        let k = u16::try_from(r).ok()?;
        let by = match bk {
            0 => Performer::Expr(ExprId(b)),
            1 => Performer::Stmt(StmtId(b)),
            2 => Performer::End,
            _ => return None,
        };
        let role = match rk {
            0 => Role::Result,
            1 => Role::Divisor,
            2 => Role::Shift,
            3 => Role::Index,
            4 => Role::IndexAgain,
            5 => Role::Lands,
            6 => Role::Refines,
            7 => Role::Back,
            8 => Role::Requires(k),
            9 => Role::Ensures(k),
            10 => Role::Invariant(k),
            11 => Role::Measure(k),
            12 => Role::Smaller,
            _ => return None,
        };
        let at = match ak {
            0 => None,
            1 => Some(Point::Return(StmtId(a))),
            2 => Some(Point::End),
            _ => return None,
        };
        let id = CheckId { by, role, at };
        (id.encode() == words).then_some(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every identity reads back as it was written, and words no identity writes read as none.
    #[test]
    fn test_a_check_id_reads_back_as_it_was_written() {
        let bys = [
            Performer::Expr(ExprId(7)),
            Performer::Stmt(StmtId(u32::MAX)),
            Performer::End,
        ];
        let roles = [
            Role::Result,
            Role::Divisor,
            Role::Shift,
            Role::Index,
            Role::IndexAgain,
            Role::Lands,
            Role::Refines,
            Role::Back,
            Role::Requires(3),
            Role::Ensures(u16::MAX),
            Role::Invariant(0),
            Role::Measure(1),
            Role::Smaller,
        ];
        let ats = [None, Some(Point::Return(StmtId(2))), Some(Point::End)];
        let mut seen = std::collections::HashSet::new();
        for by in bys {
            for role in roles {
                for at in ats {
                    let id = CheckId::new(by, role, at);
                    assert_eq!(CheckId::decode(id.encode()), Some(id));
                    assert!(seen.insert(id.encode()), "{:?}", id);
                    assert_eq!(id.site(), CheckId::new(by, role, None));
                }
            }
        }
        assert_eq!(CheckId::decode([3 << 24, 0, 0, 0]), None);
        assert_eq!(CheckId::decode([0, 0, 1, 0]), None);
    }
}
