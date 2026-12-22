//! What running a part of a function reads, writes and may do with control: the one definition
//! the checker reads wherever a fix moves, removes or repeats code.
//!
//! It follows the order of evaluation the syntax tree states ([`Tree::evaluated`],
//! `core-calculus.md`, items 7 and 10), so that a place an assignment names is written and not
//! read. It works from the shape of the code alone, before any type is known, and errs on the
//! side of more: a node that traps on some value may trap, whatever Tier 1 proves of its
//! operands. The reference interpreter and the independent SMT encoding never read it; a test
//! holds it to what the interpreter does on generated programs (`mente-cli`, `mir_run::differential::order`),
//! as far as a run can show it: that a node may trap or leave where one does, and writes what
//! one changes. The tests here hold the rest, node by node.

use mente_syntax::tree::{
    BinaryOp, Body, Control, ExprId, ExprKind, Leave, Site, Step, StmtId, StmtKind, Tree, UnaryOp,
};

/// What running some code does besides giving a value.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Effects {
    /// The names whose bindings it reads, each where it stands. A refinement in a type it
    /// lands in reads bindings too, which are never ones that change (`E0209`).
    pub reads: Vec<ExprId>,
    /// The places it writes, each where it stands: an assignment's and a `mut` argument's.
    pub writes: Vec<ExprId>,
    /// Whether it may stop the run with a trap.
    pub traps: bool,
    /// Whether it may leave other than by a trap: by a `return`, or by a `break` or a
    /// `continue` of a loop outside it.
    pub leaves: bool,
    /// Whether it may never end.
    pub endless: bool,
}

/// What the node `at` does by itself, apart from the expressions and blocks it holds.
pub fn of_node(tree: &Tree, at: Site) -> Effects {
    let mut out = Effects::default();
    for step in tree.evaluated(at) {
        match step {
            // What these evaluate are nodes of their own.
            Step::Operand(_) | Step::Indexes(_) | Step::Region(_) => {}
            Step::Reads(place) => {
                let (root, indexes) = tree.place(place);
                out.reads.push(root);
                out.traps |= !indexes.is_empty();
            }
            Step::Lands(_) => out.traps = true,
            Step::Writes(place) => {
                out.writes.push(place);
                out.traps = true;
            }
            Step::Acts => match at {
                Site::Expr(e) => out.acts(tree, e),
                Site::Stmt(s) => out.traps |= computes(&tree.stmt(s).kind),
            },
        }
    }
    let control = match at {
        Site::Expr(e) => tree.expr(e).kind.control(),
        Site::Stmt(s) => tree.stmt(s).kind.control(),
    };
    match control {
        Control::Goes => {}
        Control::Traps => out.traps = true,
        Control::Leaves(_) => out.leaves = true,
        // A loop checks its clauses itself, each round.
        Control::Loops => {
            out.endless = true;
            out.traps = true;
        }
    }
    out
}

