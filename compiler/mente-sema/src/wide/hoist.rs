//! The fixes of `E0222` (`core-calculus.md`, item 4): each binds one expression to a 128-bit type
//! ahead of the statement that computes it, or inside the arm or the body that does, and is
//! offered only where the program then gives the value it gave. Whatever is not known here to
//! keep the value denies the fix:
//!
//! - Everything evaluated before the expression, from the start of its statement, arm or body, is
//!   steady ([`Wide::is_steady`]): it writes nothing, always ends, and reads nothing the
//!   expression writes. So nothing tells whether the expression runs before it or after it, and
//!   the expression always ran.
//! - The new type changes the value of no literal, whose type comes from the expression around it
//!   (item 5), and leaves every operation around it checked as it was, or checked at its
//!   operator where it was computed exactly ([`Wide::keeps_types`]).
//!
//! What a fix can add is a trap: at the binding, for a value its type does not hold, or where the
//! new type is now what a value is checked against. It never gives another value.

use std::rc::Rc;

use mente_syntax::checks::Performer;
use mente_syntax::diagnostics::{line_col, Applicability, Edit, Fix};
use mente_syntax::tree::{
    Arg, ArmBody, AssignOp, BinaryOp, ExprId, ExprKind, Holder, Holders, Payload, StmtId, StmtKind,
    UnaryOp,
};
use mente_syntax::Span;

use super::{arithmetic, line_before, may_be_negative, Arith, Range, Wide};
use crate::check::Typing;
use crate::conditions::{extent, written};
use crate::ends::{self, Last, Typed};
use crate::names::BindingId;
use crate::types::checked::{self, Check};
use crate::types::{Int, IntTy, Ty};

/// Where the binding of an expression goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Region {
    /// Before the statement.
    Statement(StmtId),
    /// Into the expression that is an arm of a `match`, made a block, so that the arm alone
    /// computes it.
    Arm(ExprId),
    /// Into the function's expression body, made a block.
    Body(ExprId),
}

/// Where a value whose type changed goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Goes {
    /// It is narrowed, compared or dropped: no type past this expression depends on it.
    Lands(ExprId),
    /// Into the value of this expression, whose type changed with it.
    Into(ExprId),
}

impl Wide<'_> {
    /// The fix that binds `e` to `to` before what computes it; none where no binding can be
    /// written there, or where it might change the program's value.
    pub(super) fn binding(&mut self, e: ExprId, to: &Ty) -> Option<Fix> {
        let region = self.region(e)?;
        if !self.keeps_types(e, to) {
            return None;
        }
        let bound = extent(self.tree, self.src, e);
        let text = self.src.get(bound.0..bound.1)?;
        let name = self.fresh(e);
        // A line break ends a statement outside parentheses.
        let value = if text.contains('\n') {
            format!("({text})")
        } else {
            text.to_string()
        };
        let line = format!("val {}: {} = {}", name, to.spelling(), value);
        let (edits, place) = match region {
            Region::Statement(s) => {
                let insert = line_before(self.src, self.statement_start(s), &line)?;
                (vec![insert, self.edit(bound, name.clone())], "first")
            }
            Region::Arm(arm) => {
                let at = written(self.tree, self.src, arm);
                let before = self.src.get(..at.0)?;
                let indent: String = before
                    .get(before.rfind('\n').map_or(0, |i| i + 1)..)?
                    .chars()
                    .take_while(|c| *c == ' ' || *c == '\t')
                    .collect();
                let block = self.block(&indent, &line, at, bound, &name)?;
                (vec![self.edit(at, block)], "in its arm")
            }
            Region::Body(body) => {
                let at = written(self.tree, self.src, body);
                let equals = self.src.get(..at.0)?.rfind('=')?;
                let block = self.block("", &line, at, bound, &name)?;
                (vec![self.edit((equals, at.1), block)], "first")
            }
        };
        let fix = Fix {
            message: format!("bind `{}` to `{}: {}` {}", text, name, to.spelling(), place),
            applicability: Applicability::Suggestion,
            edits,
        };
        self.given.push(name);
        Some(fix)
    }

    /// The block that declares `line` and then gives the source `at` with `bound` in it replaced
    /// by `name`.
    fn block(
        &self,
        indent: &str,
        line: &str,
        at: (usize, usize),
        bound: (usize, usize),
        name: &str,
    ) -> Option<String> {
        let before = self.src.get(at.0..bound.0)?;
        let after = self.src.get(bound.1..at.1)?;
        Some(format!(
            "{{\n{indent}  {line}\n{indent}  {before}{name}{after}\n{indent}}}"
        ))
    }

    fn edit(&self, (start, end): (usize, usize), replacement: String) -> Edit {
        let (line, col) = line_col(self.src, start);
        Edit {
            span: Span {
                start,
                end,
                line: line as u32,
                col: col as u32,
            },
            replacement,
        }
    }

    /// Where the statement `s` starts, the parentheses its expression starts with included.
    fn statement_start(&self, s: StmtId) -> usize {
        let stmt = self.tree.stmt(s);
        match stmt.kind {
            StmtKind::Expr(e) => written(self.tree, self.src, e).0,
            StmtKind::Binding { .. }
            | StmtKind::Assign { .. }
            | StmtKind::While { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Return(_)
            | StmtKind::Break
            | StmtKind::Continue
            | StmtKind::Discard(_) => stmt.span.start,
        }
    }

    /// What holds each node of the tree, read once.
    fn holders(&mut self) -> Rc<Holders> {
        let tree = self.tree;
        self.holders
            .get_or_insert_with(|| Rc::new(tree.holders()))
            .clone()
    }

    /// Where a binding of `e` goes, when `e` runs there each time, and nothing tells whether it
    /// runs before or after what now runs before it; none for the condition or a clause of a
    /// loop, which runs every round, and for a function's contract.
    fn region(&mut self, e: ExprId) -> Option<Region> {
        let writes = self.writes(e);
        let holders = self.holders();
        let mut x = e;
        loop {
            let (before, region) = match holders.exprs[x.0 as usize] {
                None => return (self.body == Some(x)).then_some(Region::Body(x)),
                Some(Holder::Expr(p)) => {
                    if self.arms(p).contains(&ArmBody::Expr(x)) {
                        return Some(Region::Arm(x));
                    }
                    let before = self.before_in(p, x)?;
                    x = p;
                    (before, None)
                }
                Some(Holder::Stmt(s)) => {
                    let before = self.before_in_statement(s, x)?;
                    (before, Some(Region::Statement(s)))
                }
            };
            for y in before {
                if !self.is_steady(y, &writes) {
                    return None;
                }
            }
            if region.is_some() {
                return region;
            }
        }
    }

    /// The bodies of the arms of `p`, none for an expression that is not a `match`.
    fn arms(&self, p: ExprId) -> Vec<ArmBody> {
        match &self.tree.expr(p).kind {
            ExprKind::Match { arms, .. } => arms.iter().map(|a| a.body).collect(),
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
            | ExprKind::If { .. }
            | ExprKind::Error => Vec::new(),
        }
    }

    /// The bindings an evaluation of `e` may write: the root of each place it passes as `mut` or
    /// assigns.
    fn writes(&self, e: ExprId) -> Vec<BindingId> {
        let inside = self.tree.subtree(e);
        let mut places: Vec<ExprId> = Vec::new();
        for x in inside.exprs {
            places.extend(self.args(x).iter().filter(|a| a.is_mut).map(|a| a.value));
        }
        for s in inside.stmts {
            match &self.tree.stmt(s).kind {
                StmtKind::Assign { place, .. } => places.push(*place),
                StmtKind::Binding { .. }
                | StmtKind::While { .. }
                | StmtKind::Guard { .. }
                | StmtKind::Return(_)
                | StmtKind::Break
                | StmtKind::Continue
                | StmtKind::Discard(_)
                | StmtKind::Expr(_) => {}
            }
        }
        places
            .into_iter()
            .filter_map(|p| {
                let (root, _) = self.place(p);
                self.resolution.names[root.0 as usize]
            })
            .collect()
    }

    /// The arguments of the call `x`; a variant built by position is an error of its own.
    fn args(&self, x: ExprId) -> &[Arg] {
        match &self.tree.expr(x).kind {
            ExprKind::Call { args, .. } => args,
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => &[],
        }
    }

    /// The root of the place `p`, and the indexes written in it, which an assignment to it
    /// evaluates.
    fn place(&self, p: ExprId) -> (ExprId, Vec<ExprId>) {
        let mut indexes = Vec::new();
        let mut at = p;
        loop {
            match &self.tree.expr(at).kind {
                ExprKind::Index { base, index } => {
                    indexes.push(*index);
                    at = *base;
                }
                ExprKind::Field { base, .. } => at = *base,
                ExprKind::Int { .. }
                | ExprKind::Bool(_)
                | ExprKind::Name(_)
                | ExprKind::Todo(_)
                | ExprKind::Unreachable(_)
                | ExprKind::Unary { .. }
                | ExprKind::Binary { .. }
                | ExprKind::Call { .. }
                | ExprKind::Construct { .. }
                | ExprKind::Variant { .. }
                | ExprKind::Match { .. }
                | ExprKind::Array(_)
                | ExprKind::Repeat { .. }
                | ExprKind::If { .. }
                | ExprKind::Error => return (at, indexes),
            }
        }
    }

    /// What `p` evaluates before the expression `x` it holds (`core-calculus.md`, items 7 and
    /// 10); none where it may not evaluate `x`, or may trap by itself before it does.
    fn before_in(&mut self, p: ExprId, x: ExprId) -> Option<Vec<ExprId>> {
        let first = |e: ExprId| (e == x).then(Vec::new);
        match &self.tree.expr(p).kind {
            ExprKind::Unary { .. } | ExprKind::Field { .. } | ExprKind::Repeat { .. } => {
                Some(Vec::new())
            }
            ExprKind::Binary { op, lhs, .. } => match op {
                // The right side may not run.
                BinaryOp::And | BinaryOp::Or => first(*lhs),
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
                | BinaryOp::Rem => first(*lhs).or_else(|| Some(vec![*lhs])),
            },
            ExprKind::Index { base, .. } => first(*base).or_else(|| Some(vec![*base])),
            // Every argument is evaluated before the first is narrowed.
            ExprKind::Call { args, .. } => Some(
                args.iter()
                    .map(|a| a.value)
                    .take_while(|a| *a != x)
                    .collect(),
            ),
            // Each field is narrowed before the next is evaluated.
            ExprKind::Construct { fields, .. } => first(fields.first()?.value),
            ExprKind::Variant { payload, .. } => match payload {
                Payload::Named(fields) => first(fields.first()?.value),
                Payload::None | Payload::Positional(_) => None,
            },
            ExprKind::Array(items) => {
                let before: Vec<ExprId> = items.iter().copied().take_while(|i| *i != x).collect();
                self.keeps_elements(p, &before).then_some(before)
            }
            // An arm that is an expression is a region of its own, and one that is a block holds
            // statements.
            ExprKind::Match { .. } => Some(Vec::new()),
            ExprKind::If { cond, .. } => first(*cond),
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Error => None,
        }
    }

    /// What the statement `s` evaluates before the expression `x` it holds, each time it runs;
    /// none for a loop, which evaluates its condition and its clauses every round.
    fn before_in_statement(&self, s: StmtId, x: ExprId) -> Option<Vec<ExprId>> {
        match &self.tree.stmt(s).kind {
            StmtKind::Assign { place, op, .. } => Some(if *place == x {
                Vec::new()
            } else {
                match op {
                    // A plain assignment evaluates its place's indexes, and checks them after
                    // the value; it does not read the place.
                    AssignOp::Set => self.place(*place).1,
                    AssignOp::Compound(_) => vec![*place],
                }
            }),
            StmtKind::Binding { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Return(_)
            | StmtKind::Discard(_)
            | StmtKind::Expr(_) => Some(Vec::new()),
            StmtKind::While { .. } | StmtKind::Break | StmtKind::Continue => None,
        }
    }

    /// Whether an evaluation of `y` writes nothing, always ends, with no trap, and reads none of
    /// `writes`: a literal, a name, and what is computed from them exactly.
    fn is_steady(&mut self, y: ExprId, writes: &[BindingId]) -> bool {
        let tree = self.tree;
        tree.subtree(y)
            .exprs
            .into_iter()
            .all(|x| match &tree.expr(x).kind {
                ExprKind::Int { .. } | ExprKind::Bool(_) | ExprKind::Field { .. } => true,
                ExprKind::Name(_) => {
                    self.resolution.names[x.0 as usize].is_some_and(|b| !writes.contains(&b))
                }
                ExprKind::Unary { op, .. } => match op {
                    UnaryOp::Neg => self.is_exact(x),
                    UnaryOp::Not => true,
                    UnaryOp::BitNot => false,
                },
                ExprKind::Binary { op, .. } => match op {
                    BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul => self.is_exact(x),
                    BinaryOp::Or
                    | BinaryOp::And
                    | BinaryOp::Eq
                    | BinaryOp::Ne
                    | BinaryOp::Lt
                    | BinaryOp::Le
                    | BinaryOp::Gt
                    | BinaryOp::Ge => true,
                    // A divisor of 0, a shift's amount or an operand outside its type traps.
                    BinaryOp::Div
                    | BinaryOp::Rem
                    | BinaryOp::BitOr
                    | BinaryOp::BitXor
                    | BinaryOp::BitAnd
                    | BinaryOp::Shl
                    | BinaryOp::Shr => false,
                },
                ExprKind::Array(items) => self.keeps_elements(x, items),
                ExprKind::Repeat { value, .. } => self.keeps_elements(x, &[*value]),
                ExprKind::Todo(_)
                | ExprKind::Unreachable(_)
                | ExprKind::Index { .. }
                | ExprKind::Call { .. }
                | ExprKind::Construct { .. }
                | ExprKind::Variant { .. }
                | ExprKind::Match { .. }
                | ExprKind::If { .. }
                | ExprKind::Error => false,
            })
    }

    /// Whether the arithmetic operation `x` is computed exactly, within 128 bits, with no check
    /// of its own.
    fn is_exact(&mut self, x: ExprId) -> bool {
        checked::at_operator(self.tree, self.typing, Performer::Expr(x)) == Check::Not
            && self.range(x).is_some()
    }

    /// Whether the array `p` holds each of its elements `items` with no trap: it keeps them
    /// exact until it lands, or its one element type holds every value they may have.
    fn keeps_elements(&mut self, p: ExprId, items: &[ExprId]) -> bool {
        bottom(&self.typing.exprs[p.0 as usize])
            .is_none_or(|t| items.iter().all(|i| self.lies_in(*i, t)))
    }

    /// Whether every integer the value `e` holds is one of type `t`.
    fn lies_in(&mut self, e: ExprId, t: IntTy) -> bool {
        self.hull_of(e)
            .is_some_and(|h| h.is_none_or(|r| r.lies_in(t)))
    }

    /// Whether the program computes what it did once `e` has the type `to`: `e` may have a value
    /// of that type, no literal takes another type where its type decides its value, and each
    /// operation the new type reaches is checked as [`Wide::keeps_check`] says.
    fn keeps_types(&mut self, e: ExprId, to: &Ty) -> bool {
        let held = bottom(to).map(Range::of);
        if let (Some(held), Some(r)) = (held, self.hull_of(e).flatten()) {
            if r.hi < held.lo || r.lo > held.hi {
                return false;
            }
        }
        // Within `e` a literal loses the type it took from around it.
        if self.needs_a_literals_type(e) {
            return false;
        }
        let mut after = self
            .after
            .take()
            .unwrap_or_else(|| Box::new(self.typing.clone()));
        let mut changed = vec![e];
        after.exprs[e.0 as usize] = to.clone();
        let kept = self.follow(e, &mut after, &mut changed);
        for x in changed {
            after.exprs[x.0 as usize] = self.typing.exprs[x.0 as usize].clone();
        }
        self.after = Some(after);
        kept
    }

    /// Whether every expression `e` gives its value to keeps its meaning under the types
    /// `after`, which hold `e`'s new one; writes theirs there as it goes, and into `changed`.
    fn follow(&mut self, e: ExprId, after: &mut Typing, changed: &mut Vec<ExprId>) -> bool {
        let holders = self.holders();
        let mut x = e;
        while after.exprs[x.0 as usize] != self.typing.exprs[x.0 as usize] {
            let goes = match holders.exprs[x.0 as usize] {
                // The function's result, which states its type.
                None => Some(Goes::Lands(x)),
                Some(Holder::Expr(p)) => self.goes_through(e, x, p, after),
                Some(Holder::Stmt(s)) => self.goes_from(e, x, s, &holders, after),
            };
            match goes {
                None => return false,
                Some(Goes::Lands(root)) => return !self.needs_a_literals_type(root),
                Some(Goes::Into(p)) => {
                    changed.push(p);
                    x = p;
                }
            }
        }
        // `x` has the type it had, and what is around it with it; the literals inside it may not.
        !self.needs_a_literals_type(x)
    }

    /// Whether an operation inside `root` works in the type its literals take, which decides its
    /// value: `~`, a bit operation or a shift of literals alone.
    fn needs_a_literals_type(&self, root: ExprId) -> bool {
        self.tree.subtree(root).exprs.into_iter().any(|x| {
            self.typing.literals[x.0 as usize].is_some()
                && match &self.tree.expr(x).kind {
                    ExprKind::Unary { op, .. } => match op {
                        UnaryOp::BitNot => true,
                        UnaryOp::Neg | UnaryOp::Not => false,
                    },
                    ExprKind::Binary { op, .. } => Arith::of(*op).is_none(),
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
                    | ExprKind::Error => false,
                }
        })
    }

    /// Where the value of `x`, whose type changed, goes in the expression `p` that holds it,
    /// whose own new type it writes into `after`; none where the change might tell.
    fn goes_through(
        &mut self,
        e: ExprId,
        x: ExprId,
        p: ExprId,
        after: &mut Typing,
    ) -> Option<Goes> {
        let int = |after: &Typing, x: ExprId| after.exprs[x.0 as usize].as_int();
        let ty = match &self.tree.expr(p).kind {
            ExprKind::Unary { op, operand } => match op {
                UnaryOp::Neg => {
                    if !self.keeps_check(e, Performer::Expr(p), None, (*operand, None), after) {
                        return None;
                    }
                    after.exprs[operand.0 as usize].clone()
                }
                UnaryOp::BitNot | UnaryOp::Not => return None,
            },
            ExprKind::Binary { op, lhs, rhs } => match op {
                BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Rem => {
                    let operands = (*lhs, Some(*rhs));
                    if !self.keeps_check(e, Performer::Expr(p), Arith::of(*op), operands, after) {
                        return None;
                    }
                    Ty::Int(int(after, *lhs)?.join(int(after, *rhs)?))
                }
                // Compared exactly; literals alone on the other side take the new type, which
                // must hold them.
                BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge => {
                    let other = if x == *lhs { *rhs } else { *lhs };
                    let held = !int(after, other)?.is_literal()
                        || self
                            .range(other)
                            .zip(int(after, x)?.holder())
                            .is_some_and(|(r, t)| r.lies_in(t));
                    return held.then_some(Goes::Lands(p));
                }
                // An amount is read as a value; what is shifted gives the operation its type.
                BinaryOp::Shl | BinaryOp::Shr => return (x == *rhs).then_some(Goes::Lands(x)),
                BinaryOp::Or
                | BinaryOp::And
                | BinaryOp::BitOr
                | BinaryOp::BitXor
                | BinaryOp::BitAnd => return None,
            },
            ExprKind::Index { index, .. } => return (x == *index).then_some(Goes::Lands(x)),
            // Narrowed into the parameter's or the field's type. A `mut` argument is a place,
            // which gives its value to nothing here.
            ExprKind::Call { .. } | ExprKind::Construct { .. } | ExprKind::Variant { .. } => {
                return Some(Goes::Lands(x));
            }
            // An array of one type narrows its elements into it as it is built: neither the type
            // it has nor the one it takes may stop one there.
            ExprKind::Array(items) => {
                if !self.keeps_elements(p, items) {
                    return None;
                }
                let elem = joined(after, items)?;
                let mut others = items.iter().filter(|i| **i != x);
                if bottom(&elem).is_some_and(|t| others.any(|i| !self.lies_in(*i, t))) {
                    return None;
                }
                Ty::Array(items.len() as u128, Box::new(elem))
            }
            ExprKind::If { otherwise, .. } => {
                if otherwise.is_none() {
                    return None;
                }
                self.met(after, p)?
            }
            ExprKind::Match { scrutinee, .. } => {
                // Its arms' patterns are read in its type.
                if x == *scrutinee {
                    return None;
                }
                self.met(after, p)?
            }
            ExprKind::Repeat { .. }
            | ExprKind::Field { .. }
            | ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Error => return None,
        };
        after.exprs[p.0 as usize] = ty;
        Some(Goes::Into(p))
    }

    /// The type of `p`, an `if` or a `match`, under the types `after`: what types its branches or
    /// its arms (`ends::Branch::typed`), joined. None where a value of literals alone, which takes
    /// that type, lies outside it.
    fn met(&mut self, after: &Typing, p: ExprId) -> Option<Ty> {
        let values: Vec<ExprId> = ends::branches(self.tree, p)
            .iter()
            .filter_map(|b| match b.typed() {
                Typed::By(v) => Some(v),
                Typed::Unit | Typed::None => None,
            })
            .collect();
        let ty = joined(after, &values)?;
        let outside = bottom(&ty).is_some_and(|t| {
            values.iter().any(|v| {
                integers(&self.typing.exprs[v.0 as usize]).is_some_and(Int::is_literal)
                    && !self.lies_in(*v, t)
            })
        });
        (!outside).then_some(ty)
    }

    /// Where the value of `x`, whose type changed, goes from the statement `s` that holds it, as
    /// [`Wide::goes_through`] says.
    fn goes_from(
        &mut self,
        e: ExprId,
        x: ExprId,
        s: StmtId,
        holders: &Holders,
        after: &mut Typing,
    ) -> Option<Goes> {
        match &self.tree.stmt(s).kind {
            // A binding that states no type takes its value's.
            StmtKind::Binding { ty, .. } => ty.is_some().then_some(Goes::Lands(x)),
            StmtKind::Return(_) | StmtKind::Discard(_) => Some(Goes::Lands(x)),
            StmtKind::Assign { place, op, .. } => match op {
                AssignOp::Set => Some(Goes::Lands(x)),
                AssignOp::Compound(op) => match op {
                    BinaryOp::Add
                    | BinaryOp::Sub
                    | BinaryOp::Mul
                    | BinaryOp::Div
                    | BinaryOp::Rem => {
                        let operands = (*place, Some(x));
                        self.keeps_check(e, Performer::Stmt(s), Arith::of(*op), operands, after)
                            .then_some(Goes::Lands(x))
                    }
                    BinaryOp::Shl | BinaryOp::Shr => Some(Goes::Lands(x)),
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
                    | BinaryOp::BitAnd => None,
                },
            },
            // The value of the block it ends, and so of what holds the block.
            StmtKind::Expr(_) => {
                let block = holders.stmts[s.0 as usize]?;
                if ends::last(self.tree, block) != Last::Expr(x) {
                    return None;
                }
                match holders.blocks[block.0 as usize] {
                    None => Some(Goes::Lands(x)),
                    Some(Holder::Expr(p)) => self.goes_through(e, x, p, after),
                    Some(Holder::Stmt(_)) => None,
                }
            }
            StmtKind::While { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Break
            | StmtKind::Continue => None,
        }
    }

    /// Whether the arithmetic `by`, on `a` and `b`, or of `-a`, gives what it gives now, or traps,
    /// under the types `after` and under those of every fix that follows this one. Two facts hold
    /// along such a chain: an operation once checked against a type stays checked against it, and
    /// one computed exactly, or an `E0222` of its own, gives its exact value or traps.
    fn keeps_check(
        &mut self,
        e: ExprId,
        by: Performer,
        op: Option<Arith>,
        (a, b): (ExprId, Option<ExprId>),
        after: &Typing,
    ) -> bool {
        let now = checked::at_operator(self.tree, self.typing, by);
        match (now, checked::at_operator(self.tree, after, by)) {
            // The same check of the same exact value: the same result, or the same trap.
            (Check::At(was), Check::At(is)) => was.against == is.against,
            // The trap of a value outside the type would be lost.
            (Check::At(_), Check::Not) => false,
            // So it would by the next fix, which chooses either type for the pair.
            (Check::At(_), Check::Refused(_)) => false,
            // A pair has no type of its own: a check against either gives the exact value or
            // traps, and so does the pair another binding leaves, whichever fix ends it.
            (Check::Refused(_), Check::At(_) | Check::Not | Check::Refused(_)) => true,
            // The exact value, before and after.
            (Check::Not, Check::Not) => true,
            // The next fix chooses a type for the pair, whose check gives the exact value or
            // traps.
            (Check::Not, Check::Refused(_)) => true,
            // The exact value, or a trap: refused here where the check could trap on a negative
            // value, which a binding to an `i128` would keep.
            (Check::Not, Check::At(is)) => {
                if is.against.signed {
                    return true;
                }
                // `e` has the values it had; an operand around it is now checked against the
                // new type itself.
                let mut range = |x: ExprId| {
                    let i = x.0 as usize;
                    if x != e && after.exprs[i] != self.typing.exprs[i] {
                        Some(Range::of(is.against))
                    } else {
                        self.range(x)
                    }
                };
                match (op, range(a), b.and_then(&mut range)) {
                    (Some(op), Some(ra), Some(rb)) => !arithmetic(op, ra, rb)
                        .map_or_else(|| may_be_negative(op, ra, rb), |r| r.lo.neg),
                    (Some(_) | None, _, _) => false,
                }
            }
        }
    }
}

/// The type the values `of` have together under the types `after`, as the checker joins them.
fn joined(after: &Typing, of: &[ExprId]) -> Option<Ty> {
    of.iter()
        .try_fold(Ty::Any, |t, e| t.join(&after.exprs[e.0 as usize]))
}

/// The type an operation takes the integers at the bottom of `t`'s arrays as, none for a type of
/// none, for literals alone and for a mix no type holds.
fn bottom(t: &Ty) -> Option<IntTy> {
    integers(t).and_then(Int::operand_type)
}

/// The integers at the bottom of `t`'s arrays, none for a type that holds none.
fn integers(t: &Ty) -> Option<Int> {
    let mut t = t;
    loop {
        match t {
            Ty::Array(_, elem) => t = elem,
            Ty::Int(_) | Ty::Bool | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit | Ty::Any => {
                return t.as_int()
            }
        }
    }
}