impl Effects {
    /// Adds what the expression `e` does with the values of its operands.
    fn acts(&mut self, tree: &Tree, e: ExprId) {
        match &tree.expr(e).kind {
            ExprKind::Name(_) => self.reads.push(e),
            ExprKind::Unary { op, .. } => match op {
                UnaryOp::Neg | UnaryOp::BitNot => self.traps = true,
                UnaryOp::Not => {}
            },
            ExprKind::Binary { op, .. } => match op {
                BinaryOp::BitOr
                | BinaryOp::BitXor
                | BinaryOp::BitAnd
                | BinaryOp::Shl
                | BinaryOp::Shr
                | BinaryOp::Add
                | BinaryOp::Sub
                | BinaryOp::Mul
                | BinaryOp::Div
                | BinaryOp::Rem => self.traps = true,
                BinaryOp::Or
                | BinaryOp::And
                | BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge => {}
            },
            ExprKind::Index { .. } => self.traps = true,
            ExprKind::Call { .. } => {
                self.traps = true;
                self.endless = true;
            }
            // `todo` and `unreachable` trap by their control, which `of_node` reads.
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Field { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => {}
        }
    }

    /// Whether running this and nothing else leaves no trace but its value: it writes nothing,
    /// always ends, cannot trap and cannot leave.
    pub fn is_silent(&self) -> bool {
        self.writes.is_empty() && !self.traps && !self.leaves && !self.endless
    }
}

/// Whether a statement of this kind computes an operator of its own, which may trap.
fn computes(kind: &StmtKind) -> bool {
    match kind {
        StmtKind::Assign { .. } => true,
        StmtKind::Binding { .. }
        | StmtKind::While { .. }
        | StmtKind::Guard { .. }
        | StmtKind::Return(_)
        | StmtKind::Break
        | StmtKind::Continue
        | StmtKind::Discard(_)
        | StmtKind::Expr(_) => false,
    }
}

/// Each node that runs when `root` does, or may, with what it does by itself. The nodes of a
/// place that is written are none of them: only its indexes are evaluated.
fn nodes(tree: &Tree, root: Body) -> Vec<(Site, Effects)> {
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(part) = stack.pop() {
        let sites: Vec<Site> = match part {
            Body::Expr(e) => vec![Site::Expr(e)],
            Body::Block(b) => tree.block(b).stmts.iter().map(|&s| Site::Stmt(s)).collect(),
        };
        for at in sites {
            for step in tree.evaluated(at) {
                match step {
                    Step::Operand(e) => stack.push(Body::Expr(e)),
                    Step::Indexes(p) => stack.extend(tree.place(p).1.into_iter().map(Body::Expr)),
                    Step::Region(part) => stack.push(part),
                    Step::Reads(_) | Step::Lands(_) | Step::Acts | Step::Writes(_) => {}
                }
            }
            out.push((at, of_node(tree, at)));
        }
    }
    out
}

/// The places running `root` may write, in the order of the text: the place of each assignment
/// and of each `mut` argument in it and in every block it holds.
pub fn writes(tree: &Tree, root: Body) -> Vec<ExprId> {
    let mut out: Vec<ExprId> = nodes(tree, root)
        .into_iter()
        .flat_map(|(_, node)| node.writes)
        .collect();
    out.sort_by_key(|&e| tree.expr(e).span.start);
    out
}

/// What running `root` may do, everything it holds included. `targets` is the tree's
/// [`Tree::loop_targets`]. The reads and the writes stand in the order of the text.
pub fn of(tree: &Tree, root: Body, targets: &[Option<StmtId>]) -> Effects {
    let mut out = Effects::default();
    let mut inside: Vec<StmtId> = Vec::new();
    for (at, node) in nodes(tree, root) {
        out.reads.extend(node.reads);
        out.writes.extend(node.writes);
        out.traps |= node.traps;
        out.endless |= node.endless;
        match at {
            Site::Stmt(s) => inside.push(s),
            Site::Expr(_) => {}
        }
    }
    out.leaves |= inside.iter().any(|&s| match tree.stmt(s).kind.control() {
        Control::Leaves(Leave::Return) => true,
        Control::Leaves(Leave::Break | Leave::Continue) => {
            !targets[s.0 as usize].is_some_and(|t| inside.contains(&t))
        }
        Control::Goes | Control::Traps | Control::Loops => false,
    });
    for places in [&mut out.reads, &mut out.writes] {
        places.sort_by_key(|&e| tree.expr(e).span.start);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The effects of the statement `body`, as one line: what it reads, what it writes, and
    /// `traps`, `leaves` and `endless` where it may.
    fn shown(body: &str) -> String {
        let src = format!(
            "module m\npub fn d(x: i32) -> i32 {{\nif true {{\n{}\n}}\n}}\n",
            body
        );
        let module = mente_syntax::parse_module(&src).unwrap();
        let p = mente_syntax::parse_bodies(&src, &module).remove(0);
        assert!(p.errors.is_empty(), "{}: {:?}", body, p.errors);
        let f = p.syntax.unwrap();
        let (tree, targets) = (&f.tree, f.tree.loop_targets());
        let Some(Body::Block(b)) = f.body else {
            panic!("{}", body)
        };
        let StmtKind::Expr(e) = tree.stmt(tree.block(b).stmts[0]).kind else {
            panic!("{}", body)
        };
        let out = of(tree, Body::Expr(e), &targets);
        let at = |places: &[ExprId]| -> String {
            let texts = places.iter().map(|&e| {
                let s = tree.expr(e).span;
                &src[s.start..s.end]
            });
            texts.collect::<Vec<_>>().join(" ")
        };
        let mut line = format!("{} | {} |", at(&out.reads), at(&out.writes));
        for (flag, name) in [
            (out.traps, " traps"),
            (out.leaves, " leaves"),
            (out.endless, " endless"),
        ] {
            if flag {
                line.push_str(name);
            }
        }
        line
    }

    /// Each kind of node does what its row says and no more: a discarded value lands nowhere,
    /// so that a row shows the value alone.
    #[test]
    fn test_each_node_reads_writes_and_leaves_as_its_kind_says() {
        for (body, want) in [
            ("_ = 1", " |  |"),
            ("_ = true", " |  |"),
            ("_ = x", "x |  |"),
            ("_ = not x", "x |  |"),
            ("_ = -x", "x |  | traps"),
            ("_ = ~x", "x |  | traps"),
            ("_ = x == y and x < y or x != y", "x y x y x y |  |"),
            ("_ = x <= y and x > y or x >= y", "x y x y x y |  |"),
            ("_ = x + y", "x y |  | traps"),
            ("_ = x - y", "x y |  | traps"),
            ("_ = x * y", "x y |  | traps"),
            ("_ = x / y", "x y |  | traps"),
            ("_ = x % y", "x y |  | traps"),
            ("_ = x & y", "x y |  | traps"),
            ("_ = x | y", "x y |  | traps"),
            ("_ = x ^ y", "x y |  | traps"),
            ("_ = x << y", "x y |  | traps"),
            ("_ = x >> y", "x y |  | traps"),
            ("_ = a.f", "a |  |"),
            ("_ = a[x]", "a x |  | traps"),
            ("_ = f()", " |  | traps endless"),
            ("_ = f(x, mut a[y].b)", "x a y | a[y].b | traps endless"),
            ("_ = f(mut a.b, y)", "a y | a.b | traps endless"),
            ("_ = [x, y]", "x y |  | traps"),
            ("_ = todo(\"later\")", " |  | traps"),
            ("_ = unreachable(\"never\")", " |  | traps"),
            ("_ = if x > y { a } else { b }", "x y a b |  |"),
            (
                "_ = if x > y { return 1 } else { b }",
                "x y b |  | traps leaves",
            ),
            ("val c: i32 = x", "x |  | traps"),
            ("a = x", "x | a | traps"),
            ("a[y] = x", "y x | a[y] | traps"),
            ("a += x", "a x | a | traps"),
            ("a[y] += x", "a y x | a[y] | traps"),
            ("guard x > y else { return 1 }", "x y |  | traps leaves"),
            ("return x", "x |  | traps leaves"),
            ("while x > y { a = b }", "x y b | a | traps endless"),
            ("while x > y { break }", "x y |  | traps endless"),
            ("while x > y { return 1 }", "x y |  | traps leaves endless"),
            (
                "while x > y invariant c > d decreases e { continue }",
                "x y c d e |  | traps endless",
            ),
        ] {
            assert_eq!(shown(body), want, "{}", body);
        }
    }

    /// A `break` leaves the loop's body, and not the loop: what is judged is the part asked of.
    #[test]
    fn test_a_jump_leaves_the_part_that_does_not_hold_its_loop() {
        let src = "module m\npub fn d(x: i32) -> i32 {\n  while x > 0 {\n    while x > 1 { break }\n    if x > 2 { continue }\n  }\n  0\n}\n";
        let module = mente_syntax::parse_module(src).unwrap();
        let f = mente_syntax::parse_bodies(src, &module)
            .remove(0)
            .syntax
            .unwrap();
        let targets = f.tree.loop_targets();
        let leaves = |part: Body| of(&f.tree, part, &targets).leaves;
        let Some(Body::Block(b)) = f.body else {
            panic!()
        };
        assert!(!leaves(Body::Block(b)));
        let StmtKind::While { body, .. } = f.tree.stmt(f.tree.block(b).stmts[0]).kind else {
            panic!()
        };
        assert!(leaves(Body::Block(body)));
        let StmtKind::While { body, .. } = f.tree.stmt(f.tree.block(body).stmts[0]).kind else {
            panic!()
        };
        assert!(leaves(Body::Block(body)));
    }

    /// Only what writes nothing, ends, cannot trap and cannot leave is silent.
    #[test]
    fn test_what_is_silent_does_nothing_but_give_its_value() {
        let quiet = Effects::default();
        assert!(quiet.is_silent());
        assert!(Effects {
            reads: vec![ExprId(0)],
            ..quiet.clone()
        }
        .is_silent());
        assert!(!Effects {
            writes: vec![ExprId(0)],
            ..quiet.clone()
        }
        .is_silent());
        assert!(!Effects {
            traps: true,
            ..quiet.clone()
        }
        .is_silent());
        assert!(!Effects {
            leaves: true,
            ..quiet.clone()
        }
        .is_silent());
        assert!(!Effects {
            endless: true,
            ..quiet
        }
        .is_silent());
    }
}
