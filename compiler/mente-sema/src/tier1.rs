//! Tier 1 for one function of M1 (`spec/core-calculus.md`, item 8;
//! `spec/ghost-contracts-and-totality.md`, items 2 and 4), ported from the M0b spike
//! (`spikes/tier1-latency/src/tier1.rs`) onto the typed tree.
//!
//! [`check`] runs an abstract interpreter over one function whose names and types check: an
//! octagon over its integer bindings, plus a variable for each call argument and result and for
//! some intermediate values. Facts come from the bindings' types and refinements, the function's
//! `requires`, conditions, assignments, the callees' `ensures` and refined results, and loop
//! heads, where Houdini keeps the inductive candidates from the loop's own text. Each obligation
//! is recorded as proven or not. One Tier 1 must prove and cannot is an error that names a
//! valuation Tier 1 cannot rule out, never an input that fails ([`tier1-counterexample`]), with a
//! `guard` as its suggested fix; one that may stay a run-time check is only recorded.
//!
//! [`check_with`] also writes, as [`Ask`] asks, each obligation Tier 1 discharges as an SMT-LIB 2
//! query, for the SMT cross-check in CI ([`smt`]), and each loop whose outcome its memo replays
//! differently from a fresh analysis, for the replay test ([`LoopOutcome`]).
//!
//! [`tier1-counterexample`]: ../../docs/design-review.md#tier1-counterexample

use std::collections::BTreeSet;
use std::sync::Arc;

use mente_syntax::diagnostics::{Diagnostic, Edit, Proposal};
use mente_syntax::producer::Producer;
use mente_syntax::tree::{
    Arg, Arm, ArmBody, AssignOp, BinaryOp, BlockId, Body, Bound, Contract, ContractKind, Else,
    ExprId, ExprKind, FnSyntax, Holder, Param, PatternKind, Payload, Refinement, Site as Node,
    StmtId, StmtKind, Tree, TypeId, TypeKind, UnaryOp,
};
use mente_syntax::{Attr, Span};

use crate::always_traps::Rule;
use crate::asked::Asked;
use crate::bounds;
use crate::check::Typing;
use crate::checked::{self, AtOperator, Operands};
use crate::effects;
use crate::guard::{self, Anchor, Apart, Moment};
use crate::literals;
use crate::names::{BindingKind, Resolution};
use crate::octagon::{Exact, Octagon, Steps, Term, BIG, INF, RELATIONAL_LIMIT};
use crate::text::{arm_block, body_block, indent, line_before, line_start, point};
use crate::types::{Int, IntTy, Ty, I64, INT_TYPES, USIZE};
use mente_syntax::checks::{CheckId, Performer, Point, Role};

pub mod smt;
pub mod states;

use smt::{Goal, Path};

/// How a function routes its clauses outside the Tier-1 fragment: `@checked` makes them
/// run-time checks, `@prove` trusted axioms until `mn prove` runs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Routing {
    pub checked: bool,
    pub prove: bool,
}

impl Routing {
    pub fn of(attrs: &[Attr]) -> Routing {
        Routing {
            checked: attrs.iter().any(|a| a.name == "checked"),
            prove: attrs.iter().any(|a| a.name == "prove"),
        }
    }
}

pub use callee::{Callee, Header};

/// Whether Tier 1 proves a function named `name` of a module whose functions are named
/// `names`: not when another function shares the name (`E0228`), since a call by it could
/// mean either, and comparing one's measure or clauses with the other's says nothing true. A
/// session and a whole check read the same names, so they prove the same functions.
pub fn proves(names: &[String], name: &str) -> bool {
    names.iter().filter(|n| *n == name).count() <= 1
}

/// What Tier 1 reads of a function it calls, in a module of its own, so that its syntax stays
/// private and its accessors are the only reads, even from the rest of this file.
mod callee {
    use mente_syntax::tree::{Contract, FnSyntax, Param, Tree, TypeId};

    /// What a caller reads of a function: its header, never its body. It holds the header's own
    /// nodes alone, the first ones of the function's tree, which the parser builds before the
    /// body's ([`FnSyntax::header`]), so that no read of the body is possible through it, not
    /// even of how many nodes the body takes.
    #[derive(Clone, Debug)]
    pub struct Header {
        name: String,
        params: Vec<Param>,
        result: Option<TypeId>,
        contracts: Vec<Contract>,
        tree: Tree,
    }

    impl Header {
        /// The header of `f`: everything but where its name is written and its body. Each part
        /// of the syntax is named, so that a part added to it is placed here or left out on
        /// purpose.
        pub fn of(f: &FnSyntax) -> Header {
            let FnSyntax {
                span: _,
                name,
                name_span: _,
                params,
                result,
                contracts,
                equals: _,
                body: _,
                tree,
                header,
            } = f;
            Header {
                name: name.clone(),
                params: params.clone(),
                result: *result,
                contracts: contracts.clone(),
                tree: tree.prefix(*header),
            }
        }
    }

    /// What Tier 1 reads of a function it calls, a [`Header`]: one reference, as small as the
    /// syntax it reads, since each call of a nested expression holds one on the stack. Its
    /// accessors are the only reads, even from the rest of this file.
    #[derive(Clone, Copy, Debug)]
    pub struct Callee<'a> {
        header: &'a Header,
    }

    impl<'a> Callee<'a> {
        pub fn of(header: &'a Header) -> Callee<'a> {
            Callee { header }
        }

        /// Its name, which a call resolves to it by, and which a session's context holds.
        pub fn name(&self) -> &'a str {
            &self.header.name
        }

        pub fn params(&self) -> &'a [Param] {
            &self.header.params
        }

        pub fn result(&self) -> Option<TypeId> {
            self.header.result
        }

        pub fn contracts(&self) -> &'a [Contract] {
            &self.header.contracts
        }

        /// The header's nodes, its types and clauses: none of the body's.
        pub fn tree(&self) -> &'a Tree {
            &self.header.tree
        }
    }
}

/// The function Tier 1 checks, with its names and types.
#[derive(Clone, Copy, Debug)]
pub struct Function<'a> {
    pub syntax: &'a FnSyntax,
    pub resolution: &'a Resolution,
    pub typing: &'a Typing,
    pub routing: Routing,
    /// The module's structs, whose fields' refinements Tier 1 proves and takes as facts.
    pub structs: &'a crate::structs::Structs,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObligationKind {
    /// A value entering a refined type: must be proven.
    Refinement,
    /// A value entering a plain integer type: may stay a run-time check.
    Range,
    /// An index inside its array: may stay a run-time check.
    Index,
    /// A divisor that is not zero: may stay a run-time check.
    Divisor,
    /// A shift amount within its operand's width: may stay a run-time check.
    Shift,
    /// A callee's `requires` at a call: must be proven.
    Requires,
    /// An `ensures` at a return: must be proven.
    Ensures,
    /// A written loop `invariant`: must be proven.
    Invariant,
    /// A `decreases` measure, never negative and smaller at each round or recursive call:
    /// must be proven.
    Decreases,
}

impl ObligationKind {
    /// Whether a check of this kind may stay a run-time check where Tier 1 does not prove it,
    /// as each kind's comment says; one that may not is refused unless proven. Defined here
    /// alone, for Tier 1, `mn verify` and the guard of `check-identity` to read.
    pub fn may_stay(self) -> bool {
        match self {
            ObligationKind::Range
            | ObligationKind::Index
            | ObligationKind::Divisor
            | ObligationKind::Shift => true,
            ObligationKind::Refinement
            | ObligationKind::Requires
            | ObligationKind::Ensures
            | ObligationKind::Invariant
            | ObligationKind::Decreases => false,
        }
    }

    /// The kind as one word, as `mn smt` names a query: `index`, `requires`.
    pub fn name(self) -> &'static str {
        match self {
            ObligationKind::Refinement => "refinement",
            ObligationKind::Range => "range",
            ObligationKind::Index => "index",
            ObligationKind::Divisor => "divisor",
            ObligationKind::Shift => "shift",
            ObligationKind::Requires => "requires",
            ObligationKind::Ensures => "ensures",
            ObligationKind::Invariant => "invariant",
            ObligationKind::Decreases => "decreases",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Obligation {
    pub kind: ObligationKind,
    pub span: Span,
    pub proven: bool,
    /// What a run-time check checks against, as `mn view --checks` prints it: `into `u8``,
    /// `into an array of 4`, `below 8`; empty when there is nothing to say.
    pub detail: String,
    /// The check it is of (`check-identity`): what performs it, its role there and the
    /// evaluation it belongs to. Tier 1 records at most one obligation of an identity, and the
    /// lowering leaves out a check only where the obligation of its identity is proven. The span
    /// is where it is reported, never what identifies it.
    pub id: CheckId,
}

/// Every obligation of a function, proven or not, the errors for those it must prove, and the
/// clauses it trusts: those of an `@prove` function outside the Tier-1 fragment, each with its
/// place and its text, assumed until `mn prove` runs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub obligations: Vec<Obligation>,
    pub diagnostics: Vec<Diagnostic>,
    /// The fixes of `diagnostics` the checker is asked about before they are offered
    /// (`crate::asked`), which leaves none here.
    pub proposals: Vec<Asked>,
    pub axioms: Vec<(Span, String)>,
    /// How many variables the function has: Tier 1 relates their values up to
    /// [`RELATIONAL_LIMIT`], and holds each one's bounds alone in a function of more.
    pub variables: usize,
    /// The work Tier 1 did on its states for the function, in the octagon's entries visited
    /// ([`Steps`]), the same on every machine.
    pub steps: u64,
    /// Those of `steps` the first pass took: what each fix that is tried took is beside it.
    pub first: u64,
}

/// What a walk writes of its [`Report`] as it goes: the obligations and the trusted clauses. It
/// holds no diagnostic, which the walk writes through [`Told`] alone, so that no site can write
/// one of a code it may not name.
#[derive(Debug, Default)]
struct Draft {
    obligations: Vec<Obligation>,
    axioms: Vec<(Span, String)>,
}

/// What a caller's check reads of a function, but its name, which a session's context holds
/// beside it: each parameter's mode, name and type with its refinement, the result's type with
/// its refinement, and each contract clause with its kind, which decides whether the call
/// proves it, assumes it or counts it as a measure. A session checks a caller again when it
/// changes. It is rendered from the [`Callee`] Tier 1 reads, each part of which is named.
pub fn header(f: &FnSyntax) -> String {
    let h = Header::of(f);
    let c = Callee::of(&h);
    let (params, result, contracts, t) = (c.params(), c.result(), c.contracts(), c.tree());
    let params: Vec<String> = params
        .iter()
        .map(|p| {
            let Param {
                is_mut,
                name,
                name_span: _,
                ty,
            } = p;
            let mode = if *is_mut { "mut " } else { "" };
            format!("{}{}: {}", mode, name, t.render_type(*ty))
        })
        .collect();
    let clauses: Vec<String> = contracts
        .iter()
        .map(|c| {
            let Contract { kind, expr } = c;
            let kind = match kind {
                ContractKind::Requires => "requires",
                ContractKind::Ensures => "ensures",
                ContractKind::Decreases => "decreases",
            };
            format!("({} {})", kind, t.render_expr(*expr))
        })
        .collect();
    format!(
        "({}) {} ({})",
        params.join(", "),
        result.map_or(String::new(), |r| t.render_type(r)),
        clauses.join(" ")
    )
}

// ---------------------------------------------------------------------------------------------
// The Tier-1 fragment
// ---------------------------------------------------------------------------------------------

/// A linear form by the text of its variables (`x`, `xs.len`), for classifying a clause.
#[derive(Clone, Debug, Default)]
struct Form {
    vars: Vec<(String, i128)>,
    constant: i128,
}

impl Form {
    fn add(mut self, other: Form, sign: i128) -> Form {
        for (name, k) in other.vars {
            match self.vars.iter_mut().find(|(n, _)| *n == name) {
                Some(slot) => slot.1 += sign * k,
                None => self.vars.push((name, sign * k)),
            }
        }
        self.constant = self
            .constant
            .saturating_add(other.constant.saturating_mul(sign));
        self
    }

    fn scaled(mut self, k: i128) -> Form {
        for v in &mut self.vars {
            v.1 = v.1.saturating_mul(k);
        }
        self.constant = self.constant.saturating_mul(k);
        self
    }
}

/// What the classifier knows of a name: whether it is an integer binding, and the length of a
/// fixed-size array, whose `.len` is the constant `N` of its type `[N]T`.
pub struct Names<'a> {
    pub is_int: &'a dyn Fn(&str) -> bool,
    /// The type of a field path of a binding, `s.a.b` as `s` and `["a", "b"]`, when it has one.
    pub path_ty: &'a dyn Fn(&str, &[String]) -> Option<Ty>,
}

/// The type of field path `names` of a value of type `t`, through structs only.
fn path_ty(structs: &crate::structs::Structs, t: &Ty, names: &[String]) -> Option<Ty> {
    let Some((first, rest)) = names.split_first() else {
        return Some(t.clone());
    };
    let Ty::Struct(s) = t else {
        return None;
    };
    let (_, field) = structs.get(s)?.field(first)?;
    path_ty(structs, &field.ty, rest)
}

fn form(tree: &Tree, e: ExprId, names: &Names) -> Result<Form, String> {
    let var = |name: String| Form {
        vars: vec![(name, 1)],
        constant: 0,
    };
    match &tree.expr(e).kind {
        ExprKind::Int { value, .. } => Ok(Form {
            vars: Vec::new(),
            constant: i128::try_from(*value).unwrap_or(i128::MAX),
        }),
        ExprKind::Name(n) if (names.is_int)(n) => Ok(var(n.clone())),
        // A chain of fields of a binding: an integer field path is a variable, and an array's
        // `.len`, of a binding or of a field path, the constant length of its type.
        ExprKind::Field { .. } => {
            let mut path = Vec::new();
            let mut at = e;
            while let ExprKind::Field { base, name } = &tree.expr(at).kind {
                path.insert(0, name.clone());
                at = *base;
            }
            let ExprKind::Name(root) = &tree.expr(at).kind else {
                return Err("a field of a value that is not a binding".to_string());
            };
            if let Some((last, prefix)) = path.split_last() {
                // The array a path names, the binding itself when it is one.
                let len = match (names.path_ty)(root, prefix) {
                    Some(Ty::Array(n, _)) => Some(n),
                    _ => None,
                };
                if let Some(len) = len.filter(|_| last == "len") {
                    return Ok(Form {
                        vars: Vec::new(),
                        constant: i128::try_from(len).unwrap_or(i128::MAX),
                    });
                }
            }
            match (names.path_ty)(root, &path) {
                Some(Ty::Int(_)) => Ok(var(format!("{}.{}", root, path.join(".")))),
                _ => Err("a field that is not an integer".to_string()),
            }
        }
        ExprKind::Unary {
            op: UnaryOp::Neg,
            operand,
        } => Ok(form(tree, *operand, names)?.scaled(-1)),
        ExprKind::Binary {
            op: op @ (BinaryOp::Add | BinaryOp::Sub),
            lhs,
            rhs,
        } => {
            let sign = if *op == BinaryOp::Add { 1 } else { -1 };
            Ok(form(tree, *lhs, names)?.add(form(tree, *rhs, names)?, sign))
        }
        ExprKind::Binary {
            op: BinaryOp::Mul,
            lhs,
            rhs,
        } => {
            let (a, b) = (form(tree, *lhs, names)?, form(tree, *rhs, names)?);
            match (a.vars.is_empty(), b.vars.is_empty()) {
                (false, false) => Err("a product of variables".to_string()),
                (true, _) => Ok(b.scaled(a.constant)),
                (false, true) => Ok(a.scaled(b.constant)),
            }
        }
        ExprKind::Binary { op, .. } => Err(format!("`{}`", op.symbol())),
        ExprKind::Name(_) => Err("a value that is not an integer".to_string()),
        ExprKind::Call { .. } => Err("a call".to_string()),
        ExprKind::Index { .. } => Err("an array element".to_string()),
        ExprKind::Bool(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Unary { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => Err("an expression that is not linear arithmetic".to_string()),
    }
}

/// Why a contract clause lies outside the Tier-1 fragment, or `None` when it is a conjunction
/// of comparisons `±x ±y <op> c` (`ghost-contracts-and-totality.md`, item 2). `names` tells
/// which names are integer bindings and how long each fixed-size array is.
pub fn outside_fragment(tree: &Tree, e: ExprId, names: &Names) -> Option<String> {
    match &tree.expr(e).kind {
        ExprKind::Binary {
            op: BinaryOp::And,
            lhs,
            rhs,
        } => outside_fragment(tree, *lhs, names).or_else(|| outside_fragment(tree, *rhs, names)),
        ExprKind::Binary {
            op: BinaryOp::Eq | BinaryOp::Lt | BinaryOp::Le | BinaryOp::Gt | BinaryOp::Ge,
            lhs,
            rhs,
        } => {
            let diff = match (form(tree, *lhs, names), form(tree, *rhs, names)) {
                (Ok(a), Ok(b)) => a.add(b, -1),
                (Err(why), _) | (_, Err(why)) => return Some(why),
            };
            let vars: Vec<i128> = diff.vars.iter().map(|v| v.1).filter(|k| *k != 0).collect();
            if vars.len() > 2 {
                Some("more than two variables".to_string())
            } else if vars.iter().any(|k| k.abs() != 1) {
                Some("a coefficient other than 1 or -1".to_string())
            } else {
                None
            }
        }
        ExprKind::Binary { op, .. } => Some(format!("`{}`", op.symbol())),
        ExprKind::Unary {
            op: UnaryOp::Not, ..
        } => Some("`not`".to_string()),
        ExprKind::Int { .. }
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
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => Some("a value that is not a comparison".to_string()),
    }
}

// ---------------------------------------------------------------------------------------------
// Abstract values
// ---------------------------------------------------------------------------------------------

/// A linear form `terms + constant`, with at most two terms.
type Lin = (Vec<Term>, i128);

#[derive(Clone, Debug, PartialEq)]
enum Val {
    /// Exactly `terms + constant`.
    Lin(Vec<Term>, i128),
    /// `base + q`, where `q` is `num / div` rounded toward zero, `div >= 1`: the facts of
    /// division by a positive constant (`core-calculus.md`, item 8).
    Quot { base: Lin, num: Lin, div: i128 },
    /// Somewhere in `[lo, hi]`.
    Itv(i128, i128),
    /// An array whose every element lies in the value.
    Arr(Box<Val>),
    /// A `bool`, no value, or a value Tier 1 does not follow.
    Other,
}

const TOP: Val = Val::Itv(-INF, INF);

fn var_val(v: usize) -> Val {
    Val::Lin(vec![Term::pos(v)], 0)
}

/// The value of site variable `v` as evaluation `at` gave it: every read of it names that
/// evaluation, and the octagon refuses it where the state holds another ([`Octagon::stamp`];
/// `ghost-contracts-and-totality.md`, item 2, `no-site-value-from-another-evaluation`).
fn site_val(v: usize, at: u32) -> Val {
    Val::Lin(vec![Term::of(v, at)], 0)
}

/// The variables a site writes: a value's, or a call's arguments, results and field paths.
fn site_vars(site: &Site, out: &mut Vec<usize>) {
    match site {
        Site::Value(v) => out.push(*v),
        Site::Call(cs) => {
            out.extend(cs.ins.iter().chain(&cs.outs).flatten());
            out.extend(cs.result);
            out.extend(cs.paths.iter().flatten().map(|p| p.var));
        }
        Site::None => {}
    }
}

/// The right operand of an `and` or an `or`.
fn right_operand(kind: &ExprKind) -> Option<ExprId> {
    match kind {
        ExprKind::Binary {
            op: BinaryOp::And | BinaryOp::Or,
            rhs,
            ..
        } => Some(*rhs),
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
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => None,
    }
}

fn lin(terms: Vec<Term>, c: i128) -> Val {
    if c.abs() >= BIG {
        TOP
    } else {
        Val::Lin(terms, c)
    }
}

fn int_literal(value: u128) -> Val {
    i128::try_from(value).map_or(TOP, |v| lin(Vec::new(), v))
}

fn neg_terms(terms: &[Term]) -> Vec<Term> {
    terms.iter().map(|t| t.negated()).collect()
}

/// The sum of two linear forms' terms; `None` when it has more than two terms or a coefficient
/// other than 1 or -1, which octagons cannot hold. Two terms of one variable are of one
/// evaluation of it, or the state `st` stops the compile ([`Octagon::one_evaluation`]).
fn lin_add(st: &Octagon, a: &[Term], b: &[Term]) -> Option<Vec<Term>> {
    let mut out: Vec<Term> = Vec::new();
    for t in a.iter().chain(b) {
        match out.iter().position(|u| u.var == t.var) {
            Some(k) => {
                st.one_evaluation(out[k], *t);
                if out[k].neg == t.neg {
                    return None;
                }
                out.remove(k);
            }
            None => out.push(*t),
        }
    }
    (out.len() <= 2).then_some(out)
}

fn negate(v: &Val) -> Val {
    match v {
        Val::Lin(t, c) => Val::Lin(neg_terms(t), -c),
        Val::Quot { base, num, div } => Val::Quot {
            base: (neg_terms(&base.0), -base.1),
            num: (neg_terms(&num.0), -num.1),
            div: *div,
        },
        Val::Itv(lo, hi) => {
            let (lo, hi) = bounds::neg(INF, (*lo, *hi));
            Val::Itv(lo, hi)
        }
        other @ (Val::Arr(_) | Val::Other) => other.clone(),
    }
}

fn as_const(v: &Val) -> Option<i128> {
    match v {
        Val::Lin(t, c) if t.is_empty() => Some(*c),
        Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) | Val::Arr(_) | Val::Other => None,
    }
}

/// The bounds of `terms + c` in a state: the octagon's bound of the terms on each side, where
/// it has one, as the domain holds it (`bounds.rs`).
fn lin_interval(st: &Octagon, terms: &[Term], c: i128) -> (i128, i128) {
    let (above, below) = (st.upper(terms), st.upper(&neg_terms(terms)));
    let lo = if below >= INF { -INF } else { -below };
    bounds::add(INF, (lo, above), (c, c))
}

/// The bounds of a value in a state.
fn interval(st: &Octagon, v: &Val) -> (i128, i128) {
    match v {
        Val::Lin(t, c) => lin_interval(st, t, *c),
        Val::Quot { base, num, div } => {
            let base_itv = lin_interval(st, &base.0, base.1);
            let num_itv = lin_interval(st, &num.0, num.1);
            let quotient = bounds::div(INF, num_itv, (*div, *div));
            let mut both = bounds::add(INF, base_itv, quotient);
            if let Some(sum) = lin_add(st, &base.0, &num.0) {
                // `base + num / div` is `base + num` less what the division leaves of `num`.
                let sum_itv = lin_interval(st, &sum, base.1 + num.1);
                let left = bounds::neg(INF, bounds::rest(INF, num_itv, *div));
                both = bounds::meet(INF, both, bounds::add(INF, sum_itv, left));
            }
            both
        }
        Val::Itv(lo, hi) => (*lo, *hi),
        Val::Arr(_) | Val::Other => (-INF, INF),
    }
}

/// A value with no reference to a variable: an interval, an array of them, or `Other`.
fn summary_of(st: &Octagon, v: &Val) -> Val {
    match v {
        Val::Arr(_) | Val::Other => v.clone(),
        Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) => {
            let (lo, hi) = interval(st, v);
            Val::Itv(lo, hi)
        }
    }
}

/// The value each element of an array has, at every depth, or `v` itself.
fn element_of(mut v: &Val) -> &Val {
    loop {
        match v {
            Val::Arr(inner) => v = inner,
            Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) | Val::Other => return v,
        }
    }
}

fn join_summary(a: &Val, b: &Val) -> Val {
    match (a, b) {
        (Val::Itv(a, b), Val::Itv(c, d)) => Val::Itv(*a.min(c), *b.max(d)),
        (Val::Arr(x), Val::Arr(y)) => Val::Arr(Box::new(join_summary(x, y))),
        _ => Val::Other,
    }
}

fn add_vals(st: &Octagon, l: &Val, r: &Val) -> Val {
    match (l, r) {
        (Val::Lin(a, c), Val::Lin(b, d)) => {
            if let Some(t) = lin_add(st, a, b) {
                return lin(t, c + d);
            }
        }
        (Val::Quot { base, num, div }, Val::Lin(b, d))
        | (Val::Lin(b, d), Val::Quot { base, num, div }) => {
            if let (Some(t), true) = (lin_add(st, &base.0, b), (base.1 + d).abs() < BIG) {
                return Val::Quot {
                    base: (t, base.1 + d),
                    num: num.clone(),
                    div: *div,
                };
            }
        }
        _ => {}
    }
    let (lo, hi) = bounds::add(INF, interval(st, l), interval(st, r));
    Val::Itv(lo, hi)
}

fn mul_vals(st: &Octagon, l: &Val, r: &Val) -> Val {
    // A factor of 1 or -1 keeps the other one's relations; any other goes by its bounds.
    for (k, v) in [(as_const(r), l), (as_const(l), r)] {
        match k {
            Some(1) => return v.clone(),
            Some(-1) => return negate(v),
            _ => {}
        }
    }
    let (lo, hi) = bounds::mul(INF, interval(st, l), interval(st, r));
    Val::Itv(lo, hi)
}

/// An operation Tier 1 proves always traps (`Fx::operation_wording`): its operand and what the
/// operation needs of it, as the message names them, the operation's name, the expression its
/// suggestion writes `unreachable` in place of, and the reason that `unreachable` gives.
struct Trap {
    operand: Span,
    rule: Rule,
    whole: ExprId,
    reason: &'static str,
    /// When the check runs.
    when: Moment,
}

/// Where Tier 1's walk writes its diagnostics and decides each `E0508`, in a module of its own
/// ([`typed-operations-that-always-trap`], [`review-round-limit`]). The walk writes a diagnostic
/// only through [`Told`], which takes a [`Code`], and the `Code` of an `E0508` is private to this
/// module, so a site anywhere else that would write one fails to compile. An `E0508` is decided
/// once the walk of its function has ended ([`Fx::refuse_settled`]), from every state that
/// reached its check ([`Fx::settle`]), and nothing is ever withdrawn.
///
/// [`typed-operations-that-always-trap`]: ../../docs/design-review.md#typed-operations-that-always-trap
/// [`review-round-limit`]: ../../docs/design-review.md#review-round-limit
mod refusal {
    use mente_syntax::diagnostics::{Diagnostic, Label, Proposal};
    use mente_syntax::tree::ExprId;
    use mente_syntax::Span;

    use super::{Check, Fx, Needs, Octagon, Outside};
    use crate::always_traps::{Refusal, Rule, Said};
    use crate::asked::Asked;

    /// What one state shows of a run-time check (`verdict`): no path reaches it there; it may
    /// pass; or it traps for every value the state allows, with what Tier 1 proves of the value.
    /// It is opaque outside this module: a site hands it to [`Fx::settle`], or to [`mark`] at the
    /// three narrowings Tier 1 leaves to run time even where they always trap (a shift's result,
    /// a bit operation's operands and a 128-bit operation's result, which may also drop it), and
    /// reads nothing of it, and `settle` returns nothing. So no prediction reaches what a site
    /// proves: the proofs past a check are decided on the state's bounds, which no prediction
    /// changes, and every obligation is recorded whatever the prediction (Norman, 2026-11-30).
    /// It derives no comparison and no `Debug`, so that a site cannot read it by comparing it
    /// with `Verdict::PASSES` either: the plant replaces the verdict inside `settle`, which a site
    /// that read its own would never see.
    #[must_use]
    #[derive(Clone, Copy)]
    pub(super) struct Verdict(Outcome);

    #[derive(Clone, Copy)]
    enum Outcome {
        Unreached,
        Passes,
        Traps(Outside),
    }

    impl Verdict {
        /// No path reaches the check in the state.
        pub(super) const UNREACHED: Verdict = Verdict(Outcome::Unreached);
        /// The check is settled in the state, which lets it through.
        pub(super) const PASSES: Verdict = Verdict(Outcome::Passes);
    }

    /// The one predicate of a check that always traps (`typed-operations-that-always-trap`): what
    /// a value of bounds `lo` to `hi`, which the check `needs` within its bounds or not 0, shows
    /// in `st`. It traps only where every value the state allows fails the check.
    pub(super) fn verdict(st: &Octagon, (lo, hi): (i128, i128), needs: Needs) -> Verdict {
        if st.is_empty() || lo > hi {
            return Verdict(Outcome::Unreached);
        }
        Verdict(match needs {
            Needs::Within(a, _) if hi < a => Outcome::Traps(Outside::Below(hi)),
            Needs::Within(_, b) if lo > b => Outcome::Traps(Outside::Above(lo)),
            // No value lies within bounds that hold none, an index's into an array of 0: values
            // on both sides of them all trap.
            Needs::Within(a, b) if a > b => Outcome::Traps(Outside::Either(a - 1, b + 1)),
            Needs::NonZero if (lo, hi) == (0, 0) => Outcome::Traps(Outside::Zero),
            Needs::Within(..) | Needs::NonZero => Outcome::Passes,
        })
    }

    /// A code of the catalogue that the walk writes. Its field is private to this module, so the
    /// codes are the constants below, and the rest of the file can name every one but an
    /// `E0508`'s.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) struct Code(&'static str);

    pub(super) const E0502: Code = Code("E0502");
    pub(super) const E0503: Code = Code("E0503");
    pub(super) const E0504: Code = Code("E0504");
    pub(super) const E0505: Code = Code("E0505");
    pub(super) const E0506: Code = Code("E0506");
    pub(super) const E0507: Code = Code("E0507");
    /// An operation or a narrowing that always traps, which [`Fx::refuse_settled`] alone writes.
    const E0508: Code = Code("E0508");

    /// The diagnostics a walk writes, in the order it writes them. Each is built here, of a
    /// [`Code`], and none is ever removed, so the index [`Told::tell`] returns names its
    /// diagnostic for good, as a `Retry` holds it.
    #[derive(Debug, Default)]
    pub(super) struct Told {
        list: Vec<Diagnostic>,
        proposals: Vec<Asked>,
    }

    impl Told {
        /// Writes a diagnostic of `code` at `span`, and returns its index.
        pub(super) fn tell(&mut self, code: Code, span: Span, message: String) -> usize {
            self.list.push(Diagnostic::error(code.0, span, message));
            self.list.len() - 1
        }

        /// Adds to diagnostic `k` a note at `span`.
        pub(super) fn relate(&mut self, k: usize, span: Span, message: String) {
            if let Some(d) = self.list.get_mut(k) {
                d.related.push(Label { span, message });
            }
        }

        /// Adds `fix` to diagnostic `k`.
        pub(super) fn fix(&mut self, k: usize, fix: Proposal) {
            if let Some(d) = self.list.get_mut(k) {
                d.proposals.push(fix);
            }
        }

        /// Hands over the fix of diagnostic `k`, to be asked about (`crate::asked`).
        fn propose(&mut self, k: usize, fix: Remedy) {
            self.proposals.push(match fix {
                Remedy::Unreachable { fix, operand } => Asked::traps(k, fix, &operand),
                Remedy::Suffix {
                    fix,
                    value,
                    whole,
                    computed,
                } => Asked::lands(k, fix, (value, whole), computed),
            });
        }

        pub(super) fn into_lists(self) -> (Vec<Diagnostic>, Vec<Asked>) {
            (self.list, self.proposals)
        }
    }

    /// The fix of an `E0508`, which the checker is asked about before it is offered.
    pub(super) enum Remedy {
        /// `unreachable` in place of the operation, whose operand's text is `operand`.
        Unreachable { fix: Proposal, operand: String },
        /// The type stated of the literal that `value` complements, which makes it `computed`.
        /// `whole` is the value that lands, `value` or what holds it.
        Suffix {
            fix: Proposal,
            value: ExprId,
            whole: ExprId,
            computed: u128,
        },
    }

    /// How an `E0508` reads but for what Tier 1 proves of the value: where it points, its
    /// message before and after that claim, and its fix. It reads the site's text alone, so the
    /// first state where the check traps builds it for all of them.
    pub(super) struct Wording {
        pub(super) span: Span,
        /// The value's text, none for a value no text names.
        pub(super) what: Option<String>,
        pub(super) rule: Rule,
        pub(super) fix: Option<Remedy>,
    }

    /// What the states where one check traps prove of its value together: where each lies below
    /// the check's bounds, at most the greatest of their upper bounds; where each lies above
    /// them, at least the least of their lower bounds; both, where some lie on each side; or 0, a
    /// divisor's. Every such state's values lie within it, whatever the order of the states.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Hull {
        Below(i128),
        Above(i128),
        Both(i128, i128),
        Zero,
    }

    impl Hull {
        fn of(bound: Outside) -> Hull {
            match bound {
                Outside::Below(hi) => Hull::Below(hi),
                Outside::Above(lo) => Hull::Above(lo),
                Outside::Either(hi, lo) => Hull::Both(hi, lo),
                Outside::Zero => Hull::Zero,
            }
        }

        /// The hull with one more state's bound. A divisor's check traps only at 0 and any
        /// other check only past its bounds, so `Zero` meets no other bound.
        fn join(self, bound: Outside) -> Hull {
            match (self, bound) {
                (Hull::Zero, _) | (_, Outside::Zero) => Hull::Zero,
                (hull, Outside::Either(hi, lo)) => {
                    hull.join(Outside::Below(hi)).join(Outside::Above(lo))
                }
                (Hull::Below(h), Outside::Below(hi)) => Hull::Below(h.max(hi)),
                (Hull::Above(l), Outside::Above(lo)) => Hull::Above(l.min(lo)),
                (Hull::Below(h), Outside::Above(lo)) => Hull::Both(h, lo),
                (Hull::Above(l), Outside::Below(hi)) => Hull::Both(hi, l),
                (Hull::Both(h, l), Outside::Below(hi)) => Hull::Both(h.max(hi), l),
                (Hull::Both(h, l), Outside::Above(lo)) => Hull::Both(h, l.min(lo)),
            }
        }

        /// The hull as an `E0508` states it.
        fn said(self) -> Said {
            match self {
                Hull::Below(h) => Said::AtMost(h),
                Hull::Above(l) => Said::AtLeast(l),
                Hull::Both(h, l) => Said::Either(h, l),
                Hull::Zero => Said::Is(0),
            }
        }
    }

    /// What the recording pass has seen of one check that may be refused: whether some reached
    /// state lets it through, so that it is never refused, and what the states that trap it show.
    pub(super) struct Seen {
        check: Check,
        passed: bool,
        trapped: Option<Trapped>,
    }

    /// What the states where one check traps show: the hull of what they prove, the refusal's
    /// wording, built at the first of them, and the note of each loop head they stood under, one
    /// for each loop.
    struct Trapped {
        hull: Hull,
        wording: Wording,
        notes: Vec<(Span, String)>,
    }

    /// Where `verdict` says the check traps, every run of `st` has trapped for the refusals,
    /// which decide nothing past it, and `st` is marked so: the one definition of a predicted
    /// trap, through which [`Fx::settle`] and the narrowings Tier 1 leaves to run time mark the
    /// state. Its bounds stay as they were and nothing returns to the site, so that the proofs
    /// past it, decided on them, depend on no prediction, and a wrong one can at worst withhold
    /// or add a refusal. Only the refusals read the mark (`settle` and `Fx::emit`).
    pub(super) fn mark(st: &mut Octagon, verdict: Verdict) {
        match verdict.0 {
            Outcome::Traps(_) => st.set_trapped(),
            Outcome::Unreached | Outcome::Passes => {}
        }
    }

    impl Fx<'_> {
        /// Records what this state shows of `check`, which every site that may refuse an
        /// operation or a narrowing (`E0508`) hands its [`verdict`](super::verdict) to, whatever
        /// it is, and marks the state trapped where it traps ([`ends`]). An operation always traps
        /// only where it traps in every state Tier 1 reaches it in, a trapped state reaching
        /// nothing: a state that lets the check
        /// through bars its refusal; one where it traps adds what it proves of the value to the
        /// check's hull, and `word` gives the refusal's wording at the first of them; one no
        /// path reaches says nothing. Nothing is written here: [`Self::refuse_settled`] decides
        /// each refusal once the walk has ended, so the outcome and its text are the same
        /// whatever the order of the states, a routed `ensures`'s at each return
        /// ([`Self::ensures`]) as any other. It returns nothing, and the state keeps its bounds
        /// ([`mark`]), so no site proves anything of the prediction.
        pub(super) fn settle(
            &mut self,
            st: &mut Octagon,
            check: Check,
            verdict: Verdict,
            word: impl FnOnce(&mut Self) -> Wording,
        ) {
            // One site of the source whatever return evaluates it (`CheckId::site`).
            let check = check.site();
            // A false prediction the tests plant at the n-th state that reaches the check
            // (`test_a_false_trap_prediction_erases_no_check`).
            let verdict = match self.planted {
                Some((p, n)) if p == check && !st.is_empty() => {
                    self.plant_seen += 1;
                    if self.plant_seen == n + 1 {
                        Verdict(Outcome::Traps(Outside::Zero))
                    } else {
                        verdict
                    }
                }
                Some(_) | None => verdict,
            };
            if self.recording && !st.is_trapped() {
                match verdict.0 {
                    Outcome::Unreached => {}
                    Outcome::Passes => {
                        let k = self.seen_index(check);
                        self.seen[k].passed = true;
                    }
                    Outcome::Traps(bound) => {
                        let k = self.seen_index(check);
                        let note = self.head_note();
                        let trapped = match self.seen[k].trapped.take() {
                            Some(mut t) => {
                                if let Some(n) = note.filter(|n| t.notes.iter().all(|m| m.0 != n.0))
                                {
                                    t.notes.push(n);
                                }
                                t.hull = t.hull.join(bound);
                                t
                            }
                            None => Trapped {
                                hull: Hull::of(bound),
                                wording: word(self),
                                notes: note.into_iter().collect(),
                            },
                        };
                        self.seen[k].trapped = Some(trapped);
                    }
                }
            }
            mark(st, verdict);
        }

        /// The index of what the recording pass has seen of `check`, a record of nothing yet
        /// where it is new.
        fn seen_index(&mut self, check: Check) -> usize {
            match self.seen.iter().position(|s| s.check == check) {
                Some(k) => k,
                None => {
                    self.seen.push(Seen {
                        check,
                        passed: false,
                        trapped: None,
                    });
                    self.seen.len() - 1
                }
            }
        }

        /// Writes one `E0508` for each check that some state trapped and none let through, from
        /// its wording and what those states prove together, once the walk of the function has
        /// ended: the one place an `E0508` is written, after every other diagnostic of the walk.
        pub(super) fn refuse_settled(&mut self) {
            for seen in std::mem::take(&mut self.seen) {
                let (
                    false,
                    Some(Trapped {
                        hull,
                        wording,
                        notes,
                    }),
                ) = (seen.passed, seen.trapped)
                else {
                    continue;
                };
                let message = Refusal {
                    what: wording.what,
                    said: hull.said(),
                    rule: wording.rule,
                }
                .message();
                let k = self.told.tell(E0508, wording.span, message);
                for (span, note) in notes {
                    self.told.relate(k, span, note);
                }
                if let Some(fix) = wording.fix {
                    self.told.propose(k, fix);
                }
            }
        }
    }
}

use refusal::{
    verdict, Code, Remedy, Seen, Told, Verdict, Wording, E0502, E0503, E0504, E0505, E0506, E0507,
};

/// What a run-time check needs of its value: to lie within `a` to `b`, as an index, a shift's
/// amount and a value entering a type do, or not to be 0, as a divisor does.
#[derive(Clone, Copy, Debug)]
enum Needs {
    Within(i128, i128),
    NonZero,
}

/// What a state where a check traps proves of its value: below the check's bounds, at most `hi`;
/// above them, at least `lo`; or 0, a divisor's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Outside {
    Below(i128),
    Above(i128),
    /// Bounds that hold no value: at most the first or at least the second, which is any value.
    Either(i128, i128),
    Zero,
}

/// The integer type an array literal of type `t` narrows each element into as it is built
/// (`core-calculus.md`, item 4): its elements' one integer type, or none where they have
/// different ones or are arrays or of no integer type, which it keeps as they are until it lands.
fn own_element_type(t: &Ty) -> Option<IntTy> {
    match t {
        Ty::Array(_, elem) => match **elem {
            Ty::Int(i) => i.type_of_its_own(),
            Ty::Bool | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit | Ty::Any => None,
        },
        Ty::Int(_) | Ty::Bool | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit | Ty::Any => None,
    }
}

/// Whether a value of type `t` lands in a place of shape `shape` with no narrowing: each
/// integer, at every depth of its arrays, of the place's integer type already. An array literal
/// of such a type narrows each element into the place's type as it is built.
fn same_plain(t: &Ty, shape: &Shape) -> bool {
    match (t, shape) {
        (Ty::Int(a), Shape::Int { int: Some(b), .. }) => {
            a.type_of_its_own().is_some_and(|a| a.name == b.name)
        }
        (Ty::Array(n, a), Shape::Array(m, b)) => n == m && same_plain(a, b),
        // The checker gives a value the struct of the place it lands in.
        (Ty::Struct(_), Shape::Struct(_)) => true,
        (Ty::Bool | Ty::Enum(_) | Ty::Unit, Shape::Other) => true,
        (
            Ty::Int(_)
            | Ty::Array(..)
            | Ty::Struct(_)
            | Ty::Bool
            | Ty::Enum(_)
            | Ty::Unit
            | Ty::Any,
            _,
        ) => false,
    }
}

/// An element of an array literal as a run builds it: an expression that is no array literal,
/// with its value, or a literal nested in it, a repeat among them, with its own elements, kept
/// apart until the literal around it lands (`Fx::built_elements`).
enum Built {
    Value(ExprId, Val),
    Literal(ExprId, Vec<Built>),
}

/// What Tier 1 keeps of each element of `built`, joined.
fn joined_built(st: &Octagon, built: &[Built]) -> Val {
    let vals: Vec<Val> = built
        .iter()
        .map(|b| match b {
            Built::Value(_, v) => v.clone(),
            Built::Literal(_, inner) => Val::Arr(Box::new(joined_built(st, inner))),
        })
        .collect();
    joined(st, &vals)
}

/// The values of an array's elements, joined into what Tier 1 keeps of each.
fn joined(st: &Octagon, vals: &[Val]) -> Val {
    let mut each: Option<Val> = None;
    for v in vals {
        let s = summary_of(st, v);
        each = Some(each.map_or(s.clone(), |x| join_summary(&x, &s)));
    }
    each.unwrap_or(Val::Other)
}

/// A run-time check's identity, as MIR's lowering tells checks apart (`check-identity`).
type Check = CheckId;

fn div_vals(st: &Octagon, l: &Val, r: &Val) -> Val {
    // A linear dividend over a positive constant keeps its form, which the facts of such a
    // division need (`core-calculus.md`, item 8); any other goes by its bounds.
    if let Some(c) = as_const(r).filter(|c| *c > 0) {
        if let Val::Lin(t, k) = l {
            return Val::Quot {
                base: (Vec::new(), 0),
                num: (t.clone(), *k),
                div: c,
            };
        }
    }
    let (lo, hi) = bounds::div(INF, interval(st, l), interval(st, r));
    Val::Itv(lo, hi)
}

/// The bounds of `x % y`: the sign of `x`, and a magnitude below `|y|` and at most `|x|`.
/// A zero divisor traps, so `|y|` bounds the magnitude even when `y` may be zero.
fn rem_interval(st: &Octagon, l: &Val, r: &Val) -> (i128, i128) {
    bounds::rem(INF, interval(st, l), interval(st, r))
}

/// The range of an integer type; a 128-bit one reaches beyond the domain, so it is unbounded.
/// The range of an integer type in the domain. The 128-bit types reach past the domain's bound,
/// so their upper end is unbounded, and so is `i128`'s lower end; `u128` keeps its lower end,
/// 0, without which a negative value would be proven to fit it.
fn int_range(t: IntTy) -> (i128, i128) {
    if reaches_past_the_domain(t) {
        return (if t.signed { -INF } else { 0 }, INF);
    }
    (-(t.min_magnitude() as i128), t.max() as i128)
}

/// Whether the ends of type `t` lie past the domain's bound, as those of the 128-bit types do:
/// the domain keeps every value a 64-bit type holds, and a type neither holds reaches past it.
fn reaches_past_the_domain(t: IntTy) -> bool {
    !(I64.holds(t) || USIZE.holds(t))
}

const _: () = assert!(
    INF > u64::MAX as i128,
    "the domain keeps every value of a 64-bit type"
);

/// The integer type an operation takes a value of static type `t` as ([`Int::operand_type`]),
/// as the lowering to MIR does: an operand of mixed types that `u128` holds is a `u128` one,
/// whose operation is checked against `u128`, so Tier 1 records that check too.
fn int_of(t: &Ty) -> Option<IntTy> {
    t.operand_type()
}

/// `v` narrowed into `t`: its bounds within the type's, or the whole type where no value of
/// `v` lies in it ([`whole`]).
fn clamp_to(v: Val, t: Option<IntTy>, st: &Octagon) -> Val {
    match t {
        Some(t) if outside(st, &v, t) => whole(t),
        Some(t) => {
            let ((lo, hi), (tlo, thi)) = (interval(st, &v), int_range(t));
            Val::Itv(lo.max(tlo), hi.min(thi))
        }
        None => v,
    }
}

/// Whether no value Tier 1 gives `v` in the reachable `st` lies in the integer type `t`: a
/// narrowing of it into `t` that always traps.
fn outside(st: &Octagon, v: &Val, t: IntTy) -> bool {
    let ((lo, hi), (tlo, thi)) = (interval(st, v), int_range(t));
    !st.is_empty() && (hi < tlo || lo > thi)
}

/// Every value of the integer type `t`: what Tier 1 knows of a value past a narrowing into `t`
/// that it predicts always traps, a shift's result into its own type among them, and of a
/// divisor that is 0 alone, forgotten to its type for the quotient. Such a trap ends no proof
/// (`refusal::mark`): a run past it, were the prediction false, holds a value of the type, and
/// Tier 1 knows nothing more of it. Never an interval of no integer, which would prove what
/// follows vacuously, nor one outside the type, which the join of the trapping path with a live
/// one would carry, so that a narrowing past the join that no run fails, a `match`'s of its
/// scrutinee into its own type, could not be proven.
fn whole(t: IntTy) -> Val {
    let (lo, hi) = int_range(t);
    Val::Itv(lo, hi)
}

/// The smallest `2^k - 1` at or above `v`.
fn ones(v: i128) -> i128 {
    let mut m = 0;
    while m < v && m < INF {
        m = 2 * m + 1;
    }
    m
}

fn shift_vals(st: &Octagon, op: BinaryOp, l: &Val, r: &Val, t: Option<IntTy>) -> Val {
    let a = interval(st, l);
    let k = as_const(r)
        .filter(|k| (0..=120).contains(k))
        .and_then(|k| u32::try_from(k).ok());
    let (lo, hi) = match (op, k) {
        (BinaryOp::Shl, Some(k)) => bounds::shl(INF, a, k),
        (BinaryOp::Shr, Some(k)) => bounds::shr(INF, a, k),
        (BinaryOp::Shr, None) => bounds::shr_any(INF, a),
        _ => (-INF, INF),
    };
    clamp_to(Val::Itv(lo, hi), t, st)
}

fn bits_vals(st: &Octagon, op: BinaryOp, l: &Val, r: &Val, t: Option<IntTy>) -> Val {
    let ((a, b), (c, d)) = (interval(st, l), interval(st, r));
    let v = match op {
        BinaryOp::BitAnd if a >= 0 && c >= 0 => Val::Itv(0, b.min(d)),
        BinaryOp::BitAnd if a >= 0 => Val::Itv(0, b),
        BinaryOp::BitAnd if c >= 0 => Val::Itv(0, d),
        BinaryOp::BitOr | BinaryOp::BitXor if a >= 0 && c >= 0 => Val::Itv(0, ones(b.max(d))),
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
        | BinaryOp::Shr
        | BinaryOp::Add
        | BinaryOp::Sub
        | BinaryOp::Mul
        | BinaryOp::Div
        | BinaryOp::Rem => TOP,
    };
    clamp_to(v, t, st)
}

/// The literal `e` complements, with its value, when `e` is `~` of a literal without a suffix.
fn complemented_literal(tree: &Tree, e: ExprId) -> Option<(ExprId, u128)> {
    let operand = match &tree.expr(e).kind {
        ExprKind::Unary {
            op: UnaryOp::BitNot,
            operand,
        } => *operand,
        ExprKind::Unary {
            op: UnaryOp::Not | UnaryOp::Neg,
            ..
        }
        | ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Name(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Binary { .. }
        | ExprKind::Index { .. }
        | ExprKind::Field { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => return None,
    };
    match &tree.expr(operand).kind {
        ExprKind::Int {
            value,
            suffix: None,
        } => Some((operand, *value)),
        ExprKind::Int {
            suffix: Some(_), ..
        }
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
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => None,
    }
}

/// The operations and the literals of `e`, an expression of literals alone, put in `out`, where
/// it is made of operators and literals of no suffix alone; none for any other.
fn operator_literals(tree: &Tree, e: ExprId, out: &mut Vec<ExprId>) -> Option<()> {
    out.push(e);
    match &tree.expr(e).kind {
        ExprKind::Int { suffix, .. } => match suffix {
            None => Some(()),
            Some(_) => None,
        },
        ExprKind::Unary { op, operand } => match op {
            UnaryOp::Neg | UnaryOp::BitNot => operator_literals(tree, *operand, out),
            UnaryOp::Not => None,
        },
        ExprKind::Binary { op, lhs, rhs } => match op {
            BinaryOp::Add
            | BinaryOp::Sub
            | BinaryOp::Mul
            | BinaryOp::Div
            | BinaryOp::Rem
            | BinaryOp::BitAnd
            | BinaryOp::BitOr
            | BinaryOp::BitXor
            | BinaryOp::Shl
            | BinaryOp::Shr => {
                operator_literals(tree, *lhs, out)?;
                operator_literals(tree, *rhs, out)
            }
            BinaryOp::And
            | BinaryOp::Or
            | BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge => None,
        },
        ExprKind::Bool(_)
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
        | ExprKind::Error => None,
    }
}

/// Whether `e` is a literal of no suffix.
fn literal_leaf(tree: &Tree, e: ExprId) -> bool {
    match &tree.expr(e).kind {
        ExprKind::Int { suffix, .. } => suffix.is_none(),
        ExprKind::Bool(_)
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
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => false,
    }
}

/// `~x`: `max - x` in an unsigned type, `-x - 1` in a signed one. A value of no linear form
/// gives one within the type, which `x` is narrowed into before `~` applies, so that no
/// valuation of `~x` lies outside it.
fn bit_not(v: &Val, t: Option<IntTy>) -> Val {
    let Some(t) = t else {
        return TOP;
    };
    match v {
        Val::Lin(terms, c) => {
            // `u128`'s greatest value lies beyond the domain, so its complement has no form.
            let top = if t.signed { -1 } else { int_range(t).1 };
            if top >= INF {
                TOP
            } else {
                lin(neg_terms(terms), top - c)
            }
        }
        Val::Quot { .. } | Val::Itv(..) | Val::Arr(_) | Val::Other => {
            let (lo, hi) = int_range(t);
            Val::Itv(lo, hi)
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Shapes: what a declared type asks of a value
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Refine {
    lo: Val,
    hi: Val,
    inclusive: bool,
    /// The bounds as a `guard` writes them, and the type as written.
    lo_text: String,
    hi_text: String,
    /// The argument each bound's text repeats, where it is one of the call the shape is for.
    lo_of: Option<ExprId>,
    hi_of: Option<ExprId>,
    text: String,
    /// The integer type and refinement a `var` can be declared with to meet this one, when
    /// both bounds are literals.
    declared: Option<(String, Refinement)>,
    /// Each bound, exactly, when it is a literal: one beyond the octagon's reach, such as the
    /// end of `u128[0..340282366920938463463374607431768211455]`, is checked against it.
    lo_lit: Option<Exact>,
    hi_lit: Option<Exact>,
}

/// A refinement's bound, exactly, when it is a literal.
fn bound_exact(b: &Bound) -> Option<Exact> {
    match b {
        Bound::Int { negative, value } => Some(Exact::new(*negative, *value)),
        Bound::Name(_) | Bound::Len(_) => None,
    }
}

/// A literal bound beyond the octagon's reach, which only an exact comparison checks.
fn far(b: Option<Exact>) -> Option<Exact> {
    b.filter(|c| c.is_far())
}

/// The integer type `name` refined by `r`, when both bounds are literals: a `var` declared
/// with it holds exactly the values the refinement admits, wherever the refinement was written.
fn literal_refinement(name: &str, r: &Refinement) -> Option<(String, Refinement)> {
    let literal = |b: &Bound| matches!(b, Bound::Int { .. });
    (literal(&r.lo) && literal(&r.hi)).then(|| (name.to_string(), r.clone()))
}

/// An integer type with a refinement, as a declaration writes it: `usize[0..=16]`.
fn refined_type_text(name: &str, r: &Refinement) -> String {
    format!(
        "{}[{}..{}{}]",
        name,
        bound_text(&r.lo),
        if r.inclusive { "=" } else { "" },
        bound_text(&r.hi)
    )
}

#[derive(Clone, Debug)]
enum Shape {
    Int {
        int: Option<IntTy>,
        refine: Option<Box<Refine>>,
    },
    Array(u128, Box<Shape>),
    /// A struct of the module, whose fields have the shapes its declaration gives them.
    Struct(String),
    Other,
}

/// A step from a place's root binding to the place: an index, or a field.
#[derive(Clone, Debug)]
enum Step {
    Index(ExprId),
    Field(String),
}

impl Shape {
    fn plain(t: &Ty) -> Shape {
        match t {
            Ty::Int(_) => Shape::Int {
                int: int_of(t),
                refine: None,
            },
            Ty::Array(n, e) => Shape::Array(*n, Box::new(Shape::plain(e))),
            Ty::Struct(name) => Shape::Struct(name.clone()),
            Ty::Bool | Ty::Enum(_) | Ty::Unit | Ty::Any => Shape::Other,
        }
    }

    /// The shape with its plain ranges dropped, its refinements kept.
    fn refinements(&self) -> Shape {
        match self {
            Shape::Int { refine, .. } => Shape::Int {
                int: None,
                refine: refine.clone(),
            },
            Shape::Array(n, e) => Shape::Array(*n, Box::new(e.refinements())),
            // A struct's fields hold their refinements wherever its value goes.
            Shape::Struct(_) | Shape::Other => Shape::Other,
        }
    }

    fn element(&self) -> Shape {
        match self {
            Shape::Array(_, e) => (**e).clone(),
            Shape::Int { .. } | Shape::Struct(_) | Shape::Other => Shape::Other,
        }
    }
}

fn bound_text(b: &Bound) -> String {
    match b {
        Bound::Int { negative, value } => format!("{}{}", if *negative { "-" } else { "" }, value),
        Bound::Name(n) => n.clone(),
        Bound::Len(n) => format!("{}.len", n),
    }
}

/// Whether the interval Tier 1 gives `v` in `st` lies within the integer type `t`, both its
/// ends bounded.
fn within(st: &Octagon, v: &Val, t: IntTy) -> bool {
    let (lo, hi) = interval(st, v);
    let (tlo, thi) = int_range(t);
    tlo <= lo && hi <= thi && -INF < lo && hi < INF
}

/// The range of the integer type `t` as a refinement, both bounds literals: what a `match`
/// narrows its scrutinee into.
fn type_refine(t: IntTy) -> Refine {
    let lo = Bound::Int {
        negative: t.signed,
        value: t.min_magnitude(),
    };
    let hi = Bound::Int {
        negative: false,
        value: t.max(),
    };
    Refine {
        lo: bound_int(t.signed, t.min_magnitude()),
        hi: bound_int(false, t.max()),
        inclusive: true,
        lo_text: bound_text(&lo),
        hi_text: bound_text(&hi),
        lo_of: None,
        hi_of: None,
        text: t.name.to_string(),
        declared: None,
        lo_lit: bound_exact(&lo),
        hi_lit: bound_exact(&hi),
    }
}

fn bound_int(negative: bool, value: u128) -> Val {
    let v = int_literal(value);
    if negative {
        negate(&v)
    } else {
        v
    }
}

// ---------------------------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------------------------

/// A comparison, the relation a condition states between two values: the six operators that
/// compare, and no other, so that a condition never holds an operator it cannot narrow by.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rel {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

impl Rel {
    /// The comparison `op` is, none for an operator that does not compare.
    fn of(op: BinaryOp) -> Option<Rel> {
        match op {
            BinaryOp::Eq => Some(Rel::Eq),
            BinaryOp::Ne => Some(Rel::Ne),
            BinaryOp::Lt => Some(Rel::Lt),
            BinaryOp::Le => Some(Rel::Le),
            BinaryOp::Gt => Some(Rel::Gt),
            BinaryOp::Ge => Some(Rel::Ge),
            BinaryOp::Or
            | BinaryOp::And
            | BinaryOp::BitOr
            | BinaryOp::BitXor
            | BinaryOp::BitAnd
            | BinaryOp::Shl
            | BinaryOp::Shr
            | BinaryOp::Add
            | BinaryOp::Sub
            | BinaryOp::Mul
            | BinaryOp::Div
            | BinaryOp::Rem => None,
        }
    }

    /// The operator that writes it.
    fn op(self) -> BinaryOp {
        match self {
            Rel::Eq => BinaryOp::Eq,
            Rel::Ne => BinaryOp::Ne,
            Rel::Lt => BinaryOp::Lt,
            Rel::Le => BinaryOp::Le,
            Rel::Gt => BinaryOp::Gt,
            Rel::Ge => BinaryOp::Ge,
        }
    }

    fn symbol(self) -> &'static str {
        self.op().symbol()
    }
}

/// A condition whose operands are evaluated.
#[derive(Clone, Debug)]
enum Cond {
    Const(bool),
    Cmp(Rel, Box<Val>, Box<Val>),
    /// A value compared with a constant beyond the octagon's reach, kept exactly; boxed, so
    /// that a condition stays small in the frames of nested expressions.
    Far(Rel, Box<(Val, Exact)>),
    And(Box<Cond>, Box<Cond>),
    Or(Box<Cond>, Box<Cond>),
    Not(Box<Cond>),
    Unknown,
}

fn cmp(op: Rel, l: Val, r: Val) -> Cond {
    Cond::Cmp(op, Box::new(l), Box::new(r))
}

/// `a < b` in lexicographic order, for two measures of one length: the last pair compares
/// with `false` after it.
fn lex_less(a: &[Val], b: &[Val]) -> Cond {
    match (a, b) {
        ([x, xs @ ..], [y, ys @ ..]) => Cond::Or(
            Box::new(cmp(Rel::Lt, x.clone(), y.clone())),
            Box::new(Cond::And(
                Box::new(cmp(Rel::Eq, x.clone(), y.clone())),
                Box::new(lex_less(xs, ys)),
            )),
        ),
        _ => Cond::Const(false),
    }
}

/// The values of a measure as a message writes them: `3`, or `(3, 0)` for several.
fn tuple(values: &[Exact]) -> String {
    let parts: Vec<String> = values.iter().map(|v| v.to_string()).collect();
    match parts.as_slice() {
        [one] => one.clone(),
        _ => format!("({})", parts.join(", ")),
    }
}

/// The comparison with its operands swapped: `a < b` is `b > a`.
fn mirror(op: Rel) -> Rel {
    match op {
        Rel::Lt => Rel::Gt,
        Rel::Le => Rel::Ge,
        Rel::Gt => Rel::Lt,
        Rel::Ge => Rel::Le,
        Rel::Eq => Rel::Eq,
        Rel::Ne => Rel::Ne,
    }
}

/// The comparison that holds exactly where `op` fails.
fn flip(op: Rel) -> Rel {
    match op {
        Rel::Lt => Rel::Ge,
        Rel::Le => Rel::Gt,
        Rel::Gt => Rel::Le,
        Rel::Ge => Rel::Lt,
        Rel::Eq => Rel::Ne,
        Rel::Ne => Rel::Eq,
    }
}

/// Forgets a call site's variables, before and after the call.
fn forget_site(st: &mut Octagon, site: &CallSite) {
    let paths = site.paths.iter().flatten().map(|p| p.var);
    for v in site
        .ins
        .iter()
        .chain(&site.outs)
        .flatten()
        .copied()
        .chain(paths)
    {
        st.forget(v);
    }
}

/// Whether `v` reads `var`.
fn mentions(v: &Val, var: usize) -> bool {
    let has = |t: &[Term]| t.iter().any(|t| t.var == var);
    match v {
        Val::Lin(t, _) => has(t),
        Val::Quot { base, num, .. } => has(&base.0) || has(&num.0),
        Val::Itv(..) | Val::Arr(_) | Val::Other => false,
    }
}

/// After `var = terms + c`: the bounds beyond the octagon's reach that a single term carries,
/// shifted by `c` and negated with the term. A sum of more terms carries none, which is sound.
fn copy_far(st: &mut Octagon, var: usize, terms: &[Term], c: i128, steps: &mut Steps) {
    let [t] = terms else {
        return;
    };
    let (lo, hi) = st.far_bounds_of(*t);
    if lo.is_none() && hi.is_none() {
        return;
    }
    let (lo, hi) = if t.neg {
        (hi.map(Exact::negated), lo.map(Exact::negated))
    } else {
        (lo, hi)
    };
    st.add_exact(
        var,
        lo.and_then(|x| x.plus(c)),
        hi.and_then(|x| x.plus(c)),
        steps,
    );
}

/// Narrows `st` to the points where `t + k op c` holds, `c` a constant beyond the octagon's
/// reach, as an exact bound of `t`'s variable.
fn constrain_far(st: &mut Octagon, op: Rel, t: Term, k: i128, c: Exact, steps: &mut Steps) {
    // `±x + k op c` is `±x op c - k`, and `-x op b` is `x op' -b`.
    let Some(b) = c.plus(k.checked_neg().unwrap_or(i128::MAX)) else {
        return;
    };
    let (op, b) = if t.neg {
        (mirror(op), b.negated())
    } else {
        (op, b)
    };
    let bound = match op {
        Rel::Lt => b.plus(-1),
        Rel::Gt => b.plus(1),
        Rel::Eq | Rel::Ne | Rel::Le | Rel::Ge => Some(b),
    };
    // No value lies beyond the exact integers, which hold every value of a 128-bit type: a
    // strict comparison past them holds nowhere.
    let Some(bound) = bound else {
        st.set_empty();
        return;
    };
    let (lower, upper) = match op {
        Rel::Lt | Rel::Le => (None, Some(bound)),
        Rel::Gt | Rel::Ge => (Some(bound), None),
        Rel::Eq => (Some(bound), Some(bound)),
        // A value other than one beyond the octagon's reach: no bound narrows to it.
        Rel::Ne => (None, None),
    };
    st.add_exact_of(t, lower, upper, steps);
}

/// `x - (terms + c)` lies in `[lo, hi]`: exactly when `terms` has at most one term, else as the
/// octagon facts the sum allows.
fn constrain_offset(
    st: &mut Octagon,
    x: usize,
    terms: &[Term],
    (c, lo, hi): (i128, i128, i128),
    steps: &mut Steps,
) {
    let xt = Term::pos(x);
    let (low, high) = bounds::add(INF, (c, c), (lo, hi));
    match terms {
        [t] => {
            st.add_lin(&[xt, t.negated()], high, steps);
            st.add_lin(&[xt.negated(), *t], -low, steps);
        }
        // No term, or two: each term against `x` by the other's bounds, then `x`'s own.
        _ => {
            for (k, t) in terms.iter().enumerate() {
                let other = lin_interval(st, &[terms[1 - k]], 0);
                let (olo, ohi) = bounds::add(INF, (low, high), other);
                st.add_lin(&[xt, t.negated()], ohi, steps);
                st.add_lin(&[xt.negated(), *t], -olo, steps);
            }
            let (slo, shi) = bounds::add(INF, (low, high), lin_interval(st, terms, 0));
            st.add_lin(&[xt], shi, steps);
            st.add_lin(&[xt.negated()], -slo, steps);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Printing clauses and values as Mente writes them
// ---------------------------------------------------------------------------------------------

/// How tightly an expression binds (`grammar.md`, item 7): an operand of looser binding than
/// its place is put in parentheses.
fn prec(kind: &ExprKind) -> u8 {
    match kind {
        ExprKind::If { .. } | ExprKind::Match { .. } => 0,
        ExprKind::Binary { op, .. } => match op {
            BinaryOp::Or => 1,
            BinaryOp::And => 2,
            BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge => 4,
            BinaryOp::BitOr => 5,
            BinaryOp::BitXor => 6,
            BinaryOp::BitAnd => 7,
            BinaryOp::Shl | BinaryOp::Shr => 8,
            BinaryOp::Add | BinaryOp::Sub => 9,
            BinaryOp::Mul | BinaryOp::Div | BinaryOp::Rem => 10,
        },
        ExprKind::Unary {
            op: UnaryOp::Not, ..
        } => 3,
        ExprKind::Unary { .. } => 11,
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
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Error => 12,
    }
}

/// The level of a comparison's operand: anything that binds more tightly than a comparison.
const OPERAND: u8 = 5;

fn paren((text, p): (String, u8), min: u8) -> String {
    if p < min {
        format!("({})", text)
    } else {
        text
    }
}

type Subst<'s> = &'s mut dyn FnMut(ExprId, &str) -> Option<(String, u8)>;

/// A value as a `guard` writes it.
struct Guarded {
    text: String,
    /// `text` as the condition holds it, and how tightly that binds: the number, for a value of
    /// literals alone, whose operators would work in another type beside another operand
    /// ([`number`]).
    held: (String, u8),
    /// The type a literal compared with it takes (`core-calculus.md`, item 5).
    ty: IntTy,
    /// The expressions of this function `held` repeats.
    repeats: Vec<ExprId>,
    /// When the value is checked.
    when: Moment,
}

/// What a failed obligation offers: a `guard` that states it, or the reason there is none,
/// which its message then gives (Guardrail #1).
enum Offer {
    Guard(Stated),
    Not(String),
}

/// A condition that states a failed check in this function's terms.
struct Stated {
    cond: String,
    /// The expressions of this function `cond` repeats whole, whose values the check takes from
    /// where each is evaluated.
    repeats: Vec<ExprId>,
    /// The bindings of this function `cond` names beside them, which the check reads itself.
    reads: Vec<usize>,
    /// When the check runs, among the steps after the `guard`.
    when: Moment,
}

/// What a clause reads of a value of this function, as a `guard` there writes it.
struct Reading {
    text: (String, u8),
    /// Whether Tier 1 follows the value `text` reads.
    followed: bool,
    /// The expression `text` repeats: none where it is a number.
    repeats: Option<ExprId>,
}

/// What a `guard` repeats and what it reads itself, gathered as its clause is written
/// ([`Stated`]).
#[derive(Default)]
struct Sources {
    repeats: Vec<ExprId>,
    reads: Vec<usize>,
}

/// `v`, the value of literals alone, as a `guard` writes it beside operands of any types: as it
/// is where every integer type holds it, and with a type of its own elsewhere, so that the
/// operands around it change neither (`core-calculus.md`, item 5). With it, how tightly it
/// binds, and the type a literal beside it takes.
fn number(v: literals::Exact) -> (String, u8, IntTy) {
    let c = Exact::new(v.negative, v.magnitude);
    let binds = if v.negative { 11 } else { 12 };
    let own = std::iter::once(&I64)
        .chain(&INT_TYPES)
        .find(|t| exact_in(c, **t));
    match own.filter(|_| !INT_TYPES.iter().all(|t| exact_in(c, *t))) {
        Some(t) => (format!("{}_{}", c, t.name), binds, *t),
        None => (c.to_string(), binds, I64),
    }
}

/// The type a literal compared with an operand of type `t` takes: the operand's, or `i64`
/// beside one of literals alone or of types no one type holds (`core-calculus.md`, item 5).
fn compared_type(t: &Ty) -> IntTy {
    t.operand_type().unwrap_or(I64)
}

/// Whether the exact value `c` lies in the integer type `t`.
fn exact_in(c: Exact, t: IntTy) -> bool {
    Exact::new(t.signed, t.min_magnitude()) <= c && c <= Exact::new(false, t.max())
}

fn no_subst(_: ExprId, _: &str) -> Option<(String, u8)> {
    None
}

/// An expression in Mente's syntax, with names replaced where `subst` says.
fn print(tree: &Tree, e: ExprId, subst: Subst) -> (String, u8) {
    let kind = &tree.expr(e).kind;
    let p = prec(kind);
    let text = match kind {
        ExprKind::Int { value, suffix } => match suffix {
            Some(s) => format!("{}_{}", value, s),
            // A literal may be written with a type in another function's terms ([`retyped`]).
            None => return subst(e, "").unwrap_or((value.to_string(), p)),
        },
        ExprKind::Bool(b) => b.to_string(),
        ExprKind::Name(n) => return subst(e, n).unwrap_or((n.clone(), p)),
        // An operand may be written whole in another function's terms ([`retyped`]).
        ExprKind::Unary { op, operand } => match (subst(e, ""), op) {
            (Some(t), _) => return t,
            (None, UnaryOp::Not) => format!("not {}", part(tree, (*operand, 3), subst)),
            (None, UnaryOp::Neg) => format!("-{}", part(tree, (*operand, 12), subst)),
            (None, UnaryOp::BitNot) => format!("~{}", part(tree, (*operand, 12), subst)),
        },
        ExprKind::Binary { op, lhs, rhs } => match subst(e, "") {
            Some(t) => return t,
            None => {
                let left = if p == 4 { p + 1 } else { p };
                format!(
                    "{} {} {}",
                    part(tree, (*lhs, left), subst),
                    op.symbol(),
                    part(tree, (*rhs, p + 1), subst)
                )
            }
        },
        ExprKind::Index { base, index } => format!(
            "{}[{}]",
            part(tree, (*base, 12), subst),
            part(tree, (*index, 0), subst)
        ),
        ExprKind::Field { base, name } => match subst(e, "") {
            // A field path may be replaced whole.
            Some(t) => return t,
            None => format!("{}.{}", part(tree, (*base, 12), subst), name),
        },
        ExprKind::Call { callee, args } => {
            let args: Vec<String> = args
                .iter()
                .map(|a| {
                    format!(
                        "{}{}",
                        if a.is_mut { "mut " } else { "" },
                        part(tree, (a.value, 0), subst)
                    )
                })
                .collect();
            format!("{}({})", callee, args.join(", "))
        }
        ExprKind::Construct { name, fields } => {
            let fields: Vec<String> = fields
                .iter()
                .map(|f| format!("{}: {}", f.name, part(tree, (f.value, 0), subst)))
                .collect();
            format!("{}({})", name, fields.join(", "))
        }
        ExprKind::Array(items) => {
            let items: Vec<String> = items.iter().map(|i| part(tree, (*i, 0), subst)).collect();
            format!("[{}]", items.join(", "))
        }
        ExprKind::Repeat { value, count } => {
            format!("[{}; {}]", part(tree, (*value, 0), subst), count)
        }
        ExprKind::Todo(r) => format!("todo({:?})", r),
        ExprKind::Unreachable(r) => format!("unreachable({:?})", r),
        ExprKind::If { cond, .. } => format!("if {} {{ ... }}", part(tree, (*cond, 0), subst)),
        ExprKind::Match { scrutinee, .. } => {
            format!("match {} {{ ... }}", part(tree, (*scrutinee, 0), subst))
        }
        ExprKind::Variant {
            enum_name,
            name,
            payload,
            ..
        } => match payload {
            Payload::None => format!("{}.{}", enum_name, name),
            Payload::Named(fields) => {
                let fields: Vec<String> = fields
                    .iter()
                    .map(|f| format!("{}: {}", f.name, part(tree, (f.value, 0), subst)))
                    .collect();
                format!("{}.{}({})", enum_name, name, fields.join(", "))
            }
            Payload::Positional(args) => {
                let args: Vec<String> = args
                    .iter()
                    .map(|a| {
                        format!(
                            "{}{}",
                            if a.is_mut { "mut " } else { "" },
                            part(tree, (a.value, 0), subst)
                        )
                    })
                    .collect();
                format!("{}.{}({})", enum_name, name, args.join(", "))
            }
        },
        ExprKind::Error => "_".to_string(),
    };
    (text, p)
}

/// [`print`] of a part of an expression, in parentheses where it binds looser than `min`.
fn part(tree: &Tree, (e, min): (ExprId, u8), subst: Subst) -> String {
    paren(print(tree, e, subst), min)
}

/// Why a check in a clause is offered no `guard`.
const IN_A_CLAUSE: &str =
    "it stands in a clause, which no `guard` comes before, so none is offered";

/// The one-line `guard` a fix inserts. It leaves by `todo` (`ghost-contracts-and-totality.md`,
/// item 5): a run that failed the check still traps, and the author decides what the function
/// does there instead.
fn guard_line(cond: &str) -> String {
    format!(
        "guard {} else {{ todo(\"{} is false here\") }}",
        cond,
        cond.replace('\\', "\\\\").replace('"', "\\\"")
    )
}

// ---------------------------------------------------------------------------------------------
// The analysis of one function
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct CallSite {
    callee: usize,
    ins: Vec<Option<usize>>,
    outs: Vec<Option<usize>>,
    result: Option<usize>,
    /// For each parameter of a struct type, a variable for each of its scalar field paths the
    /// callee's clauses read, holding the argument's at the call.
    paths: Vec<Vec<FieldPath>>,
}

/// A scalar field path Tier 1 follows: `s.a.b` of a binding `s` of a struct type, as its
/// field names, not through an array (`core-calculus.md`, item 13), with its variable and its
/// declared shape.
#[derive(Clone, Debug)]
struct FieldPath {
    names: Vec<String>,
    var: usize,
    shape: Shape,
}

/// The variables of a function, counted as they are given out.
struct Counter(usize);

impl Counter {
    /// A new variable, when one is wanted.
    fn alloc(&mut self, wanted: bool) -> Option<usize> {
        self.0 += usize::from(wanted);
        wanted.then(|| self.0 - 1)
    }
}

/// The variables of a function besides its bindings' and their paths' (`Fx::rest`).
struct Rest {
    sites: Vec<Site>,
    temps: [usize; 2],
    scratch: usize,
    probe: usize,
    measures: Vec<Vec<(usize, usize)>>,
    entry_measures: Vec<(usize, usize)>,
    compounds: Vec<Option<usize>>,
}

/// A scalar field path, as its field names, and a value of it.
type PathVal = (Vec<String>, Val);

/// The scalar field paths of a value of struct `name`, not through an array, each with its
/// declared shape: an integer field, and each scalar path of a struct field, in the order of
/// the declaration. Each takes one of `room`, which they are taken from only when they all fit.
/// `None` when there are more than `room`, and for a struct that contains itself, which no value
/// has (`E0225`).
fn scalar_paths(
    structs: &crate::structs::Structs,
    name: &str,
    room: &mut usize,
) -> Option<Vec<(Vec<String>, Shape)>> {
    scalar_paths_counted(structs, name, room, &mut 0)
}

/// How far [`path_count`] has counted a struct's scalar paths.
#[derive(Clone, Copy, Debug)]
enum Count {
    Unseen,
    /// Being counted: a struct met again here contains itself.
    Open,
    /// Counted, saturating; `None` for a struct that contains itself or reaches one that does.
    Done(Option<usize>),
}

/// [`scalar_paths`], adding to `visits` each struct it enters. Each struct's paths are counted
/// once, by its index, so counting takes a step per struct and per field whatever the number
/// of paths, which structs nested level by level double at each level, with fields of integers
/// or of none. The walk that lists the paths enters only a struct that has some, so it takes at
/// most a step per level of nesting for each path it lists, and lists none past the room.
fn scalar_paths_counted(
    structs: &crate::structs::Structs,
    name: &str,
    room: &mut usize,
    visits: &mut usize,
) -> Option<Vec<(Vec<String>, Shape)>> {
    let at = structs.position(name)?;
    let mut counts = vec![Count::Unseen; structs.defs.len()];
    let n = path_count(structs, at, &mut counts, visits)?;
    let left = room.checked_sub(n)?;
    let mut out = Vec::new();
    list_paths(structs, at, &counts, &mut Vec::new(), &mut out, visits);
    *room = left;
    Some(out)
}

/// The number of scalar paths of the struct at `at` in `structs.defs`, saturating, each struct
/// counted once in `counts`; `None` when it contains itself or reaches one that does, or names
/// a struct the module does not declare.
fn path_count(
    structs: &crate::structs::Structs,
    at: usize,
    counts: &mut [Count],
    visits: &mut usize,
) -> Option<usize> {
    match counts[at] {
        Count::Done(n) => return n,
        Count::Open => return None,
        Count::Unseen => {}
    }
    *visits = visits.saturating_add(1);
    counts[at] = Count::Open;
    let def = &structs.defs[at];
    let mut n = Some(0usize);
    for f in &def.fields {
        let k = match Fx::declared_shape(def.tree(), f.decl) {
            Shape::Int { .. } => Some(1),
            Shape::Struct(inner) => structs
                .position(&inner)
                .and_then(|i| path_count(structs, i, counts, visits)),
            Shape::Array(..) | Shape::Other => Some(0),
        };
        n = n.zip(k).map(|(a, b)| a.saturating_add(b));
    }
    counts[at] = Count::Done(n);
    n
}

/// Pushes to `out` the scalar paths of the struct at `at`, under the field names `prefix`,
/// entering only the struct fields that have some, as `counts` holds them.
fn list_paths(
    structs: &crate::structs::Structs,
    at: usize,
    counts: &[Count],
    prefix: &mut Vec<String>,
    out: &mut Vec<(Vec<String>, Shape)>,
    visits: &mut usize,
) {
    *visits = visits.saturating_add(1);
    let def = &structs.defs[at];
    for f in &def.fields {
        match Fx::declared_shape(def.tree(), f.decl) {
            shape @ Shape::Int { .. } => {
                let mut names = prefix.clone();
                names.push(f.name.clone());
                out.push((names, shape));
            }
            Shape::Struct(inner) => {
                let Some(i) = structs.position(&inner) else {
                    continue;
                };
                match counts[i] {
                    Count::Done(Some(0)) | Count::Done(None) | Count::Open | Count::Unseen => {}
                    Count::Done(Some(_)) => {
                        prefix.push(f.name.clone());
                        list_paths(structs, i, counts, prefix, out, visits);
                        prefix.pop();
                    }
                }
            }
            Shape::Array(..) | Shape::Other => {}
        }
    }
}

/// The declared shape of scalar field path `names` of a value of struct `name`.
fn path_shape(structs: &crate::structs::Structs, name: &str, names: &[String]) -> Option<Shape> {
    let (first, rest) = names.split_first()?;
    let def = structs.get(name)?;
    let f = def.fields.iter().find(|f| f.name == *first)?;
    match (Fx::declared_shape(def.tree(), f.decl), rest) {
        (shape @ Shape::Int { .. }, []) => Some(shape),
        (Shape::Struct(inner), _) => path_shape(structs, &inner, rest),
        _ => None,
    }
}

/// The binding and field names of `e` when it is a chain of fields of a binding, not through
/// an index: `s.a.b` is `s` and `["a", "b"]`, and `s` alone is `s` and none.
fn field_chain(tree: &Tree, resolution: &Resolution, e: ExprId) -> Option<(usize, Vec<String>)> {
    match &tree.expr(e).kind {
        ExprKind::Field { base, name } => {
            let (root, mut names) = field_chain(tree, resolution, *base)?;
            names.push(name.clone());
            Some((root, names))
        }
        ExprKind::Name(_) => resolution.names[e.0 as usize].map(|b| (b.0 as usize, Vec::new())),
        ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Unary { .. }
        | ExprKind::Binary { .. }
        | ExprKind::Index { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => None,
    }
}

/// The value of a name a clause reads, when an expression of literals alone comes in as it,
/// with the type of the parameter it comes in as.
type LiteralIn<'s> = &'s dyn Fn(ExprId) -> Option<(literals::Exact, Option<IntTy>)>;

/// The compared operands of the clause `e` of `tree` that a `guard` in the terms of a call or a
/// return writes otherwise, each with its text. A compared literal takes the type of the other
/// operand (`core-calculus.md`, item 5), and writing a clause in a caller's terms may change that
/// type, which would make the guard an error (`E0233`): an operand that is an expression of
/// literals alone once the arguments are put in, a literal written in the clause, one that
/// comes in as an argument, or an arithmetic of them, is written as its value with a suffix
/// where the type it would take does not hold it, so that the guard compares it exactly, as the
/// clause did. The suffix is that of the parameter it comes in as, where that type holds it,
/// and else that of the smallest standard type that does. `leaf` gives the type of a name or a
/// field path there, or none when it is not known, beside which a literal states its own type;
/// `literal` gives the value of a name an expression of literals alone comes in as.
fn retyped(
    tree: &Tree,
    e: ExprId,
    leaf: &dyn Fn(ExprId) -> Option<Int>,
    literal: LiteralIn,
) -> Vec<(ExprId, (String, u8))> {
    let mut out = Vec::new();
    retyped_into(tree, e, (leaf, literal), &mut out);
    out
}

fn retyped_into(
    tree: &Tree,
    e: ExprId,
    (leaf, literal): (&dyn Fn(ExprId) -> Option<Int>, LiteralIn),
    out: &mut Vec<(ExprId, (String, u8))>,
) {
    match &tree.expr(e).kind {
        ExprKind::Binary { op, lhs, rhs } => {
            let compares = match op {
                BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge => true,
                BinaryOp::Add
                | BinaryOp::Sub
                | BinaryOp::Mul
                | BinaryOp::Div
                | BinaryOp::Rem
                | BinaryOp::BitAnd
                | BinaryOp::BitOr
                | BinaryOp::BitXor
                | BinaryOp::Shl
                | BinaryOp::Shr
                | BinaryOp::And
                | BinaryOp::Or => false,
            };
            if compares {
                for (side, other) in [(*lhs, *rhs), (*rhs, *lhs)] {
                    let Some((v, place)) = side_value(tree, side, literal) else {
                        continue;
                    };
                    let fits = operand_int(tree, other, leaf)
                        .is_some_and(|t| v.fits(compared_type(&Ty::Int(t))));
                    // One that comes in as a parameter is written as its value, which its text,
                    // `~3` say, might not have beside `other`; the clause's own stays.
                    let suffix = if fits {
                        place.map(|_| String::new())
                    } else {
                        place
                            .filter(|t| v.fits(*t))
                            .or_else(|| INT_TYPES.iter().copied().find(|t| v.fits(*t)))
                            .map(|t| format!("_{}", t.name))
                    };
                    // A negated literal binds as a unary operator does, a plain one as a primary
                    // expression ([`prec`]).
                    if let Some(suffix) = suffix {
                        let sign = if v.negative { "-" } else { "" };
                        let text = format!("{}{}{}", sign, v.magnitude, suffix);
                        out.push((side, (text, if v.negative { 11 } else { 12 })));
                    }
                }
            }
            retyped_into(tree, *lhs, (leaf, literal), out);
            retyped_into(tree, *rhs, (leaf, literal), out);
        }
        ExprKind::Unary { operand, .. } => retyped_into(tree, *operand, (leaf, literal), out),
        ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Name(_)
        | ExprKind::Field { .. }
        | ExprKind::Index { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::If { .. }
        | ExprKind::Match { .. }
        | ExprKind::Error => {}
    }
}

/// The value of `e`, an operand of a clause of `tree`, once the arguments are put in, when it
/// is an expression of literals alone then: a literal of no suffix, one that comes in as an
/// argument (`literal`), with the type of its parameter, and their negations and arithmetic,
/// exact. None for any other operand, a bit operation or a shift of literals among them, whose
/// value depends on the type it takes.
fn side_value(
    tree: &Tree,
    e: ExprId,
    literal: LiteralIn,
) -> Option<(literals::Exact, Option<IntTy>)> {
    match &tree.expr(e).kind {
        ExprKind::Int { value, suffix } => match suffix {
            None => Some((literals::Exact::new(false, *value), None)),
            Some(_) => None,
        },
        ExprKind::Unary { op, operand } => match op {
            UnaryOp::Neg => side_value(tree, *operand, literal).map(|(v, t)| (v.negated(), t)),
            UnaryOp::Not | UnaryOp::BitNot => None,
        },
        ExprKind::Binary { op, lhs, rhs } => match op {
            BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Rem => {
                let (a, _) = side_value(tree, *lhs, literal)?;
                let (b, _) = side_value(tree, *rhs, literal)?;
                Some((literals::apply(*op, a, b, None)?, None))
            }
            BinaryOp::BitAnd
            | BinaryOp::BitOr
            | BinaryOp::BitXor
            | BinaryOp::Shl
            | BinaryOp::Shr
            | BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge
            | BinaryOp::And
            | BinaryOp::Or => None,
        },
        ExprKind::Name(_) | ExprKind::Field { .. } => literal(e),
        ExprKind::Bool(_)
        | ExprKind::Index { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::If { .. }
        | ExprKind::Match { .. }
        | ExprKind::Error => None,
    }
}

/// The integer type of the operand `e` of a clause in the terms `leaf` gives its names and
/// field paths, as the checker types an operation (`core-calculus.md`, item 5); none when it is
/// not known.
fn operand_int(tree: &Tree, e: ExprId, leaf: &dyn Fn(ExprId) -> Option<Int>) -> Option<Int> {
    let of = |x: ExprId| operand_int(tree, x, leaf);
    match &tree.expr(e).kind {
        ExprKind::Int { suffix: None, .. } => Some(Int::LITERAL),
        ExprKind::Int {
            suffix: Some(s), ..
        } => INT_TYPES
            .iter()
            .find(|t| t.name == s.as_str())
            .map(|t| Int::one(*t)),
        ExprKind::Name(_) | ExprKind::Field { .. } => leaf(e),
        ExprKind::Unary { op, operand } => match op {
            UnaryOp::Neg | UnaryOp::BitNot => of(*operand),
            UnaryOp::Not => None,
        },
        ExprKind::Binary { op, lhs, rhs } => match op {
            BinaryOp::Add
            | BinaryOp::Sub
            | BinaryOp::Mul
            | BinaryOp::Div
            | BinaryOp::Rem
            | BinaryOp::BitAnd
            | BinaryOp::BitOr
            | BinaryOp::BitXor => Some(of(*lhs)?.join(of(*rhs)?)),
            // A shift has its left operand's type.
            BinaryOp::Shl | BinaryOp::Shr => of(*lhs),
            BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge
            | BinaryOp::And
            | BinaryOp::Or => None,
        },
        ExprKind::Bool(_)
        | ExprKind::Index { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::If { .. }
        | ExprKind::Match { .. }
        | ExprKind::Error => None,
    }
}

/// The text [`retyped`] gives the operand `e`, if it gives one.
fn retyped_text(retyped: &[(ExprId, (String, u8))], e: ExprId) -> Option<(String, u8)> {
    retyped
        .iter()
        .find(|(at, _)| *at == e)
        .map(|(_, t)| t.clone())
}

fn chain_of(tree: &Tree, e: ExprId) -> Option<(String, Vec<String>)> {
    match &tree.expr(e).kind {
        ExprKind::Field { base, name } => {
            let (root, mut names) = chain_of(tree, *base)?;
            names.push(name.clone());
            Some((root, names))
        }
        ExprKind::Name(n) => Some((n.clone(), Vec::new())),
        ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Unary { .. }
        | ExprKind::Binary { .. }
        | ExprKind::Index { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::If { .. }
        | ExprKind::Error => None,
    }
}

/// Whether Tier 1 follows every value `e`, a clause in the Tier-1 fragment, reads: `read`
/// tells it for a name, or a chain of fields of one, and a literal reads nothing.
fn fragment_followed(tree: &Tree, e: ExprId, read: &dyn Fn(ExprId) -> Option<bool>) -> bool {
    if let Some(followed) = read(e) {
        return followed;
    }
    match &tree.expr(e).kind {
        ExprKind::Unary { operand, .. } => fragment_followed(tree, *operand, read),
        ExprKind::Binary { lhs, rhs, .. } => {
            fragment_followed(tree, *lhs, read) && fragment_followed(tree, *rhs, read)
        }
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

/// The field paths of parameter `param` that `e`, a clause of its function, reads.
fn clause_paths(tree: &Tree, e: ExprId, param: &str, out: &mut Vec<Vec<String>>) {
    let mut names = Vec::new();
    let mut at = e;
    while let ExprKind::Field { base, name } = &tree.expr(at).kind {
        names.insert(0, name.clone());
        at = *base;
    }
    if !names.is_empty() {
        if matches!(&tree.expr(at).kind, ExprKind::Name(n) if n == param) {
            out.push(names);
        }
        return;
    }
    // A clause Tier 1 reads lies in the fragment: comparisons, `and`, `not`, sums and negations.
    match &tree.expr(e).kind {
        ExprKind::Unary { operand, .. } => clause_paths(tree, *operand, param, out),
        ExprKind::Binary { lhs, rhs, .. } => {
            clause_paths(tree, *lhs, param, out);
            clause_paths(tree, *rhs, param, out);
        }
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
        | ExprKind::Error => {}
    }
}

#[derive(Clone, Debug)]
enum Site {
    None,
    Call(CallSite),
    /// The value of an `if` or of a remainder.
    Value(usize),
}

/// The states a loop's body sends to its next round by `continue` and to its exit by `break`.
#[derive(Debug, Default)]
#[cfg_attr(test, derive(PartialEq))]
struct Frame {
    /// The loop the frame is of, which each `break` and `continue` finds by the loop it targets
    /// (`Resolution::targets`).
    at: Option<StmtId>,
    breaks: Vec<Octagon>,
    continues: Vec<Octagon>,
}

impl Frame {
    fn copy(&self, steps: &mut Steps) -> Frame {
        let Frame {
            at,
            breaks,
            continues,
        } = self;
        Frame {
            at: *at,
            breaks: breaks.iter().map(|s| s.copy(steps)).collect(),
            continues: continues.iter().map(|s| s.copy(steps)).collect(),
        }
    }

    /// Whether two frames hold the same states, in order, each compared counted.
    fn same(&self, other: &Frame, steps: &mut Steps) -> bool {
        let same = |a: &[Octagon], b: &[Octagon], steps: &mut Steps| {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.same_bounds(y, steps))
        };
        same(&self.breaks, &other.breaks, steps) && same(&self.continues, &other.continues, steps)
    }
}

/// What analysing a loop from its entry state changes of [`Fx`] outside the recording pass,
/// all of it: the state at its exit, the obligations its analysis left unproven, which a
/// candidate around it reads, and the states it sent to each enclosing loop's frame, by `break`
/// or `continue` in its condition, which runs outside its own frame as the reference interpreter
/// runs it. [`Fx::loop_outcome`] computes it against stand-in frames, so that every state sent
/// lands in it, and [`Fx::apply_outcome`] applies it, whether it was just computed or replayed
/// from the memo.
///
/// The rest of `Fx`, field by field, is none of it:
/// - fixed for the whole function, read only: `syntax`, `tree`, `resolution`, `typing`,
///   `routing`, `structs`, `callees`, `src`, `vars`, `paths`, `sites`, `result`, `result_shape`,
///   `temps`, `scratch`, `probe`, `count`, `measures`, `entry_measures`, `pattern_shapes`,
///   `names`, `operand_sites`, `compounds`;
/// - a count whose values need only differ, which no outcome reads: `evals`, the stamps of
///   site values ([`Fx::evaluation`]); a replay rebases the stamps it restores
///   ([`LoopOutcome::restamped`]);
/// - written only while recording, which never replays from the memo: `report`, `retries`,
///   `queries`;
/// - restored by the statement or expression that changes it before it ends: `recording`,
///   `scope`, `stmt`, `heads`, `head_of`, `arm`, and `tracks`, which a loop's pass
///   pushes and truncates;
/// - scratch, written and read in the evaluation of one struct literal: `built`;
/// - read by the analysis and the same at every meeting of a loop: `tracks`, the measures of
///   the loops around it, which an assignment in it moves. Each loop around pushes its own at
///   each pass, from its text, and the state holds what they have moved by, so the memo's key
///   is the loop and its entry state;
/// - the memo itself and its instruments: `loop_memo`, `passes`, `replays`, and `steps`, the work
///   done, which a replay saves and so does not repeat.
///
/// A field added to `Fx` is placed in one of these, or in the outcome. The replay test
/// ([`check_with`] asking for [`Ask::replays`]) analyses each loop met again beside its memo's
/// outcome over the corpus and the generated programs, and fails where they differ.
#[derive(Debug)]
#[cfg_attr(test, derive(PartialEq))]
struct LoopOutcome {
    exit: Octagon,
    unproven: usize,
    escapes: Vec<Frame>,
}

impl LoopOutcome {
    fn copy(&self, steps: &mut Steps) -> LoopOutcome {
        let LoopOutcome {
            exit,
            unproven,
            escapes,
        } = self;
        LoopOutcome {
            exit: exit.copy(steps),
            unproven: *unproven,
            escapes: escapes.iter().map(|f| f.copy(steps)).collect(),
        }
    }

    /// Whether two outcomes are the same, each state compared counted.
    fn same(&self, other: &LoopOutcome, steps: &mut Steps) -> bool {
        self.unproven == other.unproven
            && self.exit.same_bounds(&other.exit, steps)
            && self.escapes.len() == other.escapes.len()
            && self
                .escapes
                .iter()
                .zip(&other.escapes)
                .all(|(a, b)| a.same(b, steps))
    }

    /// The outcome computed from entry `from`, replayed at entry `to`, equal to it but in its
    /// stamps: a variable the loop left as it was entered holds `to`'s evaluation, not
    /// `from`'s, so that a value read before the loop reads the same evaluation after it.
    fn restamped(&self, from: &Octagon, to: &Octagon, steps: &mut Steps) -> LoopOutcome {
        let mut out = self.copy(steps);
        out.exit.restamp(from, to);
        for frame in &mut out.escapes {
            for st in frame.breaks.iter_mut().chain(frame.continues.iter_mut()) {
                st.restamp(from, to);
            }
        }
        out
    }
}

/// A loop analysed outside the recording pass, from an entry state, and its outcome.
struct Memo {
    stmt: StmtId,
    entry: Octagon,
    outcome: LoopOutcome,
}

/// The replay test's state: whether a loop is being analysed again for it, how many loops met
/// again it compared, and the span of each whose replay differed from its analysis.
#[derive(Default)]
struct Replays {
    again: bool,
    compared: usize,
    differing: Vec<Span>,
}

/// The facts at the head of an enclosing loop, for an obligation inside it.
struct Head {
    span: Span,
    kept: Vec<String>,
    dropped: Vec<String>,
    /// Each conjunct of the loop's condition and each `guard` condition that is no candidate
    /// by its syntax, with why.
    refused: Vec<(String, &'static str)>,
}

/// A candidate fact at a loop head: an expression of the loop's text, or the non-strict form
/// of a strict comparison in its condition ([`loop-condition-candidates`]).
///
/// [`loop-condition-candidates`]: ../../docs/design-review.md#loop-condition-candidates
#[derive(Clone, Copy, Debug)]
enum Cand {
    Expr(ExprId),
    Weak(ExprId),
}

struct Fx<'a> {
    syntax: &'a FnSyntax,
    tree: &'a Tree,
    resolution: &'a Resolution,
    typing: &'a Typing,
    routing: Routing,
    structs: &'a crate::structs::Structs,
    callees: &'a [Option<Callee<'a>>],
    src: &'a str,
    /// The octagon variable of each integer binding.
    vars: Vec<Option<usize>>,
    /// The scalar field paths Tier 1 follows of each binding of a struct type.
    paths: Vec<Vec<FieldPath>>,
    /// The scalar field paths of each struct literal last evaluated, and their values then.
    built: Vec<Option<Vec<PathVal>>>,
    /// The variables of each expression that needs some.
    sites: Vec<Site>,
    result: Option<usize>,
    result_shape: Option<Shape>,
    /// Scratch variables: two for comparisons, one for self-referential assignments, one for
    /// the value a diagnostic names.
    temps: [usize; 2],
    scratch: usize,
    probe: usize,
    count: usize,
    report: Draft,
    /// The diagnostics written so far, the only way the walk writes one.
    told: Told,
    recording: bool,
    /// What the recording pass has seen of each check that may be refused (`E0508`), which
    /// [`Fx::refuse_settled`] decides once the walk has ended.
    seen: Vec<Seen>,
    /// A check, and the state of those that reach it counted from 0, where the walk predicts a
    /// trap whatever the state shows, which only the tests plant (`walk`).
    planted: Option<(Check, usize)>,
    /// How many states have reached the planted check so far.
    plant_seen: usize,
    /// Whether a routed `ensures` is being walked at a return ([`Self::ensures`]), where a
    /// diagnostic offers no `guard`. Such a clause holds no `return` or other leave: the
    /// checker refuses one (`E0237`) before Tier 1 runs, and walking one at each return would
    /// never end.
    clause: bool,
    /// The obligations decided unproven so far, recorded or not: a loop's candidate holds only
    /// where evaluating it adds none ([`Fx::refute_cand`]).
    unproven: usize,
    loops: Vec<Frame>,
    /// The bindings in scope, in declaration order, for valuations.
    scope: Vec<usize>,
    /// The innermost statement being checked, before which a `guard` goes.
    stmt: Option<StmtId>,
    heads: Vec<Head>,
    /// For each `while` statement, a variable for each of its `decreases` measures at the
    /// start of a round, and one for its value at the end.
    measures: Vec<Vec<(usize, usize)>>,
    /// For each of the function's `decreases` clauses, which together form one measure, a
    /// variable for its value on entry, against which a recursive call's is compared, and one
    /// for its value at the call, for a diagnostic.
    entry_measures: Vec<(usize, usize)>,
    /// For each statement that is a compound remainder `p %= e`, the variable of its value
    /// ([`Fx::binary`]).
    compounds: Vec<Option<usize>>,
    /// The measures of the enclosing loops' rounds, each followed by how much it has changed.
    tracks: Vec<Track>,
    /// The `E0502`s a refined `var` might fix.
    retries: Vec<Retry>,
    /// When the SMT cross-check asks for them, the query of each obligation discharged so far.
    queries: Option<Vec<smt::Query>>,
    /// The loop whose header, its condition and measures at the head of a round, is being
    /// read.
    head_of: Option<StmtId>,
    /// The evaluations of site variables given out so far ([`Fx::evaluation`]).
    evals: u32,
    /// What each variable is, for the internal error a stale read stops the compile with.
    names: Arc<[String]>,
    /// For the right operand of each `and` and `or`, the site variables its evaluation writes
    /// ([`Fx::sites_of_operands`]).
    operand_sites: Vec<Vec<usize>>,
    /// Each loop analysed outside the recording pass, with what its outcome depends on and the
    /// outcome ([`LoopOutcome`]): without it a loop would be analysed again for every round of
    /// every loop around it, in time exponential in their nesting.
    loop_memo: Vec<Memo>,
    /// When the replay test asks for it, its state ([`Ask::replays`]).
    replays: Option<Replays>,
    /// When the containment oracle asks for them, the states and values the recording pass
    /// claimed so far ([`Ask::states`]).
    states: Option<states::States>,
    /// The passes over a loop's body, for the test that keeps them linear in nesting.
    passes: usize,
    /// The meter of the check this is a pass of ([`Steps`]), which counts the work done on the
    /// states and which the report gives.
    steps: &'a mut Steps,
    /// The `match` arm written as an expression being checked, before which a `guard` goes
    /// once the arm is made a block, when no statement inside it is the innermost.
    arm: Option<ExprId>,
    /// The declared shape of each pattern binding: its payload field's, in its enum's tree.
    pattern_shapes: Vec<Option<Shape>>,
    /// The evaluation being walked, where the node it walks is evaluated at several points
    /// (`CheckId::at`): an `ensures` clause at a return.
    point: Option<Point>,
    /// Whether the obligations recorded are parts of one check, the landing of a built array
    /// literal, which the lowering checks once over every element ([`Self::land_built`]): each
    /// joins the obligation of its identity already recorded, which is proven only where each
    /// part is.
    parts: bool,
}

/// An `E0502` that declaring a `var` refined might fix: the diagnostic's index in the report,
/// the type and refinement the `var` would be declared with, and the binding the value reads,
/// when it is one.
struct Retry {
    diagnostic: usize,
    declared: (String, Refinement),
    read: Option<usize>,
}

/// A loop measure linear in bindings: `delta` follows its change since the round's start,
/// moved at each assignment to a binding in `terms` by the interval of that binding's change,
/// so that a decrease along every path survives the joins of the body.
struct Track {
    delta: usize,
    terms: Vec<Term>,
}

/// Checks one function, whose callees are `callees` in module order (`None` for a function
/// without a body). `src` is the text its spans point into, for the fixes.
#[cfg(test)]
fn check(f: &Function, callees: &[Option<Callee>], src: &str) -> Report {
    checked(f, callees, src, (Ask::default(), true)).0
}

/// What a run of Tier 1 writes besides its report, which only the instruments ask for, and
/// [`check`] spends nothing on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Ask {
    /// Each obligation Tier 1 discharges, as an SMT-LIB 2 query for the SMT cross-check
    /// ([`smt`]), which `mn smt` writes.
    pub queries: bool,
    /// Each loop met again outside the recording pass, analysed again beside the outcome its
    /// memo replays ([`LoopOutcome`]), for the test that the two agree.
    pub replays: bool,
    /// The state at each point of the recording pass and each integer expression's value there,
    /// for the containment oracle ([`states`]).
    pub states: bool,
}

/// What a run of Tier 1 wrote besides its report, as [`Ask`] asked.
#[derive(Clone, Debug, Default)]
pub struct Extras {
    pub queries: Vec<smt::Query>,
    /// How many loops met again the replay test analysed again beside their replays.
    pub replays_compared: usize,
    /// The span of each loop whose outcome, analysed again, differed from the one its memo
    /// replayed.
    pub replays_differing: Vec<Span>,
    /// What the recording pass claimed at each point, when asked.
    pub states: Option<states::States>,
}

/// [`check`], with what `ask` asks for besides the report.
pub fn check_with(
    f: &Function,
    callees: &[Option<Callee>],
    src: &str,
    ask: Ask,
) -> (Report, Extras) {
    checked(f, callees, src, (ask, true))
}

/// The errors Tier 1 reports of `f`, an edited function, and the steps the one pass took: with no
/// fix tried, since the gate asks only what is left.
pub(crate) fn left(f: &Function, callees: &[Option<Callee>], src: &str) -> (Vec<Diagnostic>, u64) {
    let (report, _) = checked(f, callees, src, (Ask::default(), false));
    (report.diagnostics, report.steps)
}

/// The check of `f`, with what `ask` asks for, and with the fixes that take a pass of their own
/// where `retry` says so.
fn checked(
    f: &Function,
    callees: &[Option<Callee>],
    src: &str,
    (ask, retry): (Ask, bool),
) -> (Report, Extras) {
    // One meter for every pass of this function's check: the first, and each a retry runs. A
    // pass is run only with a meter, so none goes uncounted.
    let mut steps = Steps::of_a_check();
    let (mut report, retries, extras) = run(f, callees, src, ask, &mut steps);
    report.first = steps.count();
    for r in retries.iter().filter(|_| retry) {
        if let Some(fix) = refined_var_fix(f, callees, src, &report.diagnostics, r, &mut steps) {
            report.diagnostics[r.diagnostic].proposals.insert(0, fix);
        }
    }
    report.steps = steps.count();
    // In the order of the source, each proposal with its diagnostic.
    let mut order: Vec<usize> = (0..report.diagnostics.len()).collect();
    order.sort_by_key(|&k| report.diagnostics[k].primary.start);
    report.diagnostics.sort_by_key(|d| d.primary.start);
    report.proposals = std::mem::take(&mut report.proposals)
        .into_iter()
        .map(|p| p.moved_to(|k| order.iter().position(|&o| o == k).unwrap_or(k)))
        .collect();
    (report, extras)
}

/// One pass of Tier 1 over a function, its diagnostics in the order it found them, and what
/// `ask` asks for besides; its work is counted on `steps`.
fn run(
    f: &Function,
    callees: &[Option<Callee>],
    src: &str,
    ask: Ask,
    steps: &mut Steps,
) -> (Report, Vec<Retry>, Extras) {
    walk(f, callees, src, (ask, None), steps)
}

/// [`run`], with a check whose trap the walk predicts whatever it shows, a false prediction the
/// tests plant (`test_a_false_trap_prediction_erases_no_check`); none outside them.
fn walk(
    f: &Function,
    callees: &[Option<Callee>],
    src: &str,
    (ask, planted): (Ask, Option<(Check, usize)>),
    steps: &mut Steps,
) -> (Report, Vec<Retry>, Extras) {
    let mut fx = Fx::new(f, callees, src, steps);
    fx.planted = planted;
    if ask.queries {
        fx.queries = Some(Vec::new());
    }
    if ask.replays {
        fx.replays = Some(Replays::default());
    }
    if ask.states {
        fx.states = Some(states::States {
            tracked: fx.tracked(),
            unwalked: fx.unwalked(),
            ..states::States::default()
        });
    }
    fx.route();
    let mut st = fx.start();
    fx.entry(&mut st);
    fx.body(&mut st);
    // Every state is seen: each check that may be refused is decided now, once.
    fx.refuse_settled();
    let (diagnostics, proposals) = fx.told.into_lists();
    let report = Report {
        obligations: fx.report.obligations,
        diagnostics,
        proposals,
        axioms: fx.report.axioms,
        variables: fx.count,
        steps: 0,
        first: 0,
    };
    let (replays_compared, replays_differing) = fx
        .replays
        .map(|r| (r.compared, r.differing))
        .unwrap_or_default();
    let extras = Extras {
        queries: fx.queries.unwrap_or_default(),
        replays_compared,
        replays_differing,
        states: fx.states.take(),
    };
    (report, fx.retries, extras)
}

/// The fix that declares a `var` refined, offered before the `guard` for the `E0502` of `r`, when
/// the value is a binding's name: Tier 1 checks the function again with each candidate declared
/// so, in the order of declaration, and offers the first after which that obligation holds and no
/// other fails. The candidates are that binding and the bindings named with it in a comparison,
/// each a `var` of the refinement's integer type declared without a refinement. A refinement of
/// any other `var` gives Tier 1 no fact about the value, and trying it would only slow the
/// re-check of an edit. It runs only once an obligation has failed, so code that proves pays
/// nothing for it.
fn refined_var_fix(
    f: &Function,
    callees: &[Option<Callee>],
    src: &str,
    before: &[Diagnostic],
    r: &Retry,
    steps: &mut Steps,
) -> Option<Proposal> {
    let (name, refinement) = &r.declared;
    let key = |d: &Diagnostic| (d.code, d.primary.start, d.primary.end);
    let failed = key(&before[r.diagnostic]);
    let bindings = &f.resolution.bindings;
    let tree = &f.syntax.tree;
    for b in compared_with(tree, f.resolution, r.read?) {
        let Some(t) = bindings[b]
            .ty
            .filter(|_| bindings[b].kind == BindingKind::Var)
        else {
            continue;
        };
        let TypeKind::Int {
            name: declared,
            refinement: None,
        } = &tree.ty(t).kind
        else {
            continue;
        };
        if declared != name {
            continue;
        }
        let mut syntax = f.syntax.clone();
        syntax.tree.types[t.0 as usize].kind = TypeKind::Int {
            name: name.clone(),
            refinement: Some(refinement.clone()),
        };
        let g = Function {
            syntax: &syntax,
            ..*f
        };
        let after = run(&g, callees, src, Ask::default(), steps).0.diagnostics;
        let fixed = after.iter().all(|d| key(d) != failed);
        let nothing_new = after
            .iter()
            .all(|d| before.iter().any(|o| key(o) == key(d)));
        if fixed && nothing_new {
            let text = refined_type_text(name, refinement);
            return Some(Proposal {
                message: format!("declare `{}` as `{}`", bindings[b].name, text),
                producer: Producer::DeclareRefined,
                edits: vec![Edit {
                    span: tree.ty(t).span,
                    replacement: text,
                }],
            });
        }
    }
    None
}

/// Binding `b` and the bindings named with it in a comparison of the function, by index in the
/// order of declaration. A name counts where arithmetic reaches it, as in `lo + 1 < hi`, and not
/// inside an index: `a[i] > a[best]` compares elements, and says nothing of `i` and `best`.
fn compared_with(tree: &Tree, resolution: &Resolution, b: usize) -> BTreeSet<usize> {
    let mut out = BTreeSet::from([b]);
    for (i, e) in tree.exprs.iter().enumerate() {
        let comparison = matches!(
            e.kind,
            ExprKind::Binary {
                op: BinaryOp::Eq
                    | BinaryOp::Ne
                    | BinaryOp::Lt
                    | BinaryOp::Le
                    | BinaryOp::Gt
                    | BinaryOp::Ge,
                ..
            }
        );
        if comparison {
            let names = named(tree, resolution, ExprId(i as u32));
            if names.contains(&b) {
                out.extend(names);
            }
        }
    }
    out
}

/// The bindings `e` names where arithmetic reaches them, by index.
fn named(tree: &Tree, resolution: &Resolution, e: ExprId) -> Vec<usize> {
    let mut out: Vec<usize> = resolution.names[e.0 as usize]
        .iter()
        .map(|id| id.0 as usize)
        .collect();
    match &tree.expr(e).kind {
        ExprKind::Binary { lhs, rhs, .. } => {
            out.extend(named(tree, resolution, *lhs));
            out.extend(named(tree, resolution, *rhs));
        }
        ExprKind::Unary { operand, .. } => out.extend(named(tree, resolution, *operand)),
        // A name is itself; arithmetic does not reach inside the others: an index or a field
        // reads an element, and a call, an aggregate, an `if` or a `match` gives a value of its
        // own.
        ExprKind::Int { .. }
        | ExprKind::Bool(_)
        | ExprKind::Name(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Call { .. }
        | ExprKind::Index { .. }
        | ExprKind::Field { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::If { .. }
        | ExprKind::Match { .. }
        | ExprKind::Error => {}
    }
    out
}

/// The declared shape of each binding a `match` pattern makes, by binding: its payload field's,
/// in its enum's tree, refinements included; none for every other binding.
fn pattern_shapes(f: &Function) -> Vec<Option<Shape>> {
    let mut out = vec![None; f.resolution.bindings.len()];
    for (m, e) in f.syntax.tree.exprs.iter().enumerate() {
        let ExprKind::Match { arms, .. } = &e.kind else {
            continue;
        };
        for (k, arm) in arms.iter().enumerate() {
            let PatternKind::Variant {
                enum_name,
                name,
                bindings: Some(bs),
                ..
            } = &arm.pattern.kind
            else {
                continue;
            };
            let Some(def) = f.structs.get_enum(enum_name) else {
                continue;
            };
            let Some((_, v)) = def.variant(name) else {
                continue;
            };
            for (i, b) in bs.iter().enumerate() {
                let field = match &b.field {
                    Some((n, _)) => v.field(n).map(|(_, fd)| fd),
                    None => v.fields.get(i),
                };
                let (Some(fd), Some(id)) =
                    (field, f.resolution.patterns.get(&(ExprId(m as u32), k, i)))
                else {
                    continue;
                };
                out[id.0 as usize] = Some(Fx::declared_shape(def.tree(), fd.decl));
            }
        }
    }
    out
}

fn is_int_type(tree: &Tree, t: TypeId) -> bool {
    matches!(tree.ty(t).kind, TypeKind::Int { .. })
}

impl<'a> Fx<'a> {
    /// The analysis of `f`, counting its work on `steps`, the meter of the check it is a pass of.
    fn new(
        f: &Function<'a>,
        callees: &'a [Option<Callee<'a>>],
        src: &'a str,
        steps: &'a mut Steps,
    ) -> Fx<'a> {
        let tree = &f.syntax.tree;
        let mut n = Counter(0);
        let result = n.alloc(f.syntax.result.is_some_and(|t| is_int_type(tree, t)));
        let vars = f
            .resolution
            .bindings
            .iter()
            .zip(&f.typing.bindings)
            .map(|(b, t)| match b.kind {
                BindingKind::Result => result,
                BindingKind::Param { .. }
                | BindingKind::Val
                | BindingKind::Var
                | BindingKind::Pattern => n.alloc(matches!(t, Ty::Int(_))),
            })
            .collect();
        // The rest of the function's variables, a field read's included, come first. A
        // binding's paths are followed only where they fit in what is left of the cap, so that
        // with them the function stays within it; past it, they are not, and its fields read
        // as their types and refinements, as elements do.
        let Rest {
            sites,
            temps,
            scratch,
            probe,
            measures,
            entry_measures,
            compounds,
        } = Fx::rest(f, callees, &mut n);
        let mut room = RELATIONAL_LIMIT.saturating_sub(n.0);
        let paths: Vec<Vec<FieldPath>> = f
            .typing
            .bindings
            .iter()
            .map(|t| {
                let Ty::Struct(s) = t else {
                    return Vec::new();
                };
                let mut left = room;
                let Some(listed) = scalar_paths(f.structs, s, &mut left) else {
                    return Vec::new();
                };
                room = left;
                listed
                    .into_iter()
                    .map(|(names, shape)| FieldPath {
                        names,
                        var: n.alloc(true).unwrap_or(0),
                        shape,
                    })
                    .collect()
            })
            .collect();
        let mut fx = Fx {
            syntax: f.syntax,
            tree,
            resolution: f.resolution,
            typing: f.typing,
            routing: f.routing,
            structs: f.structs,
            callees,
            src,
            vars,
            paths,
            built: vec![None; tree.exprs.len()],
            sites,
            result,
            result_shape: None,
            temps,
            scratch,
            probe,
            count: n.0,
            steps,
            report: Draft::default(),
            told: Told::default(),
            recording: true,
            seen: Vec::new(),
            planted: None,
            plant_seen: 0,
            clause: false,
            unproven: 0,
            loops: Vec::new(),
            scope: Vec::new(),
            stmt: None,
            heads: Vec::new(),
            measures,
            entry_measures,
            compounds,
            tracks: Vec::new(),
            retries: Vec::new(),
            queries: None,
            head_of: None,
            evals: 0,
            names: Arc::from(Vec::new()),
            operand_sites: Vec::new(),
            loop_memo: Vec::new(),
            replays: None,
            states: None,
            passes: 0,
            arm: None,
            pattern_shapes: pattern_shapes(f),
            point: None,
            parts: false,
        };
        let shape = f.syntax.result.map(|t| fx.own_shape(t));
        fx.result_shape = shape;
        fx.names = fx.site_names();
        fx.operand_sites = fx.sites_of_operands();
        fx
    }

    /// What each variable is: a site variable by its expression and its place.
    fn site_names(&self) -> Arc<[String]> {
        let name = &self.syntax.name;
        let mut names: Vec<String> = (0..self.count)
            .map(|v| format!("in `{}`, variable {}", name, v))
            .collect();
        for (i, site) in self.sites.iter().enumerate() {
            let e = ExprId(i as u32);
            let at = self.span(e);
            let what = format!("`{}` at {}:{}", self.own_text(e).0, at.line, at.col);
            let (var, of) = match site {
                Site::Value(v) => (Some(*v), "the value"),
                Site::Call(cs) => (cs.result, "the result"),
                Site::None => (None, ""),
            };
            if let Some(slot) = var.and_then(|v| names.get_mut(v)) {
                *slot = format!("in `{}`, {} of {}", name, of, what);
            }
        }
        for (i, var) in self.compounds.iter().enumerate() {
            let at = self.tree.stmts[i].span;
            let text = self.src.get(at.start..at.end).unwrap_or("");
            if let Some(slot) = var.and_then(|v| names.get_mut(v)) {
                *slot = format!(
                    "in `{}`, the value of `{}` at {}:{}",
                    name, text, at.line, at.col
                );
            }
        }
        names.into()
    }

    /// For the right operand of each `and` and `or`, the site variables its evaluation writes:
    /// those of every expression inside it.
    fn sites_of_operands(&self) -> Vec<Vec<usize>> {
        let tree = self.tree;
        let mut out = vec![Vec::new(); tree.exprs.len()];
        for x in &tree.exprs {
            let Some(rhs) = right_operand(&x.kind) else {
                continue;
            };
            let at = tree.expr(rhs).span;
            let mut vars = Vec::new();
            for (i, y) in tree.exprs.iter().enumerate() {
                if at.start <= y.span.start && y.span.end <= at.end {
                    site_vars(&self.sites[i], &mut vars);
                }
            }
            out[rhs.0 as usize] = vars;
        }
        out
    }

    /// The variable of `e`'s own value, where it has one: the site variable of a remainder, an
    /// `if`, a `match`, an index or a field.
    fn site_var(&self, e: ExprId) -> Option<usize> {
        match self.sites[e.0 as usize] {
            Site::Value(var) => Some(var),
            Site::None | Site::Call(_) => None,
        }
    }

    /// A new evaluation of a site variable: the stamp of the value it gives, which no other
    /// evaluation in the function has ([`Octagon::stamp`]).
    fn evaluation(&mut self) -> u32 {
        self.evals += 1;
        self.evals
    }

    /// The state a function's analysis starts from: every variable unconstrained, and named.
    fn start(&mut self) -> Octagon {
        let mut st = Octagon::new(self.count, self.steps);
        st.name(self.names.clone());
        st
    }

    /// The variables of a function besides its bindings' and their paths': each call site's,
    /// each value site's, a field read's included, which a path it follows leaves unused,
    /// the temporaries, the scratch and the probe, each measure's, and each compound remainder's.
    fn rest(f: &Function<'a>, callees: &'a [Option<Callee<'a>>], n: &mut Counter) -> Rest {
        let tree = &f.syntax.tree;
        let sites = tree
            .exprs
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let int = matches!(f.typing.exprs[i], Ty::Int(_));
                match &e.kind {
                    ExprKind::Call { .. } => {
                        let callee = f.resolution.calls[i];
                        match callee.and_then(|c| callees.get(c).copied().flatten()) {
                            Some(c) => {
                                let ct = c.tree();
                                let params = &c.params();
                                Site::Call(CallSite {
                                    callee: callee.unwrap_or(0),
                                    ins: params
                                        .iter()
                                        .map(|p| n.alloc(is_int_type(ct, p.ty)))
                                        .collect(),
                                    outs: params
                                        .iter()
                                        .map(|p| n.alloc(p.is_mut && is_int_type(ct, p.ty)))
                                        .collect(),
                                    result: n.alloc(c.result().is_some_and(|t| is_int_type(ct, t))),
                                    paths: params
                                        .iter()
                                        .map(|p| {
                                            let Ty::Struct(s) = Ty::of(ct, p.ty) else {
                                                return Vec::new();
                                            };
                                            let mut read = Vec::new();
                                            for clause in c.contracts() {
                                                clause_paths(ct, clause.expr, &p.name, &mut read);
                                            }
                                            read.sort();
                                            read.dedup();
                                            read.into_iter()
                                                .filter_map(|names| {
                                                    let shape = path_shape(f.structs, &s, &names)?;
                                                    Some(FieldPath {
                                                        names,
                                                        var: n.alloc(true).unwrap_or(0),
                                                        shape,
                                                    })
                                                })
                                                .collect()
                                        })
                                        .collect(),
                                })
                            }
                            None => Site::None,
                        }
                    }
                    ExprKind::If { .. }
                    | ExprKind::Match { .. }
                    | ExprKind::Index { .. }
                    | ExprKind::Field { .. }
                    | ExprKind::Binary {
                        op: BinaryOp::Rem, ..
                    } if int => Site::Value(n.alloc(true).unwrap_or(0)),
                    // A literal beyond the octagon's reach is a variable whose exact bounds
                    // hold its value.
                    ExprKind::Int { value, .. } if Exact::new(false, *value).is_far() => {
                        Site::Value(n.alloc(true).unwrap_or(0))
                    }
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
                    | ExprKind::Error => Site::None,
                }
            })
            .collect();
        let temps = [n.alloc(true).unwrap_or(0), n.alloc(true).unwrap_or(0)];
        let scratch = n.alloc(true).unwrap_or(0);
        let probe = n.alloc(true).unwrap_or(0);
        let measures = tree
            .stmts
            .iter()
            .map(|s| match &s.kind {
                StmtKind::While { decreases, .. } => decreases
                    .iter()
                    .map(|_| (n.alloc(true).unwrap_or(0), n.alloc(true).unwrap_or(0)))
                    .collect(),
                StmtKind::Binding { .. }
                | StmtKind::Assign { .. }
                | StmtKind::Guard { .. }
                | StmtKind::Return(_)
                | StmtKind::Break
                | StmtKind::Continue
                | StmtKind::Discard(_)
                | StmtKind::Expr(_) => Vec::new(),
            })
            .collect();
        let entry_measures = f
            .syntax
            .contracts
            .iter()
            .filter(|c| c.kind == ContractKind::Decreases)
            .map(|_| (n.alloc(true).unwrap_or(0), n.alloc(true).unwrap_or(0)))
            .collect();
        // A compound remainder `p %= e` is no expression's, so its value has a variable of its
        // own, which no expression's value is held in (`Fx::binary`). Tier 1 reads only a
        // program the checker accepted, where its place is an integer, or the `Any` of `todo` or
        // `unreachable`, which Tier 1 meets only in an empty state, since evaluating either
        // empties it first.
        let compounds = tree
            .stmts
            .iter()
            .map(|s| match &s.kind {
                StmtKind::Assign { op, .. } => match op {
                    AssignOp::Compound(BinaryOp::Rem) => n.alloc(true),
                    AssignOp::Set | AssignOp::Compound(_) => None,
                },
                StmtKind::Binding { .. }
                | StmtKind::While { .. }
                | StmtKind::Guard { .. }
                | StmtKind::Return(_)
                | StmtKind::Break
                | StmtKind::Continue
                | StmtKind::Discard(_)
                | StmtKind::Expr(_) => None,
            })
            .collect();
        Rest {
            sites,
            temps,
            scratch,
            probe,
            measures,
            entry_measures,
            compounds,
        }
    }

    // -- names, types and texts --------------------------------------------------------------

    /// The first binding named `name`, `result` aside: M1 has no shadowing.
    fn named(&self, name: &str) -> Option<usize> {
        self.resolution
            .bindings
            .iter()
            .position(|b| b.name == name && b.kind != BindingKind::Result)
    }

    fn own_bound(&self, b: &Bound) -> Val {
        match b {
            Bound::Int { negative, value } => bound_int(*negative, *value),
            Bound::Name(n) => self
                .named(n)
                .and_then(|i| self.vars[i])
                .map_or(TOP, var_val),
            Bound::Len(n) => match self.named(n).map(|i| &self.typing.bindings[i]) {
                Some(Ty::Array(len, _)) => int_literal(*len),
                _ => TOP,
            },
        }
    }

    fn own_shape(&self, t: TypeId) -> Shape {
        let tree = self.tree;
        match &tree.ty(t).kind {
            TypeKind::Int { name, refinement } => Shape::Int {
                int: IntTy::named(name),
                refine: refinement.as_ref().map(|r| {
                    Box::new(Refine {
                        lo: self.own_bound(&r.lo),
                        hi: self.own_bound(&r.hi),
                        inclusive: r.inclusive,
                        lo_text: bound_text(&r.lo),
                        hi_text: bound_text(&r.hi),
                        lo_of: None,
                        hi_of: None,
                        text: tree.render_type(t),
                        declared: literal_refinement(name, r),
                        lo_lit: bound_exact(&r.lo),
                        hi_lit: bound_exact(&r.hi),
                    })
                }),
            },
            TypeKind::Array { len, elem } => Shape::Array(*len, Box::new(self.own_shape(*elem))),
            TypeKind::Named(name) => Shape::Struct(name.clone()),
            TypeKind::Bool | TypeKind::Enum(_) | TypeKind::Error => Shape::Other,
        }
    }

    fn binding_shape(&self, b: usize) -> Shape {
        if let Some(shape) = self.pattern_shapes.get(b).cloned().flatten() {
            return shape;
        }
        match self.resolution.bindings[b].ty {
            Some(t) => self.own_shape(t),
            None => Shape::plain(&self.typing.bindings[b]),
        }
    }

    /// The shape of a callee's type at a call: its refinements' bounds name the call's
    /// arguments.
    fn callee_shape(&self, c: &Callee, site: &CallSite, args: &[Arg], t: TypeId) -> Shape {
        let tree = c.tree();
        let param = |n: &str| c.params().iter().position(|p| p.name == n);
        let len = |k: usize| match &tree.ty(c.params()[k].ty).kind {
            TypeKind::Array { len, .. } => Some(*len),
            TypeKind::Int { .. }
            | TypeKind::Bool
            | TypeKind::Named(_)
            | TypeKind::Enum(_)
            | TypeKind::Error => None,
        };
        let bound = |b: &Bound| match b {
            Bound::Int { negative, value } => bound_int(*negative, *value),
            Bound::Name(n) => param(n).and_then(|k| site.ins[k]).map_or(TOP, var_val),
            Bound::Len(n) => param(n).and_then(len).map_or(TOP, int_literal),
        };
        let passed = |b: &Bound| match b {
            Bound::Name(n) => param(n).and_then(|k| args.get(k)).map(|a| a.value),
            Bound::Len(_) | Bound::Int { .. } => None,
        };
        let text = |b: &Bound| match b {
            Bound::Name(n) => passed(b).map_or(n.clone(), |a| paren(self.own_text(a), OPERAND)),
            Bound::Len(n) => param(n)
                .and_then(len)
                .map_or(bound_text(b), |l| l.to_string()),
            Bound::Int { .. } => bound_text(b),
        };
        // A bound that names a parameter an expression of literals alone is passed as is that
        // value, exactly.
        let exact = |b: &Bound| match b {
            Bound::Name(n) => param(n).and_then(|k| args.get(k)).and_then(|a| {
                let literal = self.typing.exprs[a.value.0 as usize] == Ty::Int(Int::LITERAL);
                let v = literals::value(self.tree, &self.typing.literals, a.value)
                    .filter(|_| literal)?;
                Some(Exact::new(v.negative, v.magnitude))
            }),
            Bound::Int { .. } | Bound::Len(_) => bound_exact(b),
        };
        match &tree.ty(t).kind {
            TypeKind::Int { name, refinement } => Shape::Int {
                int: IntTy::named(name),
                refine: refinement.as_ref().map(|r| {
                    Box::new(Refine {
                        lo: bound(&r.lo),
                        hi: bound(&r.hi),
                        inclusive: r.inclusive,
                        lo_text: text(&r.lo),
                        hi_text: text(&r.hi),
                        lo_of: passed(&r.lo),
                        hi_of: passed(&r.hi),
                        text: tree.render_type(t),
                        declared: literal_refinement(name, r),
                        lo_lit: exact(&r.lo),
                        hi_lit: exact(&r.hi),
                    })
                }),
            },
            TypeKind::Array { len, elem } => {
                Shape::Array(*len, Box::new(self.callee_shape(c, site, args, *elem)))
            }
            // A struct tells a call's checks nothing more: its fields hold their refinements.
            TypeKind::Bool | TypeKind::Named(_) | TypeKind::Enum(_) | TypeKind::Error => {
                Shape::Other
            }
        }
    }

    /// The shape of field `field` of struct `name`, as its declaration gives it: a field's
    /// refinement has literal bounds.
    fn field_shape(&self, name: &str, field: &str) -> Shape {
        let Some(def) = self.structs.get(name) else {
            return Shape::Other;
        };
        let Some((_, f)) = def.field(field) else {
            return Shape::Other;
        };
        Self::declared_shape(def.tree(), f.decl)
    }

    /// The shape a type of a struct's declaration names, in its tree.
    fn declared_shape(tree: &Tree, t: TypeId) -> Shape {
        match &tree.ty(t).kind {
            TypeKind::Int { name, refinement } => Shape::Int {
                int: IntTy::named(name),
                refine: refinement.as_ref().map(|r| {
                    let bound = |b: &Bound| match b {
                        Bound::Int { negative, value } => bound_int(*negative, *value),
                        Bound::Name(_) | Bound::Len(_) => TOP,
                    };
                    Box::new(Refine {
                        lo: bound(&r.lo),
                        hi: bound(&r.hi),
                        inclusive: r.inclusive,
                        lo_text: bound_text(&r.lo),
                        hi_text: bound_text(&r.hi),
                        lo_of: None,
                        hi_of: None,
                        text: tree.render_type(t),
                        declared: literal_refinement(name, r),
                        lo_lit: bound_exact(&r.lo),
                        hi_lit: bound_exact(&r.hi),
                    })
                }),
            },
            TypeKind::Array { len, elem } => {
                Shape::Array(*len, Box::new(Self::declared_shape(tree, *elem)))
            }
            TypeKind::Named(name) => Shape::Struct(name.clone()),
            TypeKind::Bool | TypeKind::Enum(_) | TypeKind::Error => Shape::Other,
        }
    }

    /// The shape of the place a root binding and its steps name.
    fn place_shape(&self, root: Option<usize>, steps: &[Step]) -> Shape {
        let mut shape = root.map_or(Shape::Other, |b| self.binding_shape(b));
        for step in steps {
            shape = match (step, &shape) {
                (Step::Index(_), _) => shape.element(),
                (Step::Field(f), Shape::Struct(name)) => self.field_shape(name, f),
                (Step::Field(_), _) => Shape::Other,
            };
        }
        shape
    }

    /// Whether Tier 1 follows the value of `e`, so that a `guard` on it narrows what a later
    /// use reads: a literal, an integer binding, a field path it follows, an array's `.len`,
    /// and their sums, differences and negations.
    fn followed(&self, e: ExprId) -> bool {
        match &self.tree.expr(e).kind {
            ExprKind::Int { .. } => true,
            ExprKind::Name(_) => self.resolution.names[e.0 as usize]
                .is_some_and(|b| self.vars[b.0 as usize].is_some()),
            ExprKind::Field { base, name } => {
                self.path_var(e).is_some()
                    || (name == "len"
                        && matches!(self.typing.exprs[base.0 as usize], Ty::Array(..)))
            }
            ExprKind::Unary {
                op: UnaryOp::Neg,
                operand,
            } => self.followed(*operand),
            ExprKind::Binary {
                op: BinaryOp::Add | BinaryOp::Sub,
                lhs,
                rhs,
            } => self.followed(*lhs) && self.followed(*rhs),
            ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Index { .. }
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

    /// The caller's text, at a call with `args`, for `e`, a parameter of `callee` or a field
    /// path of one in its clause: the argument's text, or, for a field path, the field's value
    /// in a struct literal or the path of the argument. What it repeats goes into `from`.
    fn arg_text(
        &self,
        callee: Callee<'_>,
        args: &[Arg],
        e: ExprId,
        from: &mut Sources,
    ) -> Option<(String, u8)> {
        let read = self.arg_reading(callee, args, e)?;
        from.repeats.extend(read.repeats);
        Some(read.text)
    }

    /// Whether Tier 1 follows every value `e`, a clause of `callee` in the Tier-1 fragment,
    /// reads at a call with `args`, so that a `guard` written in the caller's terms narrows
    /// what the clause reads.
    fn clause_followed(&self, callee: Callee<'_>, args: &[Arg], e: ExprId) -> bool {
        let tree = callee.tree();
        let read = |e: ExprId| {
            let (root, names) = chain_of(tree, e)?;
            let k = callee.params().iter().position(|p| p.name == *root)?;
            Some(self.reading(args.get(k)?.value, &names).followed)
        };
        fragment_followed(tree, e, &read)
    }

    /// What [`Self::arg_text`] reads.
    fn arg_reading(&self, callee: Callee<'_>, args: &[Arg], e: ExprId) -> Option<Reading> {
        let (root, names) = chain_of(callee.tree(), e)?;
        let k = callee.params().iter().position(|p| p.name == *root)?;
        Some(self.reading(args.get(k)?.value, &names))
    }

    /// The integer type, in this function, of field path `names` of `at`, an expression of
    /// it, as [`Self::reading`] reads it: a struct literal's field is its value, and the rest
    /// of the path has the type its fields are declared with.
    fn reading_type(&self, mut at: ExprId, names: &[String]) -> Option<Int> {
        for (i, name) in names.iter().enumerate() {
            let field = match &self.tree.expr(at).kind {
                ExprKind::Construct { fields, .. } => fields.iter().find(|f| f.name == *name),
                ExprKind::Int { .. }
                | ExprKind::Bool(_)
                | ExprKind::Name(_)
                | ExprKind::Unary { .. }
                | ExprKind::Binary { .. }
                | ExprKind::Field { .. }
                | ExprKind::Index { .. }
                | ExprKind::Call { .. }
                | ExprKind::Variant { .. }
                | ExprKind::Array(_)
                | ExprKind::Repeat { .. }
                | ExprKind::Todo(_)
                | ExprKind::Unreachable(_)
                | ExprKind::If { .. }
                | ExprKind::Match { .. }
                | ExprKind::Error => None,
            };
            if let Some(f) = field {
                at = f.value;
                continue;
            }
            let mut t = self.typing.exprs[at.0 as usize].clone();
            for n in &names[i..] {
                t = match &t {
                    Ty::Struct(s) => self.structs.get(s)?.field(n)?.1.ty.clone(),
                    // An array's one field, `.len`: the checker allows no other.
                    Ty::Array(..) => Ty::Int(Int::one(USIZE)),
                    Ty::Int(_) | Ty::Bool | Ty::Enum(_) | Ty::Unit | Ty::Any => return None,
                };
            }
            return t.as_int();
        }
        self.typing.exprs[at.0 as usize].as_int()
    }

    /// How a `guard` in this function reads field path `names` of `at`, an expression of it: a
    /// struct literal's field is its value, and the rest of the path is read from `at` as it is.
    /// The length of an array that is no path is written as its number, and so is a value of
    /// literals alone ([`number`]).
    fn reading(&self, mut at: ExprId, names: &[String]) -> Reading {
        for (i, name) in names.iter().enumerate() {
            if let ExprKind::Construct { fields, .. } = &self.tree.expr(at).kind {
                if let Some(f) = fields.iter().find(|f| f.name == *name) {
                    at = f.value;
                    continue;
                }
            }
            let rest = &names[i..];
            let chain = field_chain(self.tree, self.resolution, at);
            // An array's only field is `.len`, which is a constant.
            let array = match &self.typing.exprs[at.0 as usize] {
                Ty::Array(n, _) => Some(*n),
                Ty::Int(_) | Ty::Bool | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit | Ty::Any => None,
            };
            if let (None, Some(n)) = (&chain, array) {
                return Reading {
                    text: (n.to_string(), 12),
                    followed: true,
                    repeats: None,
                };
            }
            // A path Tier 1 follows, or an array's length.
            let followed = chain.is_some_and(|(r, pre)| {
                let mut full = pre;
                full.extend(rest.iter().cloned());
                self.paths[r].iter().any(|p| p.names == full)
            }) || array.is_some();
            let text = format!("{}.{}", paren(self.own_text(at), 12), rest.join("."));
            return Reading {
                text: (text, 12),
                followed,
                repeats: Some(at),
            };
        }
        let number = self.literals_alone(at).map(number);
        Reading {
            repeats: number.is_none().then_some(at),
            // A number within the octagon's reach is a constant.
            followed: self.literal_value(at).is_some() || self.followed(at),
            text: number.map_or_else(|| self.own_text(at), |(text, binds, _)| (text, binds)),
        }
    }

    /// For a field path of `result` in this function's clause, or `result` itself: its text
    /// for a returned `value`, and what it reads.
    fn result_reading(&self, e: ExprId, value: ExprId) -> Option<Reading> {
        let (b, names) = field_chain(self.tree, self.resolution, e)?;
        (self.resolution.bindings[b].kind == BindingKind::Result)
            .then(|| self.reading(value, &names))
    }

    /// The variable of `e` when it is a scalar field path Tier 1 follows.
    fn path_var(&self, e: ExprId) -> Option<usize> {
        let (root, names) = field_chain(self.tree, self.resolution, e)?;
        let p = self.paths.get(root)?.iter().find(|p| p.names == names)?;
        Some(p.var)
    }

    /// The paths of binding `b` under `prefix`, each with its names after the prefix.
    fn paths_under(&self, b: usize, prefix: &[String]) -> Vec<(Vec<String>, FieldPath)> {
        self.paths.get(b).map_or(Vec::new(), |ps| {
            ps.iter()
                .filter(|p| p.names.starts_with(prefix))
                .map(|p| (p.names[prefix.len()..].to_vec(), p.clone()))
                .collect()
        })
    }

    /// The variables a binding's value is held in: its own and its field paths'.
    fn vars_of(&self, b: usize) -> Vec<usize> {
        let paths = self.paths.get(b).into_iter().flatten().map(|p| p.var);
        self.vars
            .get(b)
            .copied()
            .flatten()
            .into_iter()
            .chain(paths)
            .collect()
    }

    /// The scalar field paths of `e`, a value of a struct type already evaluated, with their
    /// values: a struct literal's as it built them, and a followed place's variables.
    fn struct_vals(&self, e: ExprId) -> Vec<(Vec<String>, Val)> {
        if let (ExprKind::Construct { .. }, Some(built)) =
            (&self.tree.expr(e).kind, &self.built[e.0 as usize])
        {
            return built.clone();
        }
        // Any other value's paths are left out: where they land, each takes its declared
        // bounds.
        field_chain(self.tree, self.resolution, e).map_or(Vec::new(), |(root, prefix)| {
            self.paths_under(root, &prefix)
                .into_iter()
                .map(|(rel, p)| (rel, var_val(p.var)))
                .collect()
        })
    }

    /// Binding `b`'s paths under `prefix` take the value of `e`, a struct already evaluated,
    /// all at once: a value that reads another of them reads it as it was.
    fn land(&mut self, st: &mut Octagon, b: usize, prefix: &[String], e: ExprId) {
        let vals = self.struct_vals(e);
        let mut dests: Vec<(FieldPath, Val)> = self
            .paths_under(b, prefix)
            .into_iter()
            .map(|(rel, p)| {
                let v = match vals.iter().find(|(n, _)| *n == rel) {
                    Some((_, v)) => v.clone(),
                    None => self.summary(st, &p.shape),
                };
                (p, v)
            })
            .collect();
        for i in 0..dests.len() {
            let var = dests[i].0.var;
            for later in dests.iter_mut().skip(i + 1) {
                if mentions(&later.1, var) {
                    later.1 = summary_of(st, &later.1);
                }
            }
            let (p, v) = dests[i].clone();
            self.track(st, p.var, &v);
            self.assign(st, p.var, &v);
            self.facts(st, p.var, &p.shape);
        }
    }

    /// Binding `b`'s paths under `prefix` keep only their types and refinements: after a call
    /// that takes them `mut`, and at the head of a loop that changes them.
    fn havoc_paths(&mut self, st: &mut Octagon, b: usize, prefix: &[String]) {
        for (_, p) in self.paths_under(b, prefix) {
            self.track(st, p.var, &TOP);
            st.forget(p.var);
            self.facts(st, p.var, &p.shape);
        }
    }

    /// The variable, at call `site`, of a callee's clause's field path `e` of one of its
    /// parameters.
    fn callee_path_var(
        &self,
        c: &Callee,
        site: &CallSite,
        e: ExprId,
        after: bool,
    ) -> Option<usize> {
        let tree = c.tree();
        let mut names = Vec::new();
        let mut at = e;
        while let ExprKind::Field { base, name } = &tree.expr(at).kind {
            names.insert(0, name.clone());
            at = *base;
        }
        let ExprKind::Name(n) = &tree.expr(at).kind else {
            return None;
        };
        let k = c.params().iter().position(|p| p.name == *n)?;
        if after && c.params()[k].is_mut {
            return None;
        }
        let p = site.paths.get(k)?.iter().find(|p| p.names == names)?;
        Some(p.var)
    }

    /// The value of `e` exactly, when it is an integer literal, negated or not.
    fn literal(&self, e: ExprId) -> Option<Exact> {
        match &self.tree.expr(e).kind {
            ExprKind::Int { value, .. } => Some(Exact::new(false, *value)),
            ExprKind::Unary {
                op: UnaryOp::Neg,
                operand,
            } => self.literal(*operand).map(Exact::negated),
            ExprKind::Bool(_)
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
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => None,
        }
    }

    /// The value of `e` when it is an expression of literals alone of one value, as the checker
    /// computes it in the type its literals take (`literals::value`).
    fn literals_alone(&self, e: ExprId) -> Option<literals::Exact> {
        if self.typing.exprs[e.0 as usize] != Ty::Int(Int::LITERAL) {
            return None;
        }
        literals::value(self.tree, &self.typing.literals, e)
    }

    /// [`Self::literals_alone`], within the octagon's reach.
    fn literal_value(&self, e: ExprId) -> Option<Val> {
        let v = self.literals_alone(e)?;
        let far = Exact::new(v.negative, v.magnitude).is_far();
        (!far).then(|| bound_int(v.negative, v.magnitude))
    }

    /// `e` as a `guard` writes it, for a check at `when`.
    fn guarded(&self, e: ExprId, when: Moment) -> Guarded {
        let own = self.own_text(e);
        let text = own.0.clone();
        let (held, ty, repeats) = match self.literals_alone(e).map(number) {
            Some((text, binds, ty)) => ((text, binds), ty, Vec::new()),
            None => {
                let ty = compared_type(&self.typing.exprs[e.0 as usize]);
                (own, ty, vec![e])
            }
        };
        Guarded {
            text,
            held,
            ty,
            repeats,
            when,
        }
    }

    /// An expression of this function on one line, with how tightly it binds: as written, the
    /// parentheses of its operands included, or, written over several lines, from the tree,
    /// which says only the head of an `if` or a `match`: no `guard` repeats one
    /// ([`Self::misplaced`]).
    fn own_text(&self, e: ExprId) -> (String, u8) {
        match self.one_line(e) {
            Some(text) => (text.to_string(), prec(&self.tree.expr(e).kind)),
            None => print(self.tree, e, &mut no_subst),
        }
    }

    /// `e` as written, where that is one line.
    fn one_line(&self, e: ExprId) -> Option<&'a str> {
        let at = self.span(e);
        self.src.get(at.start..at.end).filter(|t| !t.contains('\n'))
    }

    fn own_int(&self, name: &str) -> bool {
        self.resolution
            .bindings
            .iter()
            .zip(&self.typing.bindings)
            .any(|(b, t)| b.name == name && matches!(t, Ty::Int(_)))
    }

    fn outside(&self, e: ExprId) -> Option<String> {
        let path = |n: &str, names: &[String]| {
            let (_, t) = self
                .resolution
                .bindings
                .iter()
                .zip(&self.typing.bindings)
                .find(|(b, _)| b.name == n)?;
            path_ty(self.structs, t, names)
        };
        let names = Names {
            is_int: &|n| self.own_int(n),
            path_ty: &path,
        };
        outside_fragment(self.tree, e, &names)
    }

    fn callee_outside(&self, c: &Callee, e: ExprId) -> Option<String> {
        let s = c;
        // Only `requires` clauses are classified at a call, where `result` is not visible.
        let is_int = |n: &str| {
            s.params()
                .iter()
                .any(|p| p.name == n && is_int_type(s.tree(), p.ty))
        };
        let path = |n: &str, names: &[String]| {
            let p = s.params().iter().find(|p| p.name == n)?;
            path_ty(self.structs, &Ty::of(s.tree(), p.ty), names)
        };
        let names = Names {
            is_int: &is_int,
            path_ty: &path,
        };
        outside_fragment(s.tree(), e, &names)
    }

    fn span(&self, e: ExprId) -> Span {
        self.tree.expr(e).span
    }

    /// The check of `role` that `by` performs in the evaluation being walked.
    fn id(&self, by: Performer, role: Role) -> CheckId {
        CheckId::new(by, role, self.point)
    }

    /// The check of `role` that the expression `e` performs in the evaluation being walked.
    fn id_of(&self, e: ExprId, role: Role) -> CheckId {
        self.id(Performer::Expr(e), role)
    }

    // -- diagnostics -------------------------------------------------------------------------

    /// Records an obligation, proven or not. `paths` gives the states Tier 1 decided it on, each
    /// with the obligation as it stands there, computing again what the decision computed where
    /// it must. It is called only here, and only for an obligation proven while the SMT
    /// cross-check asks for queries, so that each query is built from the very states of the
    /// decision and nothing is spent on it otherwise.
    fn record(
        &mut self,
        kind: ObligationKind,
        span: Span,
        proven: bool,
        id: CheckId,
        paths: impl FnOnce(&mut Self) -> Vec<Path>,
    ) {
        let o = Obligation {
            kind,
            span,
            proven,
            detail: String::new(),
            id,
        };
        self.record_check(o, paths);
    }

    fn record_check(&mut self, o: Obligation, paths: impl FnOnce(&mut Self) -> Vec<Path>) {
        if !o.proven {
            self.unproven += 1;
        }
        if !self.recording {
            return;
        }
        // A part of one check joins the obligation of its identity, recorded by the part before.
        let joined = self
            .report
            .obligations
            .iter()
            .rposition(|p| self.parts && p.id == o.id && p.kind == o.kind);
        let obligation = joined.unwrap_or(self.report.obligations.len());
        if o.proven && self.queries.is_some() {
            let paths = self.quietly(paths);
            let query = smt::Query {
                obligation,
                text: smt::query(self, &o, paths),
            };
            if let Some(queries) = &mut self.queries {
                queries.push(query);
            }
        }
        match joined {
            Some(k) => self.report.obligations[k].proven &= o.proven,
            None => self.report.obligations.push(o),
        }
    }

    /// Runs `f` with nothing recorded: what it evaluates again records no obligation and emits
    /// no diagnostic.
    fn quietly<T>(&mut self, f: impl FnOnce(&mut Self) -> T) -> T {
        let was = self.recording;
        self.recording = false;
        let out = f(self);
        self.recording = was;
        out
    }

    fn anchor(&self) -> Anchor {
        match (self.stmt, self.syntax.body) {
            (Some(s), _) => Anchor::Before(s),
            (None, _) if self.arm.is_some() => self.arm.map_or(Anchor::Nowhere, Anchor::Arm),
            (None, Some(Body::Expr(e))) => Anchor::Body(e),
            _ => Anchor::Nowhere,
        }
    }

    /// A point of a failing state over the bindings in scope and `named`, as text, then the
    /// values the same point gives `extra`.
    fn valuation(
        &mut self,
        st: &Octagon,
        named: &[(String, usize)],
        extra: &[usize],
    ) -> (String, Vec<Exact>) {
        let mut names = Vec::new();
        let mut vars = Vec::new();
        for &b in &self.scope {
            let name = &self.resolution.bindings[b].name;
            if let Some(v) = self.vars[b] {
                names.push(name.clone());
                vars.push(v);
            }
            for p in &self.paths[b] {
                names.push(format!("{}.{}", name, p.names.join(".")));
                vars.push(p.var);
            }
        }
        for (n, v) in named {
            names.push(n.clone());
            vars.push(*v);
        }
        vars.extend(extra);
        let picked = st.pick(&vars, self.steps).unwrap_or_default();
        let text: Vec<String> = names
            .iter()
            .zip(&picked)
            .map(|(n, v)| format!("{} = {}", n, v))
            .collect();
        let values = picked.iter().skip(names.len()).copied().collect();
        (text.join(", "), values)
    }

    /// A `guard` stating clause `cond`, checked at `when`, where Tier 1 follows every value it
    /// reads, so that the guard narrows what the clause reads; otherwise none, and why.
    fn clause_guard(
        cond: String,
        followed: bool,
        at: &str,
        (when, from): (Moment, Sources),
    ) -> Offer {
        if followed {
            return Offer::Guard(Stated {
                cond,
                repeats: from.repeats,
                reads: from.reads,
                when,
            });
        }
        Offer::Not(format!(
            "{} the clause is `{}`, which reads a value Tier 1 does not follow, so no `guard` it can use states it",
            at, cond
        ))
    }

    /// `Tier 1 cannot rule out ...`: `with` follows a valuation, `without` stands for one.
    fn cannot_rule_out(valuation: &str, with: &str, without: &str) -> String {
        if valuation.is_empty() {
            format!("Tier 1 cannot rule out that {}", without)
        } else {
            format!("Tier 1 cannot rule out `{}`, {}", valuation, with)
        }
    }

    /// The edits that insert `line`, a `guard`, at `anchor`.
    fn guard_edit(&self, anchor: Anchor, line: &str) -> Option<Vec<Edit>> {
        match anchor {
            Anchor::Before(s) => {
                line_before(self.src, self.tree.stmt(s).span.start, line).map(|e| vec![e])
            }
            Anchor::After(b) => {
                let block = self.tree.block(b);
                Some(vec![match block.stmts.last() {
                    Some(&s) => {
                        let span = self.tree.stmt(s).span;
                        Edit {
                            span: point(self.src, span.end),
                            replacement: format!("\n{}{}", indent(self.src, span.start), line),
                        }
                    }
                    None => Edit {
                        span: point(self.src, block.span.start + 1),
                        replacement: format!("\n{}  {}", indent(self.src, block.span.start), line),
                    },
                }])
            }
            Anchor::Body(_) => body_block(self.syntax, self.src, line),
            Anchor::Arm(x) => Some(arm_block(self.tree, self.src, x, line)),
            Anchor::Operand(_) | Anchor::Nowhere => None,
        }
    }

    /// Writes a diagnostic of `code` in the recording pass, where `st`, the state it is raised
    /// in, is not trapped, and returns its index there. In a trapped state every run has met a
    /// check Tier 1 predicts always traps, so it refuses nothing there, and the check keeps the
    /// run-time check lowering writes for each one it finds no proof of (`Lowerer::proven`). Where
    /// no `guard` is offered, the message says why.
    fn emit(
        &mut self,
        st: &Octagon,
        code: Code,
        span: Span,
        message: String,
        offer: Offer,
        anchor: Anchor,
    ) -> Option<usize> {
        if !self.recording || st.is_trapped() {
            return None;
        }
        let placed = match offer {
            Offer::Guard(stated) => match self.misplaced(&stated, anchor) {
                Some(why) => Err(why),
                None => {
                    let line = guard_line(&stated.cond);
                    self.guard_edit(anchor, &line)
                        .map(|edits| (line, edits))
                        .ok_or_else(|| IN_A_CLAUSE.to_string())
                }
            },
            Offer::Not(why) => Err(why),
        };
        let message = match &placed {
            Ok(_) => message,
            Err(why) => format!("{}; {}", message, why),
        };
        let k = self.told.tell(code, span, message);
        if let Some((at, note)) = self.head_note() {
            self.told.relate(k, at, note);
        }
        if let Ok((line, edits)) = placed {
            self.told.fix(
                k,
                Proposal {
                    message: format!("insert `{}`", line),
                    producer: Producer::InsertGuard,
                    edits,
                },
            );
        }
        Some(k)
    }

    /// Why a `guard` at `anchor` that says `stated` would not stand for the check it states: it
    /// would do again what the check's value did, some run would pass it and never reach the
    /// check, or what it reads would change before the check reads it: a value it repeats,
    /// before that value is taken ([`guard::between`]).
    fn misplaced(&self, stated: &Stated, anchor: Anchor) -> Option<String> {
        // What a routed `ensures` evaluates at a return reads `result`, no binding of the body.
        if self.clause {
            return Some(IN_A_CLAUSE.to_string());
        }
        let targets = &self.resolution.targets;
        for &e in &stated.repeats {
            if self.typing.exprs[e.0 as usize] == Ty::Int(Int::LITERAL) {
                return Some(
                    "its literals would take the other side's type in a `guard`, so none is offered: bind its value to a `val`, and `guard` that"
                        .to_string(),
                );
            }
            let again = effects::of(self.tree, Body::Expr(e), targets);
            if let Some(&p) = again.writes.first() {
                return Some(format!(
                    "{} changes `{}`, which a `guard` that repeats it would change again, so none is offered",
                    self.writer(p),
                    self.root_name(p)
                ));
            }
            if again.leaves {
                return Some(
                    "it may leave before it has a value, which a `guard` that repeats it would do too, so none is offered"
                        .to_string(),
                );
            }
            let choice = |&x: &ExprId| self.tree.expr(x).kind.is_choice();
            if self.tree.subtree(e).exprs.iter().any(choice) {
                return Some(
                    "a `guard` that repeats an `if` or a `match` tells Tier 1 nothing of this one, so none is offered: bind its value to a `val`, and `guard` that"
                        .to_string(),
                );
            }
        }
        let some = |only: String| {
            format!(
                "it is checked only {}, so a `guard` before it would stop a run that is right, and none is offered",
                only
            )
        };
        let way = |when| {
            guard::between(self.tree, targets, anchor, when).map_err(|apart| match apart {
                Apart::Where(c) => some(format!("where `{}` holds", self.own_text(c).0)),
                Apart::Unless(c) => some(format!("where `{}` does not hold", self.own_text(c).0)),
                Apart::Round => some("where this loop runs a round".to_string()),
                Apart::Path => some("on some paths".to_string()),
                Apart::Clause => IN_A_CLAUSE.to_string(),
            })
        };
        let between = match way(stated.when) {
            Ok(between) => between,
            Err(why) => return Some(why),
        };
        if between.leaves {
            return Some(
                "the code before it may leave without reaching it, so a `guard` before that would stop a run that is right, and none is offered"
                    .to_string(),
            );
        }
        let changed = |read: &[usize], writes: &[ExprId]| {
            writes.iter().copied().find(|p| {
                let root = self.tree.place(*p).0;
                self.resolution.names[root.0 as usize]
                    .is_some_and(|b| read.contains(&(b.0 as usize)))
            })
        };
        let mut early = changed(&stated.reads, &between.writes);
        for &e in &stated.repeats {
            let before = match way(Moment::Has(e)) {
                Ok(before) => before,
                Err(why) => return Some(why),
            };
            let read = self.names_of(&self.own_text(e).0);
            early = early.or_else(|| changed(&read, &before.writes));
        }
        if let Some(p) = early {
            return Some(format!(
                "{} changes `{}` before this check reads it, so a `guard` would read it too early, and none is offered",
                self.writer(p),
                self.root_name(p)
            ));
        }
        // A `guard` before a loop narrows only the state the loop is entered with: for what its
        // header reads at the head of a round, one that reads a binding the loop changes says
        // nothing of a later round.
        match anchor {
            Anchor::Before(s) if self.head_of == Some(s) => {
                let mut changed = Vec::new();
                self.changed_stmt(s, &mut changed);
                self.names_of(&stated.cond).iter().any(|b| changed.contains(b)).then(|| {
                    "this loop changes what it reads, so a `guard` before the loop would not hold at a later round, and none is offered"
                        .to_string()
                })
            }
            Anchor::Before(_)
            | Anchor::After(_)
            | Anchor::Body(_)
            | Anchor::Arm(_)
            | Anchor::Operand(_)
            | Anchor::Nowhere => None,
        }
    }

    /// What writes the place `p`, as a message names it.
    fn writer(&self, p: ExprId) -> String {
        match self.tree.holders().exprs[p.0 as usize] {
            Some(Holder::Expr(e)) => match &self.tree.expr(e).kind {
                ExprKind::Call { callee, .. } => format!("`{}`", callee),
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
                | ExprKind::Error => "it".to_string(),
            },
            Some(Holder::Stmt(_)) => "an assignment in it".to_string(),
            None => "it".to_string(),
        }
    }

    /// The name of the binding the place `p` is a part of.
    fn root_name(&self, p: ExprId) -> String {
        print(self.tree, self.tree.place(p).0, &mut no_subst).0
    }

    /// What Tier 1 holds at the head of the innermost loop the walk stands in, the note a
    /// diagnostic raised there carries.
    fn head_note(&self) -> Option<(Span, String)> {
        let h = self.heads.last()?;
        let list = |v: &[String]| {
            v.iter()
                .map(|c| format!("`{}`", c))
                .collect::<Vec<_>>()
                .join(", ")
        };
        let kept = if h.kept.is_empty() {
            "no candidate fact".to_string()
        } else {
            list(&h.kept)
        };
        let dropped = if h.dropped.is_empty() {
            String::new()
        } else {
            format!(
                ", and dropped {}, which it cannot show inductive",
                list(&h.dropped)
            )
        };
        let refused: String = h
            .refused
            .iter()
            .map(|(c, why)| format!("; `{}` is no candidate, since {}", c, why))
            .collect();
        Some((
            h.span,
            format!(
                "at the head of this loop Tier 1 holds {}{}{}",
                kept, dropped, refused
            ),
        ))
    }

    /// The bindings `text`, a condition in this function's terms, names.
    fn names_of(&self, text: &str) -> Vec<usize> {
        mente_syntax::tokenize(text)
            .iter()
            .filter_map(|t| self.named(&text[t.span.start..t.span.end]))
            .collect()
    }

    /// `E0503` for each clause outside the Tier-1 fragment, unless the function routes them;
    /// with `@prove`, each is a trusted clause.
    fn route(&mut self) {
        let mut clauses = Vec::new();
        for c in &self.syntax.contracts {
            match c.kind {
                ContractKind::Requires => clauses.push(("requires", c.expr)),
                ContractKind::Ensures => clauses.push(("ensures", c.expr)),
                ContractKind::Decreases => {}
            }
        }
        for s in &self.tree.stmts {
            if let StmtKind::While { invariants, .. } = &s.kind {
                clauses.extend(invariants.iter().map(|i| ("invariant", *i)));
            }
        }
        let name = &self.syntax.name;
        let named = self.syntax.name_span.start;
        for (kw, e) in clauses {
            let Some(why) = self.outside(e) else {
                continue;
            };
            let clause = print(self.tree, e, &mut no_subst).0;
            if self.routing.prove {
                let of = if kw == "invariant" { "in" } else { "of" };
                let text = format!("{} {} {} {}", kw, clause, of, name);
                self.report.axioms.push((self.span(e), text));
                continue;
            }
            if self.routing.checked {
                continue;
            }
            let fix = |attr: &str, effect: &str| Proposal {
                message: format!("mark `{}` `@{}`: {}", name, attr, effect),
                producer: Producer::MarkClauses,
                edits: vec![Edit {
                    span: point(self.src, line_start(self.src, named)),
                    replacement: format!("{}@{}\n", indent(self.src, named), attr),
                }],
            };
            let k = self.told.tell(
                E0503,
                self.span(e),
                format!(
                    "`{} {}` lies outside the Tier-1 fragment, since it uses {}; mark `{}` `@checked` to check it at run time, or `@prove` to make it a trusted axiom until `mn prove` runs",
                    kw, clause, why, name
                ),
            );
            self.told
                .fix(k, fix("checked", "the clause becomes a run-time check"));
            self.told.fix(
                k,
                fix(
                    "prove",
                    "the clause becomes a trusted axiom until `mn prove` runs",
                ),
            );
        }
    }

    // -- the octagon operations that need scratch variables ----------------------------------

    /// Gives `var` the value `v`.
    fn assign(&mut self, st: &mut Octagon, var: usize, v: &Val) {
        let mentions = |t: &[Term]| t.iter().any(|t| t.var == var);
        let self_ref = match v {
            Val::Lin(t, _) => mentions(t),
            Val::Quot { base, num, .. } => mentions(&base.0) || mentions(&num.0),
            Val::Itv(..) | Val::Arr(_) | Val::Other => false,
        };
        if self_ref {
            let s = self.scratch;
            self.assign(st, s, v);
            st.forget(var);
            constrain_offset(st, var, &[Term::pos(s)], (0, 0, 0), self.steps);
            copy_far(st, var, &[Term::pos(s)], 0, self.steps);
            st.forget(s);
            return;
        }
        st.forget(var);
        match v {
            Val::Lin(t, c) => {
                constrain_offset(st, var, t, (*c, 0, 0), self.steps);
                copy_far(st, var, t, *c, self.steps);
            }
            Val::Quot { base, num, div } => {
                let num_itv = lin_interval(st, &num.0, num.1);
                let (qlo, qhi) = bounds::div(INF, num_itv, (*div, *div));
                constrain_offset(st, var, &base.0, (base.1, qlo, qhi), self.steps);
                if let Some(sum) = lin_add(st, &base.0, &num.0) {
                    let (llo, lhi) = bounds::neg(INF, bounds::rest(INF, num_itv, *div));
                    constrain_offset(st, var, &sum, (base.1 + num.1, llo, lhi), self.steps);
                }
            }
            Val::Itv(lo, hi) => constrain_offset(st, var, &[], (0, *lo, *hi), self.steps),
            Val::Arr(_) | Val::Other => {}
        }
    }

    /// A value as a linear form, put in `temp` when it is not one already.
    fn linear(&mut self, st: &mut Octagon, v: &Val, temp: usize) -> Option<Lin> {
        match v {
            Val::Lin(t, c) => Some((t.clone(), *c)),
            Val::Quot { .. } | Val::Itv(..) => {
                self.assign(st, temp, v);
                Some((vec![Term::pos(temp)], 0))
            }
            Val::Arr(_) | Val::Other => None,
        }
    }

    /// Adds `a - b <= k`.
    fn le(&mut self, st: &mut Octagon, a: &Val, b: &Val, k: i128) {
        let [t0, t1] = self.temps;
        if let (Some(x), Some(y)) = (self.linear(st, a, t0), self.linear(st, b, t1)) {
            let (terms, c) = match lin_add(st, &x.0, &neg_terms(&y.0)) {
                Some(t) => (t, x.1 - y.1),
                None => {
                    self.assign(st, t0, &Val::Lin(x.0, x.1));
                    self.assign(st, t1, &Val::Lin(y.0, y.1));
                    (vec![Term::pos(t0), Term::pos(t1).negated()], 0)
                }
            };
            st.add_lin(&terms, k - c, self.steps);
        }
        st.forget(t0);
        st.forget(t1);
    }

    fn constrain(&mut self, st: &mut Octagon, op: Rel, l: &Val, r: &Val) {
        match op {
            Rel::Lt => self.le(st, l, r, -1),
            Rel::Le => self.le(st, l, r, 0),
            Rel::Gt => self.le(st, r, l, -1),
            Rel::Ge => self.le(st, r, l, 0),
            Rel::Eq => {
                self.le(st, l, r, 0);
                self.le(st, r, l, 0);
            }
            Rel::Ne => {
                let mut below = st.copy(self.steps);
                self.le(&mut below, l, r, -1);
                self.le(st, r, l, -1);
                *st = below.join(st, self.steps);
            }
        }
    }

    /// Narrows `st` to the points where `c` has the value `polarity`.
    fn assume(&mut self, st: &mut Octagon, c: &Cond, polarity: bool) {
        if st.is_empty() {
            return;
        }
        match c {
            Cond::Const(b) => {
                if *b != polarity {
                    st.set_empty();
                }
            }
            Cond::Not(a) => self.assume(st, a, !polarity),
            Cond::And(a, b) | Cond::Or(a, b) => {
                if matches!(c, Cond::And(..)) == polarity {
                    self.assume(st, a, polarity);
                    self.assume(st, b, polarity);
                } else {
                    let mut x = st.copy(self.steps);
                    self.assume(&mut x, a, polarity);
                    self.assume(st, b, polarity);
                    *st = x.join(st, self.steps);
                }
            }
            Cond::Cmp(op, l, r) => {
                let op = if polarity { *op } else { flip(*op) };
                self.constrain(st, op, l, r);
            }
            Cond::Far(op, far) => {
                let op = if polarity { *op } else { flip(*op) };
                // A value of one term is compared through its variable, any other through the
                // scratch variable, which takes the bounds the octagon gives it.
                let (t, k) = match &far.0 {
                    Val::Lin(terms, k) if terms.len() == 1 => (terms[0], *k),
                    v @ (Val::Lin(..)
                    | Val::Quot { .. }
                    | Val::Itv(..)
                    | Val::Arr(_)
                    | Val::Other) => {
                        self.assign(st, self.scratch, v);
                        (Term::pos(self.scratch), 0)
                    }
                };
                constrain_far(st, op, t, k, far.1, self.steps);
                st.forget(self.scratch);
            }
            Cond::Unknown => {}
        }
    }

    /// The bounds of `v` in `st`, exactly, beyond the octagon's reach included: those the
    /// scratch variable takes from it. `None` for none.
    fn exact_range(&mut self, st: &Octagon, v: &Val) -> (Option<Exact>, Option<Exact>) {
        let mut s = st.copy(self.steps);
        let scratch = self.scratch;
        self.assign(&mut s, scratch, v);
        s.exact_bounds(self.scratch)
    }

    /// A state in which `c` fails, or `None` when it holds wherever `st` does.
    fn refute(&mut self, st: &Octagon, c: &Cond) -> Option<Octagon> {
        let mut s = st.copy(self.steps);
        self.assume(&mut s, c, false);
        (!s.is_empty()).then_some(s)
    }

    /// Adds the facts a scalar shape gives `var`. Where no value of `var` lies in its integer
    /// type, its narrowing is one Tier 1 predicts always traps, which ends no proof
    /// (`refusal::mark`): the state is marked trapped for the refusals, and `var` holds the
    /// whole of its type past it ([`whole`]).
    fn facts(&mut self, st: &mut Octagon, var: usize, shape: &Shape) {
        if let Shape::Int { int, refine } = shape {
            if let Some(t) = int {
                let (lo, hi) = int_range(*t);
                if outside(st, &var_val(var), *t) {
                    st.set_trapped();
                    st.forget(var);
                }
                constrain_offset(st, var, &[], (0, lo, hi), self.steps);
                // The ends of a 128-bit type lie beyond the octagon's reach, and are kept
                // beside it.
                if reaches_past_the_domain(*t) {
                    let lower = t.signed.then(|| Exact::new(true, t.min_magnitude()));
                    st.add_exact(var, lower, Some(Exact::new(false, t.max())), self.steps);
                }
            }
            if let Some(r) = refine {
                let v = var_val(var);
                let op = if r.inclusive { Rel::Le } else { Rel::Lt };
                match far(r.lo_lit) {
                    Some(c) => constrain_far(st, Rel::Ge, Term::pos(var), 0, c, self.steps),
                    None => self.constrain(st, Rel::Ge, &v, &r.lo),
                }
                match far(r.hi_lit) {
                    Some(c) => constrain_far(st, op, Term::pos(var), 0, c, self.steps),
                    None => self.constrain(st, op, &v, &r.hi),
                }
            }
        }
    }

    /// Each element of an array of this shape, as an interval.
    fn summary(&self, st: &Octagon, shape: &Shape) -> Val {
        match shape {
            Shape::Int { int, refine } => {
                // Without an integer type, the whole domain.
                let (mut lo, mut hi) = int.map_or(interval(st, &TOP), int_range);
                if let Some(r) = refine {
                    lo = lo.max(interval(st, &r.lo).0);
                    let top = interval(st, &r.hi).1;
                    hi = hi.min(if r.inclusive {
                        top
                    } else {
                        bounds::below(INF, top)
                    });
                }
                Val::Itv(lo, hi)
            }
            Shape::Array(_, e) => Val::Arr(Box::new(self.summary(st, e))),
            Shape::Struct(_) | Shape::Other => Val::Other,
        }
    }

    // -- obligations -------------------------------------------------------------------------

    /// A value entering a plain integer type: a run-time check unless its bounds fit. What this
    /// state shows of it ([`verdict`]): where the value always lies outside the type, `at most -1`
    /// or `at least 256`.
    fn fits(
        &mut self,
        st: &Octagon,
        v: &Val,
        t: Option<IntTy>,
        (span, id): (Span, CheckId),
    ) -> Verdict {
        let (lo, hi) = interval(st, v);
        let range = t.map(int_range);
        let proven = t.is_some_and(|t| within(st, v, t));
        let detail = t.map_or("into its type".to_string(), |t| {
            format!("into `{}`", t.name)
        });
        let o = Obligation {
            kind: ObligationKind::Range,
            span,
            proven: st.is_empty() || proven,
            detail,
            id,
        };
        self.record_check(o, |fx| vec![(st.copy(fx.steps), Goal::Fits(v.clone(), t))]);
        // An empty interval is a value no path computes, after an operation that always traps.
        let (tlo, thi) = range.unwrap_or((i128::MIN, i128::MAX));
        verdict(st, (lo, hi), Needs::Within(tlo, thi))
    }

    /// How the `E0508` of a narrowing Tier 1 proves always traps where it is reached reads
    /// ([`strict-defaults`]): `what` narrowed into `t` at `span`, with the fix of an expression
    /// of literals alone that keeps `refine`, the place's refinement, in view.
    ///
    /// [`strict-defaults`]: ../../docs/design-review.md#strict-defaults
    fn narrowing_wording(
        &self,
        (t, refine): (IntTy, Option<&Refine>),
        span: Span,
        what: Option<String>,
    ) -> Wording {
        Wording {
            span,
            what,
            rule: Rule::Narrowing(t),
            fix: self.suffix_fix(span, t, refine),
        }
    }

    /// How the `E0508` of an operation Tier 1 proves traps wherever it is reached reads, as a
    /// narrowing that always traps does ([`typed-operations-that-always-trap`]): a division or a
    /// remainder whose divisor is 0, a shift whose amount lies outside the width of its shifted
    /// operand's type, an index outside its array. `trap.operand` is the operand that traps it
    /// and `trap.rule` what the operation needs of it, which the message names beside what Tier
    /// 1 proves of it. Where the trap is meant, `unreachable` in the place of `trap.whole` says
    /// so and checks, which the diagnostic offers as its suggestion; otherwise the operand is to
    /// change. It is offered only where a run does nothing from the place of the expression that
    /// goes to the check but compute ([`guard::between`]): one that writes, leaves or never ends
    /// there would not reach it, or would have done more.
    ///
    /// [`typed-operations-that-always-trap`]: ../../docs/design-review.md#typed-operations-that-always-trap
    fn operation_wording(&self, trap: Trap) -> Wording {
        let text = self
            .src
            .get(trap.operand.start..trap.operand.end)
            .unwrap_or("the operand");
        // A compound assignment's operation is its right side alone, which the suggestion writes
        // `unreachable` in place of.
        let whole = self.span(trap.whole);
        let targets = &self.resolution.targets;
        let gone = guard::between(self.tree, targets, Anchor::Operand(trap.whole), trap.when);
        let reaches = gone.is_ok_and(|g| g.writes.is_empty() && !g.leaves && !g.endless);
        let place = if (whole.start, whole.end) == (trap.operand.start, trap.operand.end) {
            format!("in place of `{}`", text)
        } else {
            format!("in the {}'s place", trap.rule.operation())
        };
        let fix = Proposal {
            message: format!(
                "where the trap is meant, write `unreachable` {}; otherwise change `{}`",
                place, text
            ),
            producer: Producer::WriteUnreachable,
            edits: vec![Edit {
                span: whole,
                replacement: format!("unreachable(\"{}\")", trap.reason),
            }],
        };
        Wording {
            span: trap.operand,
            what: Some(text.to_string()),
            rule: trap.rule,
            fix: reaches.then(|| Remedy::Unreachable {
                fix,
                operand: text.to_string(),
            }),
        }
    }

    /// What this state shows of the narrowing of `v` into `t`, settled ([`Self::settle`]):
    /// where it always traps, it is reported as `what`, with a fix that keeps `refine`, the
    /// place's refinement, in view.
    fn settle_narrowing(
        &mut self,
        st: &mut Octagon,
        v: &Val,
        (t, refine): (IntTy, Option<&Refine>),
        (span, check): (Span, CheckId),
        what: Option<&Guarded>,
    ) {
        let found = self.fits(st, v, Some(t), (span, check));
        let shown = what.map(|w| w.text.clone());
        self.settle(st, check, found, |fx| {
            fx.narrowing_wording((t, refine), span, shown)
        });
    }

    /// The fix of an `E0508` whose value is an expression of literals alone, such as `~3` or
    /// `~3 | 1` narrowed into a `u8`: the place gives a literal no type, so `~3` is -4, an `i64`
    /// (`core-calculus.md`, item 5). Its first literal is written with the place's type,
    /// `~3_u8`, which gives the expression that type and, where its value then lies in the
    /// type, a value the narrowing fits. None where the expression would trap in that type or
    /// leave it, as `~256` and `~127_i8 - 1` do, or where the place's refinement does not hold
    /// the value it gives, as `u8[0..10]` does not hold `~3_u8`, 252. A machine-applicable fix
    /// is certain (`diagnostics.md`, item 4): `~` of a literal, into a place of no refinement or
    /// of one whose literal bounds hold the value, has that one repair. Any other expression, and
    /// a refinement whose bounds are names, get none: a suggestion Tier 1 cannot show checks,
    /// such as `~(1_u8 << 1) - 1` into `u8[0..=252]`, which it cannot rule out at -1 and 253,
    /// is not offered (Norman's decision on self-verifying fixes, 2026-11-15).
    ///
    /// The suffix gives its type to every literal beside this one, so the checker is asked first
    /// whether another expression changes with it, as `~9 % 7` does in `[~3, ~9 % 7 + 5]`. The
    /// literals it may reach lie in the value that lands: the least that holds this one and is
    /// narrowed into a place.
    fn suffix_fix(&self, span: Span, t: IntTy, refine: Option<&Refine>) -> Option<Remedy> {
        let tree = self.tree;
        let e = (0..tree.exprs.len())
            .map(|i| ExprId(i as u32))
            .find(|&e| tree.expr(e).span == span)?;
        if self.typing.exprs[e.0 as usize] != Ty::Int(Int::LITERAL) {
            return None;
        }
        // Its operations and literals, through operators alone; the first literal in the text
        // takes the suffix.
        let mut nodes = Vec::new();
        operator_literals(tree, e, &mut nodes)?;
        let first = nodes
            .iter()
            .copied()
            .filter(|&x| literal_leaf(tree, x))
            .min_by_key(|&x| tree.expr(x).span.start)?;
        // The value once its literals take `t`.
        let mut taken = self.typing.literals.clone();
        for &x in &nodes {
            taken[x.0 as usize] = Some(literals::Taken {
                ty: t,
                from: literals::From::Operands,
            });
        }
        let v = literals::value(tree, &taken, e).filter(|v| v.fits(t))?;
        let value = Exact::new(v.negative, v.magnitude);
        let held = match refine {
            None => Some(true),
            Some(r) => match (r.lo_lit, r.hi_lit) {
                (Some(lo), Some(hi)) => {
                    Some(lo <= value && if r.inclusive { value <= hi } else { value < hi })
                }
                (None, _) | (_, None) => None,
            },
        };
        if held == Some(false) {
            return None;
        }
        let complemented = complemented_literal(tree, e).is_some();
        let at = tree.expr(first).span;
        let replacement = format!("{}_{}", self.src.get(at.start..at.end)?, t.name);
        if !complemented || held != Some(true) {
            return None;
        }
        let holds = |x: ExprId| {
            let s = tree.expr(x).span;
            s.start <= span.start && span.end <= s.end
        };
        let whole = (0..tree.exprs.len())
            .map(|i| ExprId(i as u32))
            .filter(|&x| self.typing.places[x.0 as usize].is_some() && holds(x))
            .min_by_key(|&x| tree.expr(x).span.end - tree.expr(x).span.start)?;
        Some(Remedy::Suffix {
            fix: Proposal {
                message: format!(
                    "write the literal as `{}`, `{}`, so that `~` works in it",
                    t.name, replacement
                ),
                producer: Producer::StateComplementType,
                edits: vec![Edit {
                    span: at,
                    replacement,
                }],
            },
            value: e,
            whole,
            computed: v.magnitude,
        })
    }

    /// A value narrowed into a place of shape `shape`: its plain range may stay a run-time
    /// check, its refinement must be proven. `what` is the value as a `guard` writes it, or why none does. `by`
    /// performs the narrowing (`Role::Lands`) and the refinement, in the role `refines`.
    fn narrow(
        &mut self,
        st: &mut Octagon,
        v: &Val,
        shape: &Shape,
        (span, by, refines): (Span, Performer, Role),
        place: &str,
        what: Result<Guarded, String>,
    ) {
        match shape {
            // A place of no elements narrows nothing: no run narrows any element into it.
            Shape::Array(0, _) => {}
            Shape::Int { int, refine } => {
                // The refinement is checked whatever the narrowing shows: its obligation is
                // recorded in this state too, a trapped one included, where it writes nothing,
                // since another state's proof alone would erase its check.
                if let Some(t) = int {
                    let id = self.id(by, Role::Lands);
                    self.settle_narrowing(
                        st,
                        v,
                        (*t, refine.as_deref()),
                        (span, id),
                        what.as_ref().ok(),
                    );
                }
                if let Some(r) = refine {
                    let id = self.id(by, refines);
                    self.refinement(st, v, r, (span, id), place, what);
                }
            }
            Shape::Array(_, elem) => {
                let each = match v {
                    Val::Arr(s) => (**s).clone(),
                    Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) | Val::Other => TOP,
                };
                let place = format!("each element of {}", place);
                let why =
                    "Tier 1 follows no element of an array, so no `guard` it can use states it";
                self.narrow(
                    st,
                    &each,
                    elem,
                    (span, by, refines),
                    &place,
                    Err(why.to_string()),
                );
            }
            // A value of a struct already holds its fields' refinements.
            Shape::Struct(_) | Shape::Other => {}
        }
    }

    fn refinement(
        &mut self,
        st: &Octagon,
        v: &Val,
        r: &Refine,
        (span, id): (Span, CheckId),
        place: &str,
        what: Result<Guarded, String>,
    ) {
        let high_op = if r.inclusive { Rel::Le } else { Rel::Lt };
        // A literal bound beyond the octagon's reach is compared exactly.
        let low = match far(r.lo_lit) {
            Some(c) => Cond::Far(Rel::Ge, Box::new((v.clone(), c))),
            None => cmp(Rel::Ge, v.clone(), r.lo.clone()),
        };
        let high = match far(r.hi_lit) {
            Some(c) => Cond::Far(high_op, Box::new((v.clone(), c))),
            None => cmp(high_op, v.clone(), r.hi.clone()),
        };
        let fail_low = self.refute(st, &low);
        let fail_high = self.refute(st, &high);
        let failing = match (&fail_low, &fail_high) {
            (Some(s), _) | (None, Some(s)) => Some(s.copy(self.steps)),
            (None, None) => None,
        };
        self.record(
            ObligationKind::Refinement,
            span,
            failing.is_none(),
            id,
            |fx| {
                let within = Cond::And(Box::new(low), Box::new(high));
                vec![(st.copy(fx.steps), Goal::Holds(within))]
            },
        );
        let (Some(mut s), true) = (failing, self.recording) else {
            return;
        };
        let outside = format!("outside `{}`, the type of {}", r.text, place);
        let shown = what
            .as_ref()
            .map_or("the value".to_string(), |w| format!("`{}`", w.text));
        // A binding in scope, or a field path of one, which a valuation names.
        let scoped: Vec<usize> = self
            .scope
            .iter()
            .flat_map(|b| {
                self.vars[*b]
                    .into_iter()
                    .chain(self.paths[*b].iter().map(|p| p.var))
            })
            .collect();
        let in_scope = |t: &Term| scoped.contains(&t.var);
        let named = what.as_ref().is_ok_and(|w| {
            self.scope.iter().any(|b| {
                let name = &self.resolution.bindings[*b].name;
                *name == w.text
                    || self.paths[*b]
                        .iter()
                        .any(|p| format!("{}.{}", name, p.names.join(".")) == w.text)
            })
        });
        // A side whose bound lies beyond the octagon's reach fails at a value Tier 1 names
        // exactly: the nearest one outside the bound that the failing state allows.
        let far_side = match fail_low {
            Some(_) => far(r.lo_lit).map(|c| (false, c)),
            None => far(r.hi_lit).map(|c| (true, c)),
        };
        let message = if let Some((upper, c)) = far_side {
            let (lo, hi) = self.exact_range(&s, v);
            let value = if upper {
                let first = if r.inclusive {
                    c.plus(1).unwrap_or(c)
                } else {
                    c
                };
                lo.map_or(first, |l| l.max(first))
            } else {
                let last = c.plus(-1).unwrap_or(c);
                hi.map_or(last, |h| h.min(last))
            };
            match v {
                Val::Lin(t, 0) if named && t.len() == 1 && t.iter().all(in_scope) => format!(
                    "Tier 1 cannot rule out `{} = {}`, {}",
                    what.as_ref().map_or("", |w| w.text.as_str()),
                    value,
                    outside
                ),
                Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) | Val::Arr(_) | Val::Other => {
                    format!(
                        "Tier 1 cannot rule out that {} is {}, {}",
                        shown, value, outside
                    )
                }
            }
        } else {
            // The probe holds the value, outside the refinement on the side that fails.
            let probe = var_val(self.probe);
            self.assign(&mut s, self.probe, v);
            let (op, bound) = match fail_low {
                Some(_) => (Rel::Ge, &r.lo),
                None => (high_op, &r.hi),
            };
            self.assume(&mut s, &cmp(op, probe, bound.clone()), false);
            let (valuation, values) = self.valuation(&s, &[], &[self.probe]);
            let value = values.first().copied();
            let core = format!(
                "{} is {}, {}",
                shown,
                value.unwrap_or(Exact::from_i128(0)),
                outside
            );
            // The valuation determines the value only when the value is linear in the bindings in
            // scope; otherwise Tier 1 knows only an interval for it, and names a point of that alone.
            match v {
                Val::Lin(t, _) if !t.is_empty() && t.iter().all(in_scope) => {
                    if named {
                        format!("Tier 1 cannot rule out `{}`, {}", valuation, outside)
                    } else {
                        format!("Tier 1 cannot rule out `{}`, where {}", valuation, core)
                    }
                }
                Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) | Val::Arr(_) | Val::Other => {
                    format!("Tier 1 cannot rule out that {}", core)
                }
            }
        };
        let read = what.as_ref().ok().and_then(|w| {
            self.scope
                .iter()
                .copied()
                .find(|b| self.resolution.bindings[*b].name == w.text)
        });
        let offer = what.map(|w| {
            let x = paren(w.held, OPERAND);
            let mut repeats = w.repeats;
            let mut reads = Vec::new();
            // A literal bound takes the type of `x`, the other operand, and one outside it would
            // be an error (`E0233`): it states its own type, the place's, which a value that
            // has entered the place's plain type fits too, or else the smallest standard type
            // that holds it, so that the guard compares exactly (`core-calculus.md`, item 5).
            let place = r
                .declared
                .as_ref()
                .and_then(|(name, _)| INT_TYPES.iter().find(|t| t.name == name.as_str()));
            // It is written as its value, which an argument's text, `~3` or `100 + 200`, might not
            // say beside `x`.
            let mut bound = |lit: Option<Exact>, text: &str, of: Option<ExprId>| {
                let Some(c) = lit else {
                    match of {
                        Some(e) => repeats.push(e),
                        None => reads.extend(self.names_of(text)),
                    }
                    return text.to_string();
                };
                let suffix = place
                    .into_iter()
                    .chain(&INT_TYPES)
                    .find(|t| exact_in(c, **t))
                    .filter(|_| !exact_in(c, w.ty));
                suffix.map_or(c.to_string(), |t| format!("{}_{}", c, t.name))
            };
            let mut parts = Vec::new();
            if fail_low.is_some() {
                parts.push(format!("{} >= {}", x, bound(r.lo_lit, &r.lo_text, r.lo_of)));
            }
            if fail_high.is_some() {
                parts.push(format!(
                    "{} {} {}",
                    x,
                    high_op.symbol(),
                    bound(r.hi_lit, &r.hi_text, r.hi_of)
                ));
            }
            Offer::Guard(Stated {
                cond: parts.join(" and "),
                repeats,
                reads,
                when: w.when,
            })
        });
        let offer = offer.unwrap_or_else(Offer::Not);
        let anchor = self.anchor();
        let told = self.emit(st, E0502, span, message, offer, anchor);
        if let (Some(diagnostic), Some(declared)) = (told, r.declared.clone()) {
            self.retries.push(Retry {
                diagnostic,
                declared,
                read,
            });
        }
    }

    /// The check of the index `i`, at `span`, into an array of `len`: a run-time check unless
    /// Tier 1 proves it within the array, and `E0508` where it proves it outside wherever the
    /// index is reached, which marks the state for the refusals alone (`refusal::mark`). `of`
    /// is the element, or the place that is written, whose index it is ([`Self::index_trap`]).
    /// `id` is the check's; only an index's first check (`Role::Index`) may be refused, so that
    /// one index is refused once.
    fn index_check(
        &mut self,
        st: &mut Octagon,
        i: &Val,
        len: u128,
        (index, of, id): (ExprId, ExprId, CheckId),
    ) {
        let span = self.span(index);
        let (lo, hi) = interval(st, i);
        let n = i128::try_from(len).unwrap_or(INF);
        let o = Obligation {
            kind: ObligationKind::Index,
            span,
            proven: st.is_empty() || (lo >= 0 && hi < n),
            detail: format!("into an array of {}", len),
            id,
        };
        self.record_check(o, |fx| {
            vec![(st.copy(fx.steps), Goal::Index(i.clone(), len))]
        });
        if id.role != Role::Index {
            return;
        }
        let found = verdict(st, (lo, hi), Needs::Within(0, n - 1));
        self.settle(st, id, found, |fx| {
            let (whole, when) = fx.index_trap(index, of);
            fx.operation_wording(Trap {
                operand: span,
                rule: Rule::Index(len),
                whole,
                reason: "indexes past its array",
                when,
            })
        });
    }

    /// What `unreachable` takes the place of where `index`, an index of `of`, is refused, and
    /// when it is checked: the element that is read, once its index has its value, or, in a place
    /// that is written, which takes no `unreachable`, the index alone, whose check waits for
    /// every index of the place and for what the write waits for.
    fn index_trap(&self, index: ExprId, of: ExprId) -> (ExprId, Moment) {
        let holders = self.tree.holders();
        let mut place = of;
        loop {
            let site = match holders.exprs[place.0 as usize] {
                Some(Holder::Expr(h)) => Node::Expr(h),
                Some(Holder::Stmt(s)) => Node::Stmt(s),
                None => break,
            };
            let written = mente_syntax::tree::Step::Indexes(place);
            if self.tree.evaluated(site).contains(&written) {
                return (index, Moment::Reaches(place));
            }
            match site {
                // The element is the start of a longer place.
                Node::Expr(h) if self.tree.place(h).0 == self.tree.place(place).0 => place = h,
                Node::Expr(_) | Node::Stmt(_) => break,
            }
        }
        (of, Moment::Acts(Node::Expr(of)))
    }

    /// The function's `ensures`, at a return of `v` or at the end of its body. Each in the Tier-1
    /// fragment is proven here or reported (`E0505`). Each routed one, checked at run time by
    /// `@checked` or trusted by `@prove`, is evaluated at this return by a run all the same, so it
    /// is walked here as every other expression a run evaluates is: what each of its operations
    /// needs is recorded, what its calls need is proven, as in a routed `requires` (`E0502`,
    /// `E0504`, with no `guard`, which would read `result` in the body), and one Tier 1 proves
    /// always traps is refused (`E0508`, [`typed-operations-that-always-trap`]) where it traps at
    /// every return that reaches it, since one site reached at several returns traps always only
    /// where it traps at each ([`Self::settle`], [`Self::refuse_settled`]). A `return` inside it
    /// ends its path there (`clause`). It is assumed nowhere: a fact it states is no fact of Tier
    /// 1's.
    ///
    /// [`typed-operations-that-always-trap`]: ../../docs/design-review.md#typed-operations-that-always-trap
    fn ensures(
        &mut self,
        st: &Octagon,
        v: &Val,
        span: Span,
        value: Option<ExprId>,
        anchor: Anchor,
        ret: Option<StmtId>,
    ) {
        if st.is_empty() {
            return;
        }
        // The `return` it is at, or none at the end of the body.
        let (at, by, point) = match ret {
            Some(r) => ("at this return", Performer::Stmt(r), Point::Return(r)),
            None => ("at its end", Performer::End, Point::End),
        };
        // What the clauses evaluate is evaluated at this return (`CheckId::at`).
        let outer = self.point.replace(point);
        let mut out = st.copy(self.steps);
        let mut extra = Vec::new();
        if let (Some(r), Some(shape)) = (self.result, self.result_shape.clone()) {
            self.assign(&mut out, r, v);
            self.facts(&mut out, r, &shape);
            extra.push(("result".to_string(), r));
        }
        // A struct result's field paths, which its `ensures` may read, take the value's.
        let result = self
            .resolution
            .bindings
            .iter()
            .position(|b| b.kind == BindingKind::Result);
        if let (Some(rb), Some(e)) = (result, value) {
            if !self.paths[rb].is_empty() {
                self.land(&mut out, rb, &[], e);
                for p in self.paths[rb].clone() {
                    extra.push((format!("result.{}", p.names.join(".")), p.var));
                }
            }
        }
        let name = self.syntax.name.clone();
        let syntax = self.syntax;
        // A run evaluates the routed clauses in order, each past the ones before it, so they are
        // walked in one state: where an earlier one traps, a later one is not reached. None is
        // assumed to hold after it, since `@prove` trusts a clause it does not check. The state is
        // copied at the first of them, so a function with none copies nothing.
        let mut routed: Option<Octagon> = None;
        for (k, c) in syntax.contracts.iter().enumerate() {
            if c.kind != ContractKind::Ensures {
                continue;
            }
            let n = u16::try_from(k).unwrap_or(u16::MAX);
            if !self.proves_at_returns(c) {
                // The oracle makes no claim inside it (`Self::unwalked`), so nothing of it is
                // written for the oracle either.
                let mut s = match routed.take() {
                    Some(s) => s,
                    None => out.copy(self.steps),
                };
                let states = self.states.take();
                let was = std::mem::replace(&mut self.clause, true);
                self.cond(&mut s, c.expr);
                self.clause = was;
                self.states = states;
                routed = Some(s);
                continue;
            }
            let mut s = out.copy(self.steps);
            let k = self.cond(&mut s, c.expr);
            let failing = self.refute(&s, &k);
            let id = CheckId::new(by, Role::Ensures(n), None);
            self.record(ObligationKind::Ensures, span, failing.is_none(), id, |_| {
                vec![(s, Goal::Holds(k))]
            });
            let Some(failing) = failing else {
                continue;
            };
            let clause = print(self.tree, c.expr, &mut no_subst).0;
            // `result`, and a field path of it, read the returned value.
            let read = |id: ExprId| value.and_then(|v| self.result_reading(id, v));
            // A literal the returned value's type would not hold states its own.
            let leaf = |id: ExprId| match (read(id), value) {
                // `result`, or a field path of it, read in the returned value.
                (Some(_), Some(v)) => {
                    let (_, names) = field_chain(self.tree, self.resolution, id)?;
                    self.reading_type(v, &names)
                }
                (Some(_), None) => None,
                (None, _) => self.typing.exprs[id.0 as usize].as_int(),
            };
            // An expression of literals alone returned comes in as `result`, in its type.
            let literal = |id: ExprId| {
                let v = value?;
                let (_, names) = field_chain(self.tree, self.resolution, id)?;
                read(id).filter(|_| names.is_empty())?;
                if self.typing.exprs[v.0 as usize] != Ty::Int(Int::LITERAL) {
                    return None;
                }
                let x = literals::value(self.tree, &self.typing.literals, v)?;
                let place = self
                    .syntax
                    .result
                    .and_then(|t| int_of(&Ty::of(self.tree, t)));
                Some((x, place))
            };
            let retyped = retyped(self.tree, c.expr, &leaf, &literal);
            let mut from = Sources::default();
            let mut subst = |id: ExprId, _: &str| {
                retyped_text(&retyped, id).or_else(|| match read(id) {
                    Some(r) => {
                        from.repeats.extend(r.repeats);
                        Some(r.text)
                    }
                    None => {
                        let own = field_chain(self.tree, self.resolution, id);
                        from.reads.extend(own.map(|(b, _)| b));
                        None
                    }
                })
            };
            let here = print(self.tree, c.expr, &mut subst).0;
            let followed = fragment_followed(self.tree, c.expr, &|id| {
                read(id)
                    .map(|r| r.followed)
                    .or_else(|| chain_of(self.tree, id).map(|_| self.followed(id)))
            });
            let (valuation, _) = self.valuation(&failing, &extra, &[]);
            let what = format!("`ensures {}` of `{}` {}", clause, name, at);
            let message = Fx::cannot_rule_out(
                &valuation,
                &format!("which violates {}", what),
                &format!("{} fails", what),
            );
            let when = value.map_or(Moment::Now, Moment::Lands);
            let offer = Fx::clause_guard(here, followed, at, (when, from));
            self.emit(st, E0505, span, message, offer, anchor);
        }
        self.point = outer;
    }

    // -- the containment oracle's records ([`states`]) ----------------------------------------

    /// Whether `c` is an `ensures` Tier 1 proves at each return: one in the Tier-1 fragment. One
    /// outside it is routed, checked at run time by `@checked` or trusted by `@prove`, and walked at
    /// each return only for what its operations need ([`Self::ensures`]).
    fn proves_at_returns(&self, c: &mente_syntax::tree::Contract) -> bool {
        c.kind == ContractKind::Ensures && self.outside(c.expr).is_none()
    }

    /// The clauses the oracle makes no claim inside: each routed `ensures`
    /// ([`Self::proves_at_returns`]), which the walk enters at each return only for what its
    /// operations need, and so in the state of each return apart.
    fn unwalked(&self) -> Vec<ExprId> {
        self.syntax
            .contracts
            .iter()
            .filter(|c| c.kind == ContractKind::Ensures && !self.proves_at_returns(c))
            .map(|c| c.expr)
            .collect()
    }

    /// Each variable Tier 1 follows of a binding: the binding's own, and its field paths'.
    fn tracked(&self) -> Vec<states::Tracked> {
        let mut out = Vec::new();
        for (b, var) in self.vars.iter().enumerate() {
            if let Some(var) = *var {
                out.push(states::Tracked {
                    var,
                    binding: b,
                    path: Vec::new(),
                });
            }
            for p in &self.paths[b] {
                out.push(states::Tracked {
                    var: p.var,
                    binding: b,
                    path: p.names.clone(),
                });
            }
        }
        out
    }

    /// Records `st` at `at`, cut down to the variables of the bindings in scope, when the
    /// oracle asks and this is the recording pass.
    fn note_point(&mut self, st: &Octagon, at: states::Point) {
        if !self.recording || self.states.is_none() {
            return;
        }
        let mut vars = Vec::new();
        for &b in &self.scope {
            vars.extend(self.vars[b]);
            vars.extend(self.paths[b].iter().map(|p| p.var));
        }
        let facts = states::facts(st, &vars);
        if let Some(s) = &mut self.states {
            s.points.push((at, facts));
        }
    }

    /// Records the value `v` of `e` in `st`, an array's by its elements', when the oracle asks
    /// and this is the recording pass.
    fn note_value(&mut self, st: &Octagon, e: ExprId, v: &Val) {
        if !self.recording || self.states.is_none() {
            return;
        }
        let each = element_of(v);
        let (empty, lo, hi) = if st.is_empty() {
            (true, None, None)
        } else {
            let (lo, hi) = interval(st, each);
            (false, states::bound(lo), states::bound(hi))
        };
        if let Some(s) = &mut self.states {
            s.values.push(states::Value {
                expr: e,
                empty,
                lo,
                hi,
            });
        }
    }

    // -- the walk ------------------------------------------------------------------------------

    fn entry(&mut self, st: &mut Octagon) {
        for i in 0..self.syntax.params.len() {
            if let Some(v) = self.vars[i] {
                let shape = self.binding_shape(i);
                self.facts(st, v, &shape);
            }
            for p in self.paths[i].clone() {
                self.facts(st, p.var, &p.shape);
            }
            self.scope.push(i);
        }
        // The function's clauses change nothing (`Fx::changes_nothing`), whether they are
        // checked at run time or erased.
        let syntax = self.syntax;
        for c in &syntax.contracts {
            self.changes_nothing(c.expr, "clause");
        }
        for c in &syntax.contracts {
            if c.kind == ContractKind::Requires {
                let k = self.cond(st, c.expr);
                self.assume(st, &k, true);
            }
        }
        let measures = syntax
            .contracts
            .iter()
            .filter(|c| c.kind == ContractKind::Decreases);
        for (c, (m, _)) in measures.zip(self.entry_measures.clone()) {
            let v = self.eval(st, c.expr);
            self.assign(st, m, &v);
        }
    }

    fn body(&mut self, st: &mut Octagon) {
        let shape = self.result_shape.clone();
        let place = format!("the result of `{}`", self.syntax.name);
        match self.syntax.body {
            Some(Body::Expr(e)) => {
                let v = match &shape {
                    Some(s) => self.eval_into(st, e, s, &place),
                    None => self.eval(st, e),
                };
                self.ensures(st, &v, self.span(e), Some(e), Anchor::Body(e), None);
            }
            Some(Body::Block(b)) => {
                let v = self.block(st, b, shape.as_ref());
                let last = self.tree.block(b).stmts.last().copied();
                let tail = last.and_then(|s| match self.tree.stmt(s).kind {
                    StmtKind::Expr(e) => Some(e),
                    StmtKind::Binding { .. }
                    | StmtKind::Assign { .. }
                    | StmtKind::While { .. }
                    | StmtKind::Guard { .. }
                    | StmtKind::Return(_)
                    | StmtKind::Break
                    | StmtKind::Continue
                    | StmtKind::Discard(_) => None,
                });
                match (&shape, tail, last) {
                    (Some(_), Some(e), Some(s)) => {
                        self.ensures(st, &v, self.span(e), Some(e), Anchor::Before(s), None)
                    }
                    (Some(_), _, _) => {}
                    (None, _, _) => {
                        let span = last.map_or(self.tree.block(b).span, |s| self.tree.stmt(s).span);
                        self.ensures(st, &v, span, None, Anchor::After(b), None);
                    }
                }
            }
            None => {}
        }
    }

    fn block(&mut self, st: &mut Octagon, b: BlockId, tail: Option<&Shape>) -> Val {
        let mark = self.scope.len();
        let saved = self.stmt;
        let tree = self.tree;
        let stmts = &tree.block(b).stmts;
        let mut last = Val::Other;
        for (i, &s) in stmts.iter().enumerate() {
            if st.is_empty() {
                break;
            }
            self.note_point(st, states::Point::Before(s));
            self.stmt = Some(s);
            last = self.stmt_eval(st, s, tail.filter(|_| i + 1 == stmts.len()));
        }
        self.note_point(st, states::Point::End(b));
        self.stmt = saved;
        self.scope.truncate(mark);
        last
    }

    fn stmt_eval(&mut self, st: &mut Octagon, s: StmtId, tail: Option<&Shape>) -> Val {
        let tree = self.tree;
        match &tree.stmt(s).kind {
            StmtKind::Expr(e) => match tail {
                Some(shape) => {
                    let place = format!("the result of `{}`", self.syntax.name);
                    return self.eval_into(st, *e, shape, &place);
                }
                None => return self.eval(st, *e),
            },
            StmtKind::Discard(e) => {
                self.eval(st, *e);
            }
            StmtKind::Binding { name, init, .. } => {
                if let Some(id) = self.resolution.stmts[s.0 as usize] {
                    let b = id.0 as usize;
                    let shape = self.binding_shape(b);
                    let v = self.eval_into(st, *init, &shape, &format!("`{}`", name));
                    if let Some(var) = self.vars[b] {
                        self.assign(st, var, &v);
                        self.facts(st, var, &shape);
                    }
                    if !self.paths[b].is_empty() {
                        self.land(st, b, &[], *init);
                    }
                    self.scope.push(b);
                }
            }
            StmtKind::Assign { place, op, value } => self.assign_stmt(st, s, (*place, *op, *value)),
            StmtKind::While {
                cond,
                invariants,
                decreases,
                body,
            } => {
                // A loop's clauses change nothing, as its condition does (`Fx::decide`).
                for &e in invariants.iter().chain(decreases) {
                    self.changes_nothing(e, "clause");
                }
                self.while_loop(st, s, *cond, invariants, *body)
            }
            StmtKind::Guard { cond, otherwise } => {
                let c = self.decide(st, *cond);
                let mut o = st.copy(self.steps);
                self.assume(&mut o, &c, false);
                self.block(&mut o, *otherwise, None);
                self.assume(st, &c, true);
            }
            StmtKind::Return(value) => {
                let span = value.map_or(tree.stmt(s).span, |e| self.span(e));
                let place = format!("the result of `{}`", self.syntax.name);
                let v = match (value, self.result_shape.clone()) {
                    (Some(e), Some(shape)) => self.eval_into(st, *e, &shape, &place),
                    (Some(e), None) => self.eval(st, *e),
                    (None, _) => Val::Other,
                };
                self.ensures(st, &v, span, *value, Anchor::Before(s), Some(s));
                st.set_empty();
            }
            StmtKind::Break | StmtKind::Continue => {
                let snapshot = st.copy(self.steps);
                let target = self.resolution.targets[s.0 as usize];
                // Every frame is of a loop, so a jump that targets none finds none. A checked
                // function's jumps each target a loop of it (`E0208`), and none leaves a clause
                // (`E0237`), so each finds its loop's frame here: one that does not would drop the
                // state it leaves with, which Tier 1 would then prove nothing about.
                let Some(f) = self.loops.iter_mut().rev().find(|f| f.at == target) else {
                    let at = tree.stmt(s).span;
                    panic!(
                        "internal error: in `{}`, the jump at {}:{} reaches no loop Tier 1 is in, and every jump of a checked function reaches its loop (core-calculus.md, item 6); the checker refuses it (E0208, E0237)",
                        self.syntax.name, at.line, at.col
                    );
                };
                if tree.stmt(s).kind == StmtKind::Break {
                    f.breaks.push(snapshot);
                } else {
                    f.continues.push(snapshot);
                }
                st.set_empty();
            }
        }
        Val::Other
    }

    /// The root binding of a place and its steps, indexes and fields, outermost first.
    fn place_parts(&self, e: ExprId, steps: &mut Vec<Step>) -> Option<usize> {
        match &self.tree.expr(e).kind {
            ExprKind::Index { base, index } => {
                let root = self.place_parts(*base, steps);
                steps.push(Step::Index(*index));
                root
            }
            ExprKind::Field { base, name } => {
                let root = self.place_parts(*base, steps);
                steps.push(Step::Field(name.clone()));
                root
            }
            ExprKind::Name(_) => self.resolution.names[e.0 as usize].map(|b| b.0 as usize),
            // The checker passes as a place only a binding, an element, or a field of a struct
            // (`E0205`, `E0206`).
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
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
            | ExprKind::Error => None,
        }
    }

    /// The checks of a place's indexes, each against the array it indexes, in order. A place
    /// takes no `unreachable`; its index does. A compound assignment checks each index again
    /// where it stores its result (`core-calculus.md`, item 10), a check of its own
    /// (`Role::IndexAgain`): it checks the same value against the same fixed length, so it is
    /// recorded here, beside the first, with the same proof.
    fn index_checks(
        &mut self,
        st: &mut Octagon,
        (place, root): (ExprId, Option<usize>),
        steps: &[Step],
        (indexes, again): (&[(usize, ExprId, Val)], bool),
    ) {
        for (k, i, iv) in indexes {
            if let Shape::Array(n, _) = self.place_shape(root, &steps[..*k]) {
                self.index_check(st, iv, n, (*i, place, self.id_of(*i, Role::Index)));
                if again {
                    self.index_check(st, iv, n, (*i, place, self.id_of(*i, Role::IndexAgain)));
                }
            }
        }
    }

    fn assign_stmt(
        &mut self,
        st: &mut Octagon,
        s: StmtId,
        (place, op, value): (ExprId, AssignOp, ExprId),
    ) {
        let mut steps = Vec::new();
        let root = self.place_parts(place, &mut steps);
        // The place's indexes are evaluated first, left to right. A compound assignment reads
        // the place, so it checks them before its value; an element assignment checks them
        // after its value has landed (`core-calculus.md`, item 10), with the values they had
        // before it ran.
        let mut indexes: Vec<(usize, ExprId, Val)> = Vec::new();
        for (k, step) in steps.iter().enumerate() {
            match step {
                Step::Index(i) => {
                    let iv = self.eval(st, *i);
                    indexes.push((k, *i, iv));
                }
                Step::Field(_) => {}
            }
        }
        match op {
            AssignOp::Compound(_) => self.index_checks(st, (place, root), &steps, (&indexes, true)),
            AssignOp::Set => self.read_before(st, value, indexes.iter_mut().map(|(_, _, v)| v)),
        }
        let shape = self.place_shape(root, &steps);
        let scalar = root
            .filter(|_| steps.is_empty())
            .and_then(|b| self.vars[b])
            .or_else(|| self.path_var(place));
        let text = self.own_text(place);
        let place_name = format!("`{}`", text.0);
        let v = match op {
            AssignOp::Set => {
                let v = self.eval_into(st, value, &shape, &place_name);
                self.index_checks(st, (place, root), &steps, (&indexes, false));
                v
            }
            AssignOp::Compound(bop) => {
                // The place is read first, as the reference interpreter reads it.
                let mut current = scalar.map_or_else(|| self.summary(st, &shape), var_val);
                self.read_before(st, value, [&mut current]);
                let r = self.eval(st, value);
                // The operation is the statement's, not `value`'s own (`Fx::binary`).
                let at = (
                    self.span(value),
                    self.compounds[s.0 as usize],
                    Performer::Stmt(s),
                );
                let v = self.binary(st, at, bop, (place, &current), (value, &r));
                let p = prec(&ExprKind::Binary {
                    op: bop,
                    lhs: place,
                    rhs: value,
                });
                let what = format!(
                    "{} {} {}",
                    paren(text, p),
                    bop.symbol(),
                    paren(self.own_text(value), p + 1)
                );
                // `x op e` has the type the operation gives its operands' types.
                let ty = match (
                    self.typing.exprs[place.0 as usize].as_int(),
                    self.typing.exprs[value.0 as usize].as_int(),
                ) {
                    (Some(a), Some(b)) => Ty::Int(a.join(b)),
                    (Some(a), None) => Ty::Int(a),
                    (None, Some(_) | None) => Ty::Any,
                };
                self.narrow(
                    st,
                    &v,
                    &shape,
                    (self.span(value), Performer::Stmt(s), Role::Refines),
                    &place_name,
                    Ok(Guarded {
                        held: (what.clone(), p),
                        text: what,
                        ty: compared_type(&ty),
                        repeats: vec![place, value],
                        when: Moment::Lands(value),
                    }),
                );
                v
            }
        };
        if let Some(var) = scalar {
            self.track(st, var, &v);
            self.assign(st, var, &v);
            self.facts(st, var, &shape);
        } else if let Some((r, prefix)) = field_chain(self.tree, self.resolution, place) {
            // A whole struct, or a struct field of one, takes the value's paths.
            if !self.paths_under(r, &prefix).is_empty() {
                self.land(st, r, &prefix, value);
            }
        }
    }

    /// Before `var` takes `v`: each tracked measure with `var` in it changes by what `var` does.
    fn track(&mut self, st: &mut Octagon, var: usize, v: &Val) {
        for t in &self.tracks {
            for term in t.terms.iter().filter(|term| term.var == var) {
                let diff = add_vals(st, v, &negate(&var_val(var)));
                let change = if term.neg { negate(&diff) } else { diff };
                let (lo, hi) = interval(st, &change);
                let s = self.scratch;
                st.forget(s);
                constrain_offset(st, s, &[Term::pos(t.delta)], (0, lo, hi), self.steps);
                st.forget(t.delta);
                constrain_offset(st, t.delta, &[Term::pos(s)], (0, 0, 0), self.steps);
                st.forget(s);
            }
        }
    }

    /// Evaluates `e` into a place of shape `shape`, in the order a run evaluates it
    /// (`core-calculus.md`, items 4 and 10), on which the refusals past a narrowing that traps
    /// stand. An array literal is built by its own rule ([`Self::literal_elements`]) and lands
    /// once its last element is evaluated, each element then narrowed into the place's element
    /// type in order. Where its elements are of the place's types already, at every depth, that
    /// landing narrows nothing, and building it narrows each element into the place's type as it
    /// is built, the same narrowing, which Tier 1 walks in place, with the place's refinements.
    fn eval_into(&mut self, st: &mut Octagon, e: ExprId, shape: &Shape, place: &str) -> Val {
        let in_place = same_plain(&self.typing.exprs[e.0 as usize], shape);
        match (&self.tree.expr(e).kind, shape) {
            (ExprKind::Array(items), Shape::Array(_, elem)) if in_place => {
                let place = format!("an element of {}", place);
                let vals: Vec<Val> = items
                    .iter()
                    .map(|&i| self.eval_into(st, i, elem, &place))
                    .collect();
                Val::Arr(Box::new(joined(st, &vals)))
            }
            (ExprKind::Repeat { value, .. }, Shape::Array(_, elem)) if in_place => {
                let place = format!("an element of {}", place);
                let v = self.eval_into(st, *value, elem, &place);
                Val::Arr(Box::new(summary_of(st, &v)))
            }
            (ExprKind::Array(_) | ExprKind::Repeat { .. }, Shape::Array(n, elem)) => {
                let place = format!("an element of {}", place);
                let built = self.built_elements(st, e);
                // A place of no elements narrows nothing, though a repeat's value was built.
                if *n > 0 {
                    let parts = std::mem::replace(&mut self.parts, true);
                    self.land_built(st, &built, elem, (&place, Performer::Expr(e)));
                    self.parts = parts;
                }
                Val::Arr(Box::new(joined_built(st, &built)))
            }
            _ => {
                let v = self.eval(st, e);
                // An expression of literals alone has one value, which Tier 1 narrows exactly,
                // though its operations, `|` of a complement say, have no linear form.
                let v = self.literal_value(e).unwrap_or(v);
                self.land_value(st, e, &v, shape, place);
                v
            }
        }
    }

    /// The value `v` of `e` narrowed into a place of shape `shape`, as `e` reads in a `guard`.
    fn land_value(&mut self, st: &mut Octagon, e: ExprId, v: &Val, shape: &Shape, place: &str) {
        self.land_value_by(st, (e, Performer::Expr(e)), v, shape, place);
    }

    /// The value `v` of `e` narrowed into a place of shape `shape` by `by`: `e` itself, or an
    /// array literal landing whole, of which `e` is an element.
    fn land_value_by(
        &mut self,
        st: &mut Octagon,
        (e, by): (ExprId, Performer),
        v: &Val,
        shape: &Shape,
        place: &str,
    ) {
        let what = self.guarded(e, Moment::Lands(e));
        let at = (self.span(e), by, Role::Refines);
        self.narrow(st, v, shape, at, place, Ok(what));
    }

    /// The elements of the array literal or repeat `e`, built as a run builds them
    /// (`core-calculus.md`, item 4): each evaluated, left to right, and, where the literal's
    /// elements have one integer type, narrowed into it before the next is evaluated; a literal
    /// of no one integer type keeps its elements exact until it lands. A literal nested in it
    /// follows the rule by itself, and is kept element by element ([`Built`]), so that each
    /// integer lands at its own place, as lowering and the SMT encoding read it.
    fn built_elements(&mut self, st: &mut Octagon, e: ExprId) -> Vec<Built> {
        let items: Vec<ExprId> = match &self.tree.expr(e).kind {
            ExprKind::Array(items) => items.clone(),
            ExprKind::Repeat { value, .. } => vec![*value],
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
            | ExprKind::Match { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => Vec::new(),
        };
        // A literal nested in it makes it a literal of arrays, which has no one integer type.
        items
            .into_iter()
            .map(|i| match &self.tree.expr(i).kind {
                ExprKind::Array(_) | ExprKind::Repeat { .. } => {
                    Built::Literal(i, self.built_elements(st, i))
                }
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
                | ExprKind::Match { .. }
                | ExprKind::If { .. }
                | ExprKind::Error => Built::Value(i, self.literal_element(st, e, i)),
            })
            .collect()
    }

    /// Each element of `built` landed in a place whose elements have shape `elem`: each integer
    /// at its own place, through the literals nested in it, each a part of the one check of the
    /// literal's landing, which `by` performs.
    fn land_built(
        &mut self,
        st: &mut Octagon,
        built: &[Built],
        elem: &Shape,
        (place, by): (&str, Performer),
    ) {
        for b in built {
            match (b, elem) {
                (Built::Value(i, v), _) => self.land_value_by(st, (*i, by), v, elem, place),
                // A place of no elements narrows nothing.
                (Built::Literal(..), Shape::Array(0, _)) => {}
                (Built::Literal(_, inner), Shape::Array(_, e2)) => {
                    let place = format!("an element of {}", place);
                    self.land_built(st, inner, e2, (&place, by));
                }
                (Built::Literal(i, inner), Shape::Int { .. } | Shape::Struct(_) | Shape::Other) => {
                    let v = Val::Arr(Box::new(joined_built(st, inner)));
                    self.land_value_by(st, (*i, by), &v, elem, place);
                }
            }
        }
    }

    /// One element `item` of the array literal `e`, or the value of a repeat, built by the
    /// literal's own rule ([`Self::built_elements`]).
    fn literal_element(&mut self, st: &mut Octagon, e: ExprId, item: ExprId) -> Val {
        match own_element_type(&self.typing.exprs[e.0 as usize]) {
            Some(t) => {
                let own = Shape::Int {
                    int: Some(t),
                    refine: None,
                };
                self.eval_into(st, item, &own, "an element of the literal")
            }
            None => {
                let v = self.eval(st, item);
                self.literal_value(item).unwrap_or(v)
            }
        }
    }

    /// An integer literal: a constant, or, beyond the octagon's reach, its variable, held at
    /// the value exactly. Apart from [`Self::eval`], whose frame every nested expression
    /// stacks up.
    fn int_val(&mut self, st: &mut Octagon, e: ExprId, value: u128) -> Val {
        match self.sites[e.0 as usize] {
            Site::Value(var) => {
                let exact = Exact::new(false, value);
                st.forget(var);
                st.add_exact(var, Some(exact), Some(exact), self.steps);
                let at = self.evaluation();
                st.stamp(var, at);
                site_val(var, at)
            }
            Site::None | Site::Call(_) => int_literal(value),
        }
    }

    /// A struct literal: each value enters its field's type, in the order written, which is the
    /// declaration's, and the scalar paths it builds are kept for where it lands. Apart from
    /// [`Self::eval`], whose frame every nested expression stacks up.
    fn construct(
        &mut self,
        st: &mut Octagon,
        e: ExprId,
        name: &str,
        fields: &[mente_syntax::tree::FieldInit],
    ) -> Val {
        let mut built: Vec<(Vec<String>, Val)> = Vec::new();
        for f in fields {
            // A later field that changes a binding an earlier value reads leaves that
            // value as its bounds were.
            self.read_before(st, f.value, built.iter_mut().map(|(_, v)| v));
            let shape = self.field_shape(name, &f.name);
            let place = format!("field `{}` of `{}`", f.name, name);
            let v = self.eval_into(st, f.value, &shape, &place);
            match &shape {
                Shape::Int { .. } => built.push((vec![f.name.clone()], v)),
                Shape::Struct(_) => {
                    for (mut names, v) in self.struct_vals(f.value) {
                        names.insert(0, f.name.clone());
                        built.push((names, v));
                    }
                }
                Shape::Array(..) | Shape::Other => {}
            }
        }
        self.built[e.0 as usize] = Some(built);
        Val::Other
    }

    /// The value of `e`, evaluated in `st`, which its evaluation changes.
    fn eval(&mut self, st: &mut Octagon, e: ExprId) -> Val {
        let v = self.eval_kind(st, e);
        self.note_value(st, e, &v);
        v
    }

    /// [`Self::eval`], by the kind of `e`: inlined into it, so that a nested expression takes
    /// one frame of the walk, as before the containment oracle recorded values.
    #[inline(always)]
    fn eval_kind(&mut self, st: &mut Octagon, e: ExprId) -> Val {
        let (tree, typing) = (self.tree, self.typing);
        match &tree.expr(e).kind {
            ExprKind::Int { value, .. } => self.int_val(st, e, *value),
            ExprKind::Name(_) => match self.resolution.names[e.0 as usize] {
                Some(b) => {
                    let b = b.0 as usize;
                    match self.vars[b] {
                        Some(v) => var_val(v),
                        None => {
                            let shape = self.binding_shape(b);
                            self.summary(st, &shape)
                        }
                    }
                }
                None => Val::Other,
            },
            ExprKind::Todo(_) | ExprKind::Unreachable(_) => {
                st.set_empty();
                Val::Other
            }
            ExprKind::Unary {
                op: UnaryOp::Neg,
                operand,
            } => {
                let v = negate(&self.eval(st, *operand));
                self.checked_result(st, (self.span(e), Performer::Expr(e)), &v);
                v
            }
            ExprKind::Unary {
                op: UnaryOp::BitNot,
                operand,
            } => {
                let v = self.eval(st, *operand);
                let t = self.bits_of(*operand);
                let not = bit_not(&v, t);
                // The linear form holds of an operand within its type, which it is narrowed
                // into first: where it may lie outside, the form bounds `~` only within the
                // type.
                match t {
                    Some(ty) if !within(st, &v, ty) => clamp_to(not, t, st),
                    Some(_) | None => not,
                }
            }
            ExprKind::Unary { .. } => {
                self.cond(st, e);
                Val::Other
            }
            ExprKind::Binary { op, lhs, rhs } => match op {
                BinaryOp::And
                | BinaryOp::Or
                | BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge => {
                    self.cond(st, e);
                    Val::Other
                }
                BinaryOp::BitOr
                | BinaryOp::BitXor
                | BinaryOp::BitAnd
                | BinaryOp::Shl
                | BinaryOp::Shr
                | BinaryOp::Add
                | BinaryOp::Sub
                | BinaryOp::Mul
                | BinaryOp::Div
                | BinaryOp::Rem => {
                    let mut l = self.eval(st, *lhs);
                    self.read_before(st, *rhs, [&mut l]);
                    let r = self.eval(st, *rhs);
                    let at = (self.span(e), self.site_var(e), Performer::Expr(e));
                    self.binary(st, at, *op, (*lhs, &l), (*rhs, &r))
                }
            },
            ExprKind::Index { base, index } => {
                let b = self.eval(st, *base);
                let i = self.eval(st, *index);
                if let Ty::Array(n, _) = &typing.exprs[base.0 as usize] {
                    let at = (*index, e, self.id_of(*index, Role::Index));
                    self.index_check(st, &i, *n, at);
                }
                let each = match b {
                    Val::Arr(each) => *each,
                    Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) | Val::Other => {
                        self.summary(st, &Shape::plain(&typing.exprs[e.0 as usize]))
                    }
                };
                // An element of a binding has its declared element type's refinement, whose
                // bounds may name other bindings.
                let Site::Value(var) = self.sites[e.0 as usize] else {
                    return each;
                };
                self.assign(st, var, &each);
                let mut steps = Vec::new();
                if let Some(root) = self.place_parts(e, &mut steps) {
                    let shape = self.place_shape(Some(root), &steps);
                    self.facts(st, var, &shape);
                }
                let at = self.evaluation();
                st.stamp(var, at);
                site_val(var, at)
            }
            ExprKind::Field { base, name } => {
                // A field path Tier 1 follows is its variable.
                if let Some(var) = self.path_var(e) {
                    return var_val(var);
                }
                self.eval(st, *base);
                match &typing.exprs[base.0 as usize] {
                    Ty::Array(n, _) => int_literal(*n),
                    // A field read is a value Tier 1 does not follow from a store: it lies in its
                    // type, and in its refinement, which every value of the struct holds.
                    Ty::Struct(s) => {
                        let shape = self.field_shape(s, name);
                        let each = self.summary(st, &shape);
                        let Site::Value(var) = self.sites[e.0 as usize] else {
                            return each;
                        };
                        self.assign(st, var, &each);
                        self.facts(st, var, &shape);
                        let at = self.evaluation();
                        st.stamp(var, at);
                        site_val(var, at)
                    }
                    Ty::Int(_) | Ty::Bool | Ty::Enum(_) | Ty::Unit | Ty::Any => TOP,
                }
            }
            ExprKind::Call { args, .. } => self.call(st, e, args),
            ExprKind::Construct { name, fields } => self.construct(st, e, name, fields),
            ExprKind::Variant {
                enum_name,
                name,
                payload,
                ..
            } => self.variant(st, enum_name, name, payload),
            ExprKind::Match { scrutinee, arms } => self.match_expr(st, e, *scrutinee, arms),
            ExprKind::Array(_) | ExprKind::Repeat { .. } => {
                let built = self.built_elements(st, e);
                Val::Arr(Box::new(joined_built(st, &built)))
            }
            ExprKind::If {
                cond,
                then,
                otherwise,
            } => self.if_expr(st, e, *cond, *then, *otherwise),
            ExprKind::Bool(_) | ExprKind::Error => Val::Other,
        }
    }

    /// The type a bit operation, a shift or `~` works in on the operand `e`: its own, or, for
    /// an expression of literals alone, the one its literals take (`core-calculus.md`, item 5).
    fn bits_of(&self, e: ExprId) -> Option<IntTy> {
        let taken = self.typing.literals.get(e.0 as usize).copied().flatten();
        int_of(&self.typing.exprs[e.0 as usize]).or(taken.map(|t| t.ty))
    }

    /// An arithmetic or bit operation on `l` and `r`, the values of `le` and `re`, reported at
    /// `span`, its value held in `site`, the variable its caller gives it: an expression's own
    /// site variable when it evaluates that expression ([`Fx::site_var`]), and a compound
    /// remainder's own when it is `p %= e` ([`Fx::compounds`]), which is no expression's, so
    /// that it never overwrites the one that holds `e`'s value, which `r` reads.
    fn binary(
        &mut self,
        st: &mut Octagon,
        (span, site, by): (Span, Option<usize>, Performer),
        op: BinaryOp,
        (le, l): (ExprId, &Val),
        (re, r): (ExprId, &Val),
    ) -> Val {
        let lt = int_of(&self.typing.exprs[le.0 as usize]);
        let rt = int_of(&self.typing.exprs[re.0 as usize]);
        let rspan = self.span(re);
        // What an `unreachable` replaces, and when its operation runs: a compound assignment
        // keeps its place and operator.
        let (gone, when) = match by {
            Performer::Expr(e) => (e, Moment::Acts(Node::Expr(e))),
            Performer::Stmt(s) => (re, Moment::Acts(Node::Stmt(s))),
            Performer::End => (re, Moment::Has(re)),
        };
        let v = match op {
            BinaryOp::Shl | BinaryOp::Shr => {
                // The type the shift works in: its left operand's, or the one its literals take.
                let lt = self.bits_of(le);
                let (lo, hi) = interval(st, r);
                let width = lt.map_or(0, |t| i128::from(t.shift_amounts()));
                let o = Obligation {
                    kind: ObligationKind::Shift,
                    span: rspan,
                    proven: st.is_empty() || (lo >= 0 && hi < width),
                    detail: lt.map_or(String::new(), |t| format!("below {}", t.shift_amounts())),
                    id: self.id(by, Role::Shift),
                };
                let bits = lt.map_or(0, IntTy::shift_amounts);
                self.record_check(o, |fx| {
                    vec![(st.copy(fx.steps), Goal::Shift(r.clone(), bits))]
                });
                // A shift of no type has no width it may pass, and is no error here.
                if let Some(t) = lt {
                    let check = self.id(by, Role::Shift);
                    let found = verdict(st, (lo, hi), Needs::Within(0, width - 1));
                    self.settle(st, check, found, |fx| {
                        fx.operation_wording(Trap {
                            operand: rspan,
                            rule: Rule::Shift(t),
                            whole: gone,
                            reason: "shifts past the width",
                            when,
                        })
                    });
                }
                // A predicted trap ends no proof (`refusal::mark`): the shift goes on as one
                // that may pass, its result narrowed into its type, a check after it that keeps
                // its run-time check.
                let v = shift_vals(st, op, l, r, None);
                // A narrowing Tier 1 leaves to run time, even where it always traps. Where it does,
                // that is a trap Tier 1 predicts: the state is marked trapped, so that the
                // narrowing after it of the same value is refused nowhere, as on main, and the value
                // past it is the whole of its type (`whole`), on which the proofs past it are
                // decided.
                let id = self.id(by, Role::Result);
                refusal::mark(st, self.fits(st, &v, lt, (span, id)));
                return clamp_to(v, lt, st);
            }
            BinaryOp::BitAnd | BinaryOp::BitOr | BinaryOp::BitXor => {
                let t = lt.or(rt).or(self.bits_of(le));
                // A narrowing Tier 1 leaves to run time, even where it always traps: its path goes on,
                // as the narrowing after it of the same value, which Tier 1 refuses, needs.
                let _ = self.fits(st, l, t, (self.span(le), self.id_of(le, Role::Lands)));
                let _ = self.fits(st, r, t, (rspan, self.id_of(re, Role::Lands)));
                return bits_vals(st, op, l, r, t);
            }
            BinaryOp::Div | BinaryOp::Rem => {
                let (lo, hi) = interval(st, r);
                self.record(
                    ObligationKind::Divisor,
                    rspan,
                    st.is_empty() || lo > 0 || hi < 0,
                    self.id(by, Role::Divisor),
                    |fx| vec![(st.copy(fx.steps), Goal::NonZero(r.clone()))],
                );
                let (rule, reason) = if op == BinaryOp::Div {
                    (Rule::Division, "divides by 0")
                } else {
                    (Rule::Remainder, "takes a remainder by 0")
                };
                let check = self.id(by, Role::Divisor);
                let found = verdict(st, (lo, hi), Needs::NonZero);
                self.settle(st, check, found, |fx| {
                    fx.operation_wording(Trap {
                        operand: rspan,
                        rule,
                        whole: gone,
                        reason,
                        when,
                    })
                });
                // A divisor of no value but 0 leaves the quotient and the remainder none
                // (`bounds::div`, `bounds::rem`), which would prove what follows vacuously: they
                // are taken with the divisor forgotten to its type, what a run past the division
                // could give whatever Tier 1 predicts of it (`refusal::mark`).
                let forgotten;
                let r = if (lo, hi) == (0, 0) {
                    forgotten = rt.or(lt).map_or(TOP, whole);
                    &forgotten
                } else {
                    r
                };
                // A dividend smaller in magnitude than every divisor, one beyond the octagon's
                // reach included, has a quotient of 0 and is its own remainder.
                match (op, self.below_divisor(st, l, r)) {
                    (BinaryOp::Div, true) => lin(Vec::new(), 0),
                    (_, true) => l.clone(),
                    (BinaryOp::Div, false) => div_vals(st, l, r),
                    (_, false) => self.rem(st, site, l, r),
                }
            }
            BinaryOp::Sub => add_vals(st, l, &negate(r)),
            BinaryOp::Mul => mul_vals(st, l, r),
            BinaryOp::Add => add_vals(st, l, r),
            // `eval` gives comparisons and `and` and `or` arms of their own, so they never come
            // here; were one to, Tier 1 would know nothing of its value.
            BinaryOp::Or
            | BinaryOp::And
            | BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge => TOP,
        };
        self.checked_result(st, (span, by), &v);
        v
    }

    /// The check of the result `v` that `by`, an operation, makes at its operator, where it
    /// makes one (`core-calculus.md`, item 4, as [`checked::at_operator`] answers for every
    /// reader): an obligation that `v` lies within its check type, reported at `span`, and left
    /// to run time where it is not proven, as a shift's result is. The negation, the binary
    /// operation and the compound assignment all record theirs here. An operand of one constant
    /// value is judged exactly, as the lowering folds it: the intervals bound a value only
    /// below 2^125, and a negation of `i128::MAX` cannot trap.
    fn checked_result(&mut self, st: &Octagon, (span, by): (Span, Performer), v: &Val) {
        let at: AtOperator = match checked::at_operator(self.tree, self.typing, by) {
            checked::Check::At(at) => at,
            checked::Check::Not => return,
            // `wide::check` reports `E0222` on it, and Tier 1 runs only on a function with no
            // error.
            checked::Check::Refused(_) => panic!(
                "internal error: in `{}`, Tier 1 met an operation over an `i128` and a `u128` operand, which `E0222` refuses (core-calculus.md, item 4)",
                self.syntax.name
            ),
        };
        let id = self.id(at.site.by, at.site.role);
        // A negated literal is judged exactly (`checked::negated_literal`), as the lowering
        // folds it: `-(170141183460469231731687303715884105727_i128)` fits, though that value
        // lies beyond what the intervals bound.
        let exact = match at.operands {
            Operands::One(x) => checked::negated_literal(self.tree, x).map(|n| n.fits(at.against)),
            Operands::Two(..) => None,
        };
        let Some(fits) = exact else {
            let _ = self.fits(st, v, Some(at.against), (span, id));
            return;
        };
        let o = Obligation {
            kind: ObligationKind::Range,
            span,
            proven: st.is_empty() || fits,
            detail: format!("into `{}`", at.against.name),
            id,
        };
        let goal = Goal::Fits(v.clone(), Some(at.against));
        self.record_check(o, |fx| vec![(st.copy(fx.steps), goal)]);
    }

    /// Whether every value of `l` is smaller in magnitude than every value of the divisor `r`,
    /// their bounds beyond the octagon's reach included.
    fn below_divisor(&mut self, st: &Octagon, l: &Val, r: &Val) -> bool {
        let zero = Exact::from_i128(0);
        let (rlo, rhi) = self.exact_range(st, r);
        // The divisor's least magnitude: 0 where it may be 0, or of either sign.
        let least = [rlo, rhi.map(Exact::negated)]
            .into_iter()
            .flatten()
            .fold(zero, Exact::max);
        match self.exact_range(st, l) {
            (Some(lo), Some(hi)) => hi < least && lo.negated() < least,
            _ => false,
        }
    }

    /// `x % y`, with the facts `core-calculus.md` item 8 gives it, as the value of `site`, the
    /// variable its caller gives it ([`Fx::binary`]), where there is one.
    fn rem(&mut self, st: &mut Octagon, site: Option<usize>, l: &Val, r: &Val) -> Val {
        let (lo, hi) = rem_interval(st, l, r);
        let Some(var) = site else {
            return Val::Itv(lo, hi);
        };
        let ((llo, lhi), (rlo, rhi)) = (interval(st, l), interval(st, r));
        self.assign(st, var, &Val::Itv(lo, hi));
        let at = self.evaluation();
        st.stamp(var, at);
        let v = site_val(var, at);
        // A zero divisor traps, so one that is not negative is positive where this runs, and
        // one that is not positive is negative.
        if rlo >= 0 {
            self.le(st, &v, r, -1);
            self.le(st, &negate(r), &v, -1);
        }
        if rhi <= 0 {
            self.le(st, &v, &negate(r), -1);
            self.le(st, r, &v, -1);
        }
        if llo >= 0 {
            self.le(st, &v, l, 0);
        }
        if lhi <= 0 {
            self.le(st, l, &v, 0);
        }
        v
    }

    /// A variant built: each value of its payload enters its field's type, in the order
    /// written, which is the declaration's, as a struct's do; an enum's value is not followed.
    fn variant(&mut self, st: &mut Octagon, enum_name: &str, name: &str, payload: &Payload) -> Val {
        let fields: Vec<(ExprId, Option<String>)> = match payload {
            Payload::None => Vec::new(),
            Payload::Named(fields) => fields
                .iter()
                .map(|f| (f.value, Some(f.name.clone())))
                .collect(),
            // A payload built by position is an error, which the type checker reports first.
            Payload::Positional(args) => args.iter().map(|a| (a.value, None)).collect(),
        };
        let mut built: Vec<Val> = Vec::new();
        for (value, field) in fields {
            self.read_before(st, value, built.iter_mut());
            let decl = field.and_then(|f| {
                let def = self.structs.get_enum(enum_name)?;
                let (_, v) = def.variant(name)?;
                let (_, fd) = v.field(&f)?;
                Some((def, fd.decl, f))
            });
            let v = match decl {
                Some((def, t, f)) => {
                    let shape = Self::declared_shape(def.tree(), t);
                    let place = format!("field `{}` of `{}.{}`", f, enum_name, name);
                    self.eval_into(st, value, &shape, &place)
                }
                None => self.eval(st, value),
            };
            built.push(v);
        }
        Val::Other
    }

    /// A `match` (`core-calculus.md`, item 14): its scrutinee evaluated once, then each arm on
    /// the states its pattern selects, joined as an `if`'s branches are.
    fn match_expr(&mut self, st: &mut Octagon, e: ExprId, scrutinee: ExprId, arms: &[Arm]) -> Val {
        let entry = st.copy(self.steps);
        let ends = self.match_arms(entry, e, scrutinee, arms);
        let v = match self.sites[e.0 as usize] {
            Site::Value(var) => {
                // Every arm gives the one evaluation of the `match` its value.
                let at = self.evaluation();
                let mut out: Option<Octagon> = None;
                for (mut s, v) in ends {
                    self.assign(&mut s, var, &v);
                    s.stamp(var, at);
                    out = Some(match out {
                        Some(o) => o.join(&s, self.steps),
                        None => s,
                    });
                }
                *st = out.unwrap_or_else(|| {
                    let mut s = st.copy(self.steps);
                    s.set_empty();
                    s
                });
                return site_val(var, at);
            }
            Site::None | Site::Call(_) => {
                let vals: Vec<Val> = ends
                    .iter()
                    .filter(|(s, _)| !s.is_empty())
                    .map(|(s, v)| summary_of(s, v))
                    .collect();
                let joined = vals
                    .iter()
                    .skip(1)
                    .fold(vals.first().cloned(), |a, b| a.map(|a| join_summary(&a, b)));
                joined.unwrap_or(Val::Other)
            }
        };
        let mut out: Option<Octagon> = None;
        for (s, _) in ends {
            out = Some(match out {
                Some(o) => o.join(&s, self.steps),
                None => s,
            });
        }
        *st = out.unwrap_or_else(|| {
            let mut s = st.copy(self.steps);
            s.set_empty();
            s
        });
        v
    }

    /// The state each arm of a `match` ends in, and its value: the scrutinee is evaluated once,
    /// in `st`; an arm's pattern then selects its states. A literal gives a scrutinee Tier 1
    /// follows its value, `true` and `false` decide a condition, `_` on an integer takes the
    /// range left past the literals before it at either end, and a variant's bindings take their
    /// fields' types and refinements.
    /// A `match`'s integer scrutinee is narrowed into its type, which its arms cover
    /// ([`match-scrutinee-narrowing`]): Tier 1 proves the value fits, or reports `E0502` with a
    /// `guard`, or `E0508` where it never fits; the arms then read it within the type. A place
    /// or a call's result already lies within its type, where it was stored or returned, and
    /// so does a value of one 128-bit type, checked at its operator.
    ///
    /// [`match-scrutinee-narrowing`]: ../../docs/design-review.md#match-scrutinee-narrowing
    fn scrutinee_fits(&mut self, st: &mut Octagon, scrutinee: ExprId, value: &Val) {
        let t = match &self.typing.exprs[scrutinee.0 as usize] {
            // The type an operation takes it as, `i64` for literals alone (`Int::holder`).
            Ty::Int(i) => match i.holder() {
                Some(t) => t,
                None => return,
            },
            Ty::Bool | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) | Ty::Unit | Ty::Any => return,
        };
        let span = self.span(scrutinee);
        let kind = &self.tree.expr(scrutinee).kind;
        // A value read from a place or given by a call already lies in its type.
        let stored = match kind {
            ExprKind::Name(_)
            | ExprKind::Field { .. }
            | ExprKind::Index { .. }
            | ExprKind::Call { .. } => true,
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => false,
        };
        // An operation checked at its operator against a 128-bit type (`core-calculus.md`,
        // item 4) gives a value that already lies within it, as any value of one 128-bit type
        // does; an operation of no such operand is computed exactly and narrowed here.
        // `checked::at_operator` alone says which operations are checked there.
        let checked = match checked::at_operator(self.tree, self.typing, Performer::Expr(scrutinee))
        {
            checked::Check::At(_) => true,
            checked::Check::Not => self.typing.exprs[scrutinee.0 as usize]
                .as_int()
                .is_some_and(Int::is_one_128_bit_type),
            // `wide::check` reports `E0222` on it, and Tier 1 runs only on a function with no
            // error.
            checked::Check::Refused(_) => panic!(
                "internal error: in `{}`, Tier 1 met a `match` on an operation over an `i128` and a `u128` operand, which `E0222` refuses (core-calculus.md, item 4)",
                self.syntax.name
            ),
        };
        let settled = st.is_empty() || stored || checked;
        let what = self.guarded(scrutinee, Moment::Lands(scrutinee));
        // Nothing to prove where it is settled; else what this state shows of the narrowing.
        let found = match (st.is_empty(), settled) {
            (true, _) => Verdict::UNREACHED,
            (false, true) => Verdict::PASSES,
            (false, false) => self.fits(
                st,
                value,
                Some(t),
                (span, self.id_of(scrutinee, Role::Lands)),
            ),
        };
        let check = self.id_of(scrutinee, Role::Lands);
        let shown = Some(what.text.to_string());
        self.settle(st, check, found, |fx| {
            fx.narrowing_wording((t, None), span, shown)
        });
        // Decided on the value alone, never on what the narrowing shows, as `narrow` checks a
        // refinement. Where no value of it lies in the type, the refinement, the type's own, is
        // the narrowing's, whose run-time check `fits` records unproven, and no check of lowering
        // reads it: it is not recorded there, as the encoding has no site for it.
        let outside = outside(st, value, t);
        if !settled && !outside && !within(st, value, t) {
            self.refinement(
                st,
                value,
                &type_refine(t),
                (span, self.id_of(scrutinee, Role::Refines)),
                "what the `match` reads",
                Ok(what),
            );
        }
        // Past the narrowing, the value lies within the type: a bound beyond the octagon's
        // reach, a 128-bit type's, is compared exactly. Where no value of it lies in the type,
        // the narrowing always traps and the state keeps its bounds (`refusal::mark`), which the
        // type's would empty.
        if outside {
            return;
        }
        let r = type_refine(t);
        for (op, bound, lit) in [(Rel::Ge, r.lo, r.lo_lit), (Rel::Le, r.hi, r.hi_lit)] {
            let c = match far(lit) {
                Some(c) => Cond::Far(op, Box::new((value.clone(), c))),
                None => cmp(op, value.clone(), bound),
            };
            self.assume(st, &c, true);
        }
    }

    fn match_arms(
        &mut self,
        mut st: Octagon,
        e: ExprId,
        scrutinee: ExprId,
        arms: &[Arm],
    ) -> Vec<(Octagon, Val)> {
        // A `match` on a `bool` decides as an `if` does, and its scrutinee is a condition.
        let (value, cond) = if crate::conditions::decides(self.typing, scrutinee) {
            (Val::Other, Some(self.decide(&mut st, scrutinee)))
        } else {
            (self.eval(&mut st, scrutinee), None)
        };
        self.scrutinee_fits(&mut st, scrutinee, &value);
        let mut literals: Vec<Exact> = Vec::new();
        let mut ends = Vec::new();
        for (k, arm) in arms.iter().enumerate() {
            let mut a = st.copy(self.steps);
            let mark = self.scope.len();
            match &arm.pattern.kind {
                PatternKind::Bool(b) => {
                    if let Some(c) = &cond {
                        self.assume(&mut a, c, *b);
                    }
                }
                PatternKind::Int {
                    negative, value: n, ..
                } => {
                    let lit = Exact::new(*negative, *n);
                    literals.push(lit);
                    let c = if lit.is_far() {
                        Cond::Far(Rel::Eq, Box::new((value.clone(), lit)))
                    } else {
                        cmp(Rel::Eq, value.clone(), bound_int(*negative, *n))
                    };
                    self.assume(&mut a, &c, true);
                }
                PatternKind::Wildcard => {
                    // The values the literals before it take at either end of the scrutinee's
                    // range are left out of `_`'s.
                    // Each end a literal takes moves inward past the literals that follow it,
                    // whether or not the other end is bounded.
                    let (lo, hi) = interval(&a, &value);
                    let has = |x: i128| literals.contains(&Exact::from_i128(x));
                    if has(lo) {
                        let mut l = lo;
                        while has(l) {
                            l += 1;
                        }
                        self.assume(
                            &mut a,
                            &cmp(Rel::Ge, value.clone(), lin(Vec::new(), l)),
                            true,
                        );
                    }
                    if has(hi) {
                        let mut h = hi;
                        while has(h) {
                            h -= 1;
                        }
                        self.assume(
                            &mut a,
                            &cmp(Rel::Le, value.clone(), lin(Vec::new(), h)),
                            true,
                        );
                    }
                }
                PatternKind::Variant { bindings, .. } => {
                    for i in 0..bindings.as_ref().map_or(0, Vec::len) {
                        let Some(&id) = self.resolution.patterns.get(&(e, k, i)) else {
                            continue;
                        };
                        let b = id.0 as usize;
                        if let Some(var) = self.vars[b] {
                            let shape = self.binding_shape(b);
                            self.track(&mut a, var, &TOP);
                            a.forget(var);
                            self.facts(&mut a, var, &shape);
                        }
                        self.havoc_paths(&mut a, b, &[]);
                        self.scope.push(b);
                    }
                }
            }
            let v = if a.is_empty() {
                // An arm no path reaches, which a run that reaches it breaks (`states`): an
                // expression's value is one of an empty state, and a block's statements and end
                // have no state at all.
                match arm.body {
                    ArmBody::Expr(x) => self.note_value(&a, x, &Val::Other),
                    ArmBody::Block(_) => {}
                }
                Val::Other
            } else {
                match arm.body {
                    ArmBody::Block(b) => self.block(&mut a, b, None),
                    ArmBody::Expr(x) => {
                        let (stmt, arm) = (self.stmt.take(), self.arm.replace(x));
                        let v = self.eval(&mut a, x);
                        self.stmt = stmt;
                        self.arm = arm;
                        v
                    }
                }
            };
            self.scope.truncate(mark);
            ends.push((a, v));
        }
        ends
    }

    fn if_expr(
        &mut self,
        st: &mut Octagon,
        e: ExprId,
        cond: ExprId,
        then: BlockId,
        otherwise: Option<Else>,
    ) -> Val {
        let c = self.decide(st, cond);
        let mut t = st.copy(self.steps);
        self.assume(&mut t, &c, true);
        let tv = self.block(&mut t, then, None);
        let mut o = st.copy(self.steps);
        self.assume(&mut o, &c, false);
        let ov = match otherwise {
            Some(Else::Block(b)) => self.block(&mut o, b, None),
            Some(Else::If(i)) => self.eval(&mut o, i),
            None => Val::Other,
        };
        let v = match self.sites[e.0 as usize] {
            Site::Value(var) => {
                // Both branches give the one evaluation of the `if` its value.
                let at = self.evaluation();
                self.assign(&mut t, var, &tv);
                self.assign(&mut o, var, &ov);
                t.stamp(var, at);
                o.stamp(var, at);
                site_val(var, at)
            }
            Site::None | Site::Call(_) => {
                let arms: Vec<Val> = [(&t, &tv), (&o, &ov)]
                    .into_iter()
                    .filter(|(s, _)| !s.is_empty())
                    .map(|(s, v)| summary_of(s, v))
                    .collect();
                match arms.as_slice() {
                    [a, b] => join_summary(a, b),
                    [a] => a.clone(),
                    _ => Val::Other,
                }
            }
        };
        *st = t.join(&o, self.steps);
        v
    }

    /// A condition changes nothing (`core-calculus.md`, item 10, [`pure-conditions`]): the
    /// condition of a `while`, a `guard` or an `if`, a `bool` scrutinee, a contract clause, and
    /// the operands of `and` and `or`. The checker refuses one that assigns or passes a place
    /// `mut` (`E0236`), so a state a condition decides is the one it was evaluated in, whichever
    /// of its parts ran, and a clause is the same fact whether it is checked or erased. This
    /// check holds that in every build where Tier 1 relies on it: the condition `e`, a `noun`,
    /// reaching Tier 1 with an effect stops the compile with an internal error, which names the
    /// function, the condition and the binding it changes. A binding the condition declares
    /// itself, in a block or a pattern inside it, is not yet in scope where the condition is
    /// checked, and is its own.
    ///
    /// [`pure-conditions`]: ../../docs/design-review.md#pure-conditions
    fn changes_nothing(&self, e: ExprId, noun: &str) {
        let at = self.span(e);
        let mut changed = Vec::new();
        self.changed_expr(e, &mut changed);
        let outside = changed.into_iter().find(|b| self.scope.contains(b));
        if let Some(b) = outside {
            panic!(
                "internal error: in `{}`, the {} at {}:{} changes `{}`, and a condition changes nothing (core-calculus.md, item 10, pure-conditions); the checker refuses it (E0236)",
                self.syntax.name, noun, at.line, at.col, self.resolution.bindings[b].name
            );
        }
    }

    /// The condition of a `while`, a `guard` or an `if`, or a `bool` scrutinee, which changes
    /// nothing ([`Fx::changes_nothing`]).
    fn decide(&mut self, st: &mut Octagon, cond: ExprId) -> Cond {
        self.changes_nothing(cond, "condition");
        self.cond(st, cond)
    }

    /// A condition, its operands evaluated once; the right operand of `and` and `or` is
    /// evaluated where the left one has decided that it runs, and changes no binding there
    /// ([`Fx::changes_nothing`]). The state after the operator joins where the left one decided
    /// that the right one does not run with where it ran.
    fn cond(&mut self, st: &mut Octagon, e: ExprId) -> Cond {
        let tree = self.tree;
        match &tree.expr(e).kind {
            ExprKind::Bool(b) => Cond::Const(*b),
            ExprKind::Unary {
                op: UnaryOp::Not,
                operand,
            } => Cond::Not(Box::new(self.cond(st, *operand))),
            ExprKind::Binary {
                op: op @ (BinaryOp::And | BinaryOp::Or),
                lhs,
                rhs,
            } => {
                let and = *op == BinaryOp::And;
                let l = self.cond(st, *lhs);
                self.changes_nothing(*rhs, "right operand");
                let mut s2 = st.copy(self.steps);
                self.assume(&mut s2, &l, and);
                let r = self.cond(&mut s2, *rhs);
                // Where the left operand decided that the right one does not run, the right
                // one's values, the site variables it writes, are forgotten, and that state is
                // joined with where it ran: the condition's values are as they are where the
                // right operand ran, the evaluation every read of them names
                // (`no-site-value-from-another-evaluation`). Applied to the state as the left
                // operand left it, they would be read where it holds an earlier evaluation, or a
                // join of two, and the octagon would stop the compile there.
                self.assume(st, &l, !and);
                for &v in &self.operand_sites[rhs.0 as usize] {
                    st.forget(v);
                }
                *st = st.join(&s2, self.steps);
                if and {
                    Cond::And(Box::new(l), Box::new(r))
                } else {
                    Cond::Or(Box::new(l), Box::new(r))
                }
            }
            // `and` and `or` have their arm above; an arithmetic or bit operation is a value.
            // A comparison read as a condition changes nothing (`core-calculus.md`, item 10), so
            // its right operand leaves its left one as it was read; one that is a value, and may
            // pass a binding `mut`, is evaluated for its effects alone, its result unread
            // (`Fx::eval`).
            ExprKind::Binary { op, lhs, rhs } => match Rel::of(*op) {
                Some(op) => {
                    let l = self.eval(st, *lhs);
                    let r = self.eval(st, *rhs);
                    match (far(self.literal(*lhs)), far(self.literal(*rhs))) {
                        (_, Some(c)) => Cond::Far(op, Box::new((l, c))),
                        (Some(c), None) => Cond::Far(mirror(op), Box::new((r, c))),
                        (None, None) => cmp(op, l, r),
                    }
                }
                None => {
                    self.eval(st, e);
                    Cond::Unknown
                }
            },
            ExprKind::Int { .. }
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => {
                self.eval(st, e);
                Cond::Unknown
            }
        }
    }

    // -- calls -------------------------------------------------------------------------------

    /// A value in a callee's clause: its parameters are the call's variables, a `mut` one
    /// the value it leaves when `after`.
    fn callee_val(&self, st: &Octagon, c: &Callee, site: &CallSite, e: ExprId, after: bool) -> Val {
        let tree = c.tree();
        let sub = |e: ExprId| self.callee_val(st, c, site, e, after);
        match &tree.expr(e).kind {
            ExprKind::Int { value, .. } => int_literal(*value),
            ExprKind::Name(n) if n == "result" => site.result.map_or(TOP, var_val),
            ExprKind::Name(n) => {
                let Some(k) = c.params().iter().position(|p| p.name == *n) else {
                    return TOP;
                };
                let var = if after && c.params()[k].is_mut {
                    site.outs[k]
                } else {
                    site.ins[k]
                };
                var.map_or(TOP, var_val)
            }
            ExprKind::Unary {
                op: UnaryOp::Neg,
                operand,
            } => negate(&sub(*operand)),
            ExprKind::Binary { op, lhs, rhs } => {
                let (l, r) = (sub(*lhs), sub(*rhs));
                match op {
                    BinaryOp::Add => add_vals(st, &l, &r),
                    BinaryOp::Sub => add_vals(st, &l, &negate(&r)),
                    BinaryOp::Mul => mul_vals(st, &l, &r),
                    // A divisor the call makes 0 gives a quotient and a remainder of no value
                    // (`bounds::div`), and the clause that holds them nothing the caller may go
                    // on with: a run evaluates a routed `ensures` at each return of the callee
                    // (`Fx::ensures`), so the call traps there on every run with these
                    // arguments, and nothing after it is reached. It is no refusal of the call:
                    // the division stands in the callee, refused at its definition only where
                    // it traps whatever the arguments, as a routed `requires` false at a call
                    // traps it unrefused.
                    BinaryOp::Div => div_vals(st, &l, &r),
                    BinaryOp::Rem => {
                        let (lo, hi) = rem_interval(st, &l, &r);
                        Val::Itv(lo, hi)
                    }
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
                    | BinaryOp::Shr => TOP,
                }
            }
            ExprKind::Field { .. } if self.callee_path_var(c, site, e, after).is_some() => {
                self.callee_path_var(c, site, e, after).map_or(TOP, var_val)
            }
            ExprKind::Field { base, .. } => match &tree.expr(*base).kind {
                ExprKind::Name(n) => c
                    .params()
                    .iter()
                    .find(|p| p.name == *n)
                    .and_then(|p| match &tree.ty(p.ty).kind {
                        TypeKind::Array { len, .. } => Some(int_literal(*len)),
                        TypeKind::Int { .. }
                        | TypeKind::Bool
                        | TypeKind::Named(_)
                        | TypeKind::Enum(_)
                        | TypeKind::Error => None,
                    })
                    .unwrap_or(TOP),
                ExprKind::Int { .. }
                | ExprKind::Bool(_)
                | ExprKind::Todo(_)
                | ExprKind::Unreachable(_)
                | ExprKind::Unary { .. }
                | ExprKind::Binary { .. }
                | ExprKind::Index { .. }
                | ExprKind::Field { .. }
                | ExprKind::Call { .. }
                | ExprKind::Construct { .. }
                | ExprKind::Variant { .. }
                | ExprKind::Match { .. }
                | ExprKind::Array(_)
                | ExprKind::Repeat { .. }
                | ExprKind::If { .. }
                | ExprKind::Error => TOP,
            },
            ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => TOP,
        }
    }

    fn callee_cond(
        &self,
        st: &Octagon,
        c: &Callee,
        site: &CallSite,
        e: ExprId,
        after: bool,
    ) -> Cond {
        let tree = c.tree();
        let sub = |e: ExprId| Box::new(self.callee_cond(st, c, site, e, after));
        match &tree.expr(e).kind {
            ExprKind::Bool(b) => Cond::Const(*b),
            ExprKind::Unary {
                op: UnaryOp::Not,
                operand,
            } => Cond::Not(sub(*operand)),
            ExprKind::Binary {
                op: BinaryOp::And,
                lhs,
                rhs,
            } => Cond::And(sub(*lhs), sub(*rhs)),
            ExprKind::Binary {
                op: BinaryOp::Or,
                lhs,
                rhs,
            } => Cond::Or(sub(*lhs), sub(*rhs)),
            // `and` and `or` have their arms above; an arithmetic or bit operation is a value.
            ExprKind::Binary { op, lhs, rhs } => match Rel::of(*op) {
                Some(op) => cmp(
                    op,
                    self.callee_val(st, c, site, *lhs, after),
                    self.callee_val(st, c, site, *rhs, after),
                ),
                None => Cond::Unknown,
            },
            ExprKind::Int { .. }
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => Cond::Unknown,
        }
    }

    /// A place a call may change through a `mut` parameter: a scalar binding loses its facts
    /// but its type's.
    fn clobber(&mut self, st: &mut Octagon, place: ExprId) {
        if let Some((root, prefix)) = field_chain(self.tree, self.resolution, place) {
            self.havoc_paths(st, root, &prefix);
        }
        if let ExprKind::Name(_) = self.tree.expr(place).kind {
            if let Some(b) = self.resolution.names[place.0 as usize] {
                let b = b.0 as usize;
                if let Some(v) = self.vars[b] {
                    self.track(st, v, &TOP);
                    st.forget(v);
                    let shape = self.binding_shape(b);
                    self.facts(st, v, &shape);
                }
            }
        }
    }

    /// At a call, the field paths of argument `k`, a struct, that the callee's clauses read, as
    /// they are when it is evaluated.
    fn arg_paths(&mut self, st: &mut Octagon, site: &CallSite, k: usize, arg: ExprId) {
        let Some(paths) = site.paths.get(k).filter(|ps| !ps.is_empty()) else {
            return;
        };
        let given = self.struct_vals(arg);
        for p in paths {
            let v = match given.iter().find(|(n, _)| *n == p.names) {
                Some((_, v)) => v.clone(),
                None => self.summary(st, &p.shape),
            };
            self.assign(st, p.var, &v);
            self.facts(st, p.var, &p.shape);
        }
    }

    /// After a call, a `mut` argument's place takes the parameter's final value `back`: an
    /// integer binding or field path its value, and a struct its paths' types and refinements.
    fn give_back(
        &mut self,
        st: &mut Octagon,
        (root, steps): (Option<usize>, &[Step]),
        arg: ExprId,
        back: &Val,
        shape: &Shape,
    ) {
        let scalar = root
            .filter(|_| steps.is_empty())
            .and_then(|b| self.vars[b])
            .or_else(|| self.path_var(arg));
        if let Some(var) = scalar {
            self.track(st, var, back);
            self.assign(st, var, back);
            self.facts(st, var, shape);
        } else if let Some((r, prefix)) = field_chain(self.tree, self.resolution, arg) {
            self.havoc_paths(st, r, &prefix);
        }
    }

    /// Makes `v`, the value `eval` gave argument `e`, its one value where `e` is literals
    /// alone, as a result's is ([`Self::eval_into`]). Apart from [`Self::call`], whose frame
    /// every nested call stacks, so that it stays small.
    #[inline(never)]
    fn literal_into(&self, e: ExprId, v: &mut Val) {
        if let Some(x) = self.literal_value(e) {
            *v = x;
        }
    }

    /// Narrows argument `k` of a call, of value `v`, into its parameter's plain type, of type
    /// `t`, which it returns: one that always traps is reported as its expression, with a fix
    /// that keeps the parameter's refinement in view, as a result's, a binding's, a field's and
    /// an element's do. Apart from [`Self::call`], whose frame every nested call stacks.
    #[inline(never)]
    fn argument_plain(
        &mut self,
        st: &mut Octagon,
        (c, site, args): (&Callee, &CallSite, &[Arg]),
        (k, t): (usize, TypeId),
        v: &Val,
    ) -> Shape {
        let plain = Shape::plain(&Ty::of(c.tree(), t));
        let at = self.span(args[k].value);
        match &plain {
            // The text and the refinement a report needs are found only for a narrowing that
            // always traps: Tier 1 narrows every argument of every call it visits.
            Shape::Int { int: Some(int), .. } => {
                let check = self.id_of(args[k].value, Role::Lands);
                let found = self.fits(st, v, Some(*int), (at, check));
                self.settle(st, check, found, |fx| {
                    let refine = match fx.callee_shape(c, site, args, t) {
                        Shape::Int { refine, .. } => refine,
                        Shape::Array(..) | Shape::Struct(_) | Shape::Other => None,
                    };
                    let shown = Some(fx.own_text(args[k].value).0);
                    fx.narrowing_wording((*int, refine.as_deref()), at, shown)
                });
            }
            Shape::Int { int: None, .. } | Shape::Array(..) | Shape::Struct(_) | Shape::Other => {
                let by = Performer::Expr(args[k].value);
                // A plain type holds no refinement, so nothing of it is left to state.
                self.narrow(
                    st,
                    v,
                    &plain,
                    (at, by, Role::Refines),
                    "",
                    Err(String::new()),
                );
            }
        }
        plain
    }

    fn call(&mut self, st: &mut Octagon, e: ExprId, args: &[Arg]) -> Val {
        let known = match &self.sites[e.0 as usize] {
            Site::Call(site) => self
                .callees
                .get(site.callee)
                .copied()
                .flatten()
                .map(|c| (site.clone(), c)),
            Site::None | Site::Value(_) => None,
        };
        let Some((site, c)) = known else {
            // A function without a body: its `mut` arguments may change. The checker refuses
            // such a call (`E0224`) until M4's `extern` functions; this keeps Tier 1 sound then.
            for a in args {
                self.eval(st, a.value);
                if a.is_mut {
                    self.clobber(st, a.value);
                }
            }
            let typing = self.typing;
            return self.summary(st, &Shape::plain(&typing.exprs[e.0 as usize]));
        };
        let span = self.span(e);
        forget_site(st, &site);
        if let Some(r) = site.result {
            st.forget(r);
        }
        // Every argument is evaluated, left to right, its value kept as it is then, before any
        // enters its parameter's type, as the reference interpreter does: a narrowing inside a
        // later argument comes before an earlier argument's ...
        let mut vals = Vec::new();
        for (k, a) in args.iter().enumerate() {
            let mut v = self.eval(st, a.value);
            self.literal_into(a.value, &mut v);
            match site.ins.get(k).copied().flatten() {
                Some(var) => {
                    self.assign(st, var, &v);
                    vals.push(var_val(var));
                }
                None => vals.push(v),
            }
            self.arg_paths(st, &site, k, a.value);
        }
        self.enter_call(st, (c, &site), args, &vals, (e, span))
    }

    /// A call once its arguments are evaluated, to `vals`: each enters its parameter, the
    /// callee's `requires` are proven and its `ensures` assumed, and its result is the value.
    /// [`Fx::call`] evaluates the arguments, a nested call among them included, so its frame stays
    /// on the stack at each level of nesting, two hundred in a test; this work, and the frame it
    /// takes in a build without optimisation, is kept out of it.
    fn enter_call(
        &mut self,
        st: &mut Octagon,
        (c, site): (Callee<'a>, &CallSite),
        args: &[Arg],
        vals: &[Val],
        (e, span): (ExprId, Span),
    ) -> Val {
        let site = site.clone();
        let callee = c;
        let (params, contracts, ctree, cname) = (
            callee.params(),
            callee.contracts(),
            callee.tree(),
            callee.name(),
        );
        // ... then each enters its parameter's plain type, left to right ...
        for (k, p) in params.iter().enumerate().take(args.len()) {
            let plain = self.argument_plain(st, (&c, &site, args), (k, p.ty), &vals[k]);
            if let Some(var) = site.ins[k] {
                self.facts(st, var, &plain);
            }
        }
        // ... then its refinement, once every argument is in.
        for (k, (a, p)) in args.iter().zip(params).enumerate() {
            let shape = self.callee_shape(&c, &site, args, p.ty).refinements();
            let place = format!("parameter `{}` of `{}`", p.name, cname);
            let what = self.guarded(a.value, Moment::Lands(a.value));
            let v = site.ins[k].map_or_else(|| vals[k].clone(), var_val);
            self.narrow(
                st,
                &v,
                &shape,
                (self.span(a.value), Performer::Expr(a.value), Role::Refines),
                &place,
                Ok(what),
            );
            if let Some(var) = site.ins[k] {
                self.facts(st, var, &shape);
            }
        }
        for (n, clause) in contracts.iter().enumerate() {
            if clause.kind != ContractKind::Requires
                || self.callee_outside(&c, clause.expr).is_some()
            {
                continue;
            }
            let n = u16::try_from(n).unwrap_or(u16::MAX);
            let k = self.callee_cond(st, &c, &site, clause.expr, false);
            let failing = self.refute(st, &k);
            let id = self.id_of(e, Role::Requires(n));
            self.record(
                ObligationKind::Requires,
                span,
                failing.is_none(),
                id,
                |fx| vec![(st.copy(fx.steps), Goal::Holds(k))],
            );
            let Some(failing) = failing else {
                continue;
            };
            let extra = self.call_named(callee, &site);
            let (valuation, _) = self.valuation(&failing, &extra, &[]);
            let text = print(ctree, clause.expr, &mut no_subst).0;
            // A literal an argument's type would not hold states its own.
            let leaf = |id: ExprId| {
                let (root, names) = chain_of(ctree, id)?;
                let k = params.iter().position(|p| p.name == *root)?;
                self.reading_type(args.get(k)?.value, &names)
            };
            // An expression of literals alone passed comes in as its parameter, in its type.
            let literal = |id: ExprId| {
                let (root, names) = chain_of(ctree, id)?;
                let k = callee
                    .params()
                    .iter()
                    .position(|p| p.name == *root)
                    .filter(|_| names.is_empty())?;
                let arg = args.get(k)?.value;
                if self.typing.exprs[arg.0 as usize] != Ty::Int(Int::LITERAL) {
                    return None;
                }
                let x = literals::value(self.tree, &self.typing.literals, arg)?;
                Some((x, int_of(&Ty::of(ctree, params[k].ty))))
            };
            let retyped = retyped(ctree, clause.expr, &leaf, &literal);
            let mut from = Sources::default();
            let mut subst = |id: ExprId, _: &str| {
                retyped_text(&retyped, id).or_else(|| self.arg_text(callee, args, id, &mut from))
            };
            let at_call = print(ctree, clause.expr, &mut subst).0;
            let what = format!("`requires {}` of `{}`", text, cname);
            let message = Fx::cannot_rule_out(
                &valuation,
                &format!("which violates {} at this call", what),
                &format!("this call violates {}", what),
            );
            let followed = self.clause_followed(callee, args, clause.expr);
            let when = Moment::Acts(Node::Expr(e));
            let offer = Fx::clause_guard(at_call, followed, "at this call", (when, from));
            let anchor = self.anchor();
            self.emit(st, E0504, span, message, offer, anchor);
        }
        self.call_measures(st, &c, &site, args, (e, span));
        // After the call: the result and the `mut` parameters' final values, then `ensures`.
        if let (Some(r), Some(t)) = (site.result, callee.result()) {
            let shape = self.callee_shape(&c, &site, args, t);
            self.facts(st, r, &shape);
        }
        for (k, p) in params.iter().enumerate() {
            if let Some(o) = site.outs[k] {
                let shape = self.callee_shape(&c, &site, args, p.ty);
                self.facts(st, o, &shape);
            }
        }
        for clause in contracts {
            if clause.kind == ContractKind::Ensures {
                let k = self.callee_cond(st, &c, &site, clause.expr, true);
                // An `ensures` no state of the call meets says the call never returns, a trap
                // Tier 1 predicts for it: the state is marked trapped for the refusals and keeps
                // its bounds (`refusal::mark`), so that no proof past the call rests on it.
                let before = st.copy(self.steps);
                self.assume(st, &k, true);
                if st.is_empty() && !before.is_empty() {
                    *st = before;
                    st.set_trapped();
                }
            }
        }
        // A `mut` argument's place takes the parameter's final value back.
        for (k, (a, p)) in args.iter().zip(params).enumerate() {
            if !a.is_mut {
                continue;
            }
            let back = site.outs[k].map_or_else(
                || {
                    let shape = self.callee_shape(&c, &site, args, p.ty);
                    self.summary(st, &shape)
                },
                var_val,
            );
            let mut steps = Vec::new();
            let root = self.place_parts(a.value, &mut steps);
            let shape = self.place_shape(root, &steps);
            let place = format!("`{}`", self.own_text(a.value).0);
            self.narrow(
                st,
                &back,
                &shape.refinements(),
                (self.span(a.value), Performer::Expr(a.value), Role::Back),
                &place,
                Err(format!(
                    "it is what `{}` gives back, which no `guard` before the call can read, and an `ensures` of it can state",
                    cname
                )),
            );
            self.give_back(st, (root, &steps), a.value, &back, &shape);
        }
        let value = match (site.result, callee.result()) {
            (Some(r), _) => {
                let at = self.evaluation();
                st.stamp(r, at);
                site_val(r, at)
            }
            (None, Some(t)) => {
                let shape = self.callee_shape(&c, &site, args, t);
                self.summary(st, &shape)
            }
            (None, None) => Val::Other,
        };
        forget_site(st, &site);
        value
    }

    // -- loops -------------------------------------------------------------------------------

    fn conjuncts(&self, e: ExprId, out: &mut Vec<Cand>) {
        match &self.tree.expr(e).kind {
            ExprKind::Binary {
                op: BinaryOp::And,
                lhs,
                rhs,
            } => {
                self.conjuncts(*lhs, out);
                self.conjuncts(*rhs, out);
            }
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
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => out.push(Cand::Expr(e)),
        }
    }

    /// Why `e` is no candidate fact at a loop head, by its syntax alone, or `None` when it is
    /// one ([`loop-candidates-by-syntax`]): a candidate calls nothing and leaves nowhere, by
    /// `break`, `continue`, `return`, `todo` or `unreachable`, and each branch of an `if` or a
    /// `match` in it is a single expression that is one. It assigns nothing and passes nothing
    /// as `mut`, since it comes from a condition, which changes nothing ([`Fx::decide`]), or
    /// from a written invariant in the Tier-1 fragment, which holds no call, `if` or `match`.
    /// Its evaluation then changes no binding and either traps or gives a value, so
    /// whether it gives `true` is a fact of the state alone, which Houdini judges on entry and
    /// after a round and assumes at the head; [`Fx::refute_cand`] adds that it cannot trap
    /// there. A call is none even when it returns: its `ensures` holds only where it runs and
    /// returns, and a conjunct after a false one does not run.
    ///
    /// [`loop-candidates-by-syntax`]: ../../spec/ghost-contracts-and-totality.md
    fn not_a_candidate(&self, e: ExprId) -> Option<&'static str> {
        match &self.tree.expr(e).kind {
            ExprKind::Int { .. } | ExprKind::Bool(_) | ExprKind::Name(_) => None,
            ExprKind::Unary { operand, .. } => self.not_a_candidate(*operand),
            ExprKind::Binary { lhs, rhs, .. }
            | ExprKind::Index {
                base: lhs,
                index: rhs,
            } => self
                .not_a_candidate(*lhs)
                .or_else(|| self.not_a_candidate(*rhs)),
            ExprKind::Field { base, .. } | ExprKind::Repeat { value: base, .. } => {
                self.not_a_candidate(*base)
            }
            ExprKind::Array(items) => items.iter().find_map(|&i| self.not_a_candidate(i)),
            ExprKind::Construct { fields, .. } => {
                fields.iter().find_map(|f| self.not_a_candidate(f.value))
            }
            ExprKind::Variant { payload, .. } => match payload {
                Payload::None => None,
                Payload::Named(fields) => fields.iter().find_map(|f| self.not_a_candidate(f.value)),
                Payload::Positional(args) => {
                    args.iter().find_map(|a| self.not_a_candidate(a.value))
                }
            },
            ExprKind::If {
                cond,
                then,
                otherwise,
            } => self
                .not_a_candidate(*cond)
                .or_else(|| self.not_a_candidate_branch(*then))
                .or_else(|| match otherwise {
                    Some(Else::Block(b)) => self.not_a_candidate_branch(*b),
                    Some(Else::If(i)) => self.not_a_candidate(*i),
                    None => Some("an `if` in it has no `else`"),
                }),
            ExprKind::Match { scrutinee, arms } => self.not_a_candidate(*scrutinee).or_else(|| {
                arms.iter().find_map(|a| match a.body {
                    ArmBody::Expr(x) => self.not_a_candidate(x),
                    ArmBody::Block(b) => self.not_a_candidate_branch(b),
                })
            }),
            ExprKind::Call { .. } => Some("it calls a function"),
            ExprKind::Todo(_) | ExprKind::Unreachable(_) => {
                Some("it may stop at `todo` or `unreachable`")
            }
            ExprKind::Error => Some("it does not parse"),
        }
    }

    /// Why a block of an `if` or a `match` makes the expression it stands in no candidate: it
    /// must hold a single expression that is one.
    fn not_a_candidate_branch(&self, b: BlockId) -> Option<&'static str> {
        let tree = self.tree;
        let why = |s: StmtId| match &tree.stmt(s).kind {
            StmtKind::Expr(x) => self.not_a_candidate(*x),
            StmtKind::Break | StmtKind::Continue | StmtKind::Return(_) => {
                Some("a branch of it may leave")
            }
            StmtKind::Binding { .. }
            | StmtKind::Assign { .. }
            | StmtKind::Guard { .. }
            | StmtKind::While { .. }
            | StmtKind::Discard(_) => Some("a branch of it runs a statement"),
        };
        match tree.block(b).stmts.as_slice() {
            [s] => why(*s),
            stmts => stmts
                .iter()
                .find_map(|&s| why(s))
                .or(Some("a branch of it is not one expression")),
        }
    }

    /// The conditions of the `guard`s in a loop's body, outside its inner loops.
    fn guards(&self, b: BlockId, out: &mut Vec<Cand>) {
        let tree = self.tree;
        for &s in &tree.block(b).stmts {
            match &tree.stmt(s).kind {
                StmtKind::Guard { cond, otherwise } => {
                    self.conjuncts(*cond, out);
                    self.guards(*otherwise, out);
                }
                StmtKind::Expr(e) => self.guards_in_if(*e, out),
                // A guard of an inner loop holds in its rounds only, and the other statements
                // hold none.
                StmtKind::Binding { .. }
                | StmtKind::Assign { .. }
                | StmtKind::While { .. }
                | StmtKind::Return(_)
                | StmtKind::Break
                | StmtKind::Continue
                | StmtKind::Discard(_) => {}
            }
        }
    }

    /// The conditions of the `guard`s in the blocks of an `if` or a `match` statement.
    fn guards_in_if(&self, e: ExprId, out: &mut Vec<Cand>) {
        match &self.tree.expr(e).kind {
            ExprKind::If {
                then, otherwise, ..
            } => {
                self.guards(*then, out);
                match otherwise {
                    Some(Else::Block(b)) => self.guards(*b, out),
                    Some(Else::If(i)) => self.guards_in_if(*i, out),
                    None => {}
                }
            }
            ExprKind::Match { arms, .. } => {
                for arm in arms {
                    match arm.body {
                        ArmBody::Block(b) => self.guards(b, out),
                        ArmBody::Expr(x) => self.guards_in_if(x, out),
                    }
                }
            }
            // No other expression holds a statement.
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
            | ExprKind::Error => {}
        }
    }

    /// The bindings a block declares, assigns or passes as `mut`.
    fn changed_block(&self, b: BlockId, out: &mut Vec<usize>) {
        for &s in &self.tree.block(b).stmts {
            self.changed_stmt(s, out);
        }
    }

    /// The bindings a statement declares, assigns or passes as `mut`: a loop's in its body. A
    /// condition and a loop's clauses change nothing (`Fx::changes_nothing`), and a binding one
    /// declares itself, in a block or a pattern inside it, it declares anew before reading it,
    /// wherever it runs, so none is named here.
    fn changed_stmt(&self, s: StmtId, out: &mut Vec<usize>) {
        match &self.tree.stmt(s).kind {
            StmtKind::Binding { init, .. } => {
                out.extend(self.resolution.stmts[s.0 as usize].map(|b| b.0 as usize));
                self.changed_expr(*init, out);
            }
            StmtKind::Assign { place, value, .. } => {
                out.extend(self.place_parts(*place, &mut Vec::new()));
                self.changed_expr(*place, out);
                self.changed_expr(*value, out);
            }
            StmtKind::While { body, .. } => self.changed_block(*body, out),
            StmtKind::Guard { otherwise, .. } => self.changed_block(*otherwise, out),
            StmtKind::Return(Some(e)) | StmtKind::Discard(e) | StmtKind::Expr(e) => {
                self.changed_expr(*e, out)
            }
            // Every other kind is named, so that a new one must say what it changes.
            StmtKind::Return(None) | StmtKind::Break | StmtKind::Continue => {}
        }
    }

    fn changed_expr(&self, e: ExprId, out: &mut Vec<usize>) {
        match &self.tree.expr(e).kind {
            ExprKind::Call { args, .. } => {
                for a in args {
                    if a.is_mut {
                        out.extend(self.place_parts(a.value, &mut Vec::new()));
                    }
                    self.changed_expr(a.value, out);
                }
            }
            ExprKind::If {
                cond,
                then,
                otherwise,
            } => {
                self.changed_expr(*cond, out);
                self.changed_block(*then, out);
                match otherwise {
                    Some(Else::Block(b)) => self.changed_block(*b, out),
                    Some(Else::If(i)) => self.changed_expr(*i, out),
                    None => {}
                }
            }
            ExprKind::Unary { operand, .. } => self.changed_expr(*operand, out),
            ExprKind::Binary { lhs, rhs, .. }
            | ExprKind::Index {
                base: lhs,
                index: rhs,
            } => {
                self.changed_expr(*lhs, out);
                self.changed_expr(*rhs, out);
            }
            ExprKind::Array(items) => {
                for &i in items {
                    self.changed_expr(i, out);
                }
            }
            ExprKind::Construct { fields, .. } => {
                for f in fields {
                    self.changed_expr(f.value, out);
                }
            }
            ExprKind::Variant { payload, .. } => match payload {
                Payload::None => {}
                Payload::Named(fields) => {
                    for f in fields {
                        self.changed_expr(f.value, out);
                    }
                }
                Payload::Positional(args) => {
                    for a in args {
                        if a.is_mut {
                            out.extend(self.place_parts(a.value, &mut Vec::new()));
                        }
                        self.changed_expr(a.value, out);
                    }
                }
            },
            // A `match` declares its patterns' bindings in its arms, as a block its bindings.
            ExprKind::Match { scrutinee, arms } => {
                self.changed_expr(*scrutinee, out);
                for (k, arm) in arms.iter().enumerate() {
                    let declared = match &arm.pattern.kind {
                        PatternKind::Variant {
                            bindings: Some(bs), ..
                        } => bs.len(),
                        PatternKind::Variant { bindings: None, .. }
                        | PatternKind::Int { .. }
                        | PatternKind::Bool(_)
                        | PatternKind::Wildcard => 0,
                    };
                    for i in 0..declared {
                        if let Some(id) = self.resolution.patterns.get(&(e, k, i)) {
                            out.push(id.0 as usize);
                        }
                    }
                    match arm.body {
                        ArmBody::Expr(x) => self.changed_expr(x, out),
                        ArmBody::Block(b) => self.changed_block(b, out),
                    }
                }
            }
            ExprKind::Field { base, .. } | ExprKind::Repeat { value: base, .. } => {
                self.changed_expr(*base, out)
            }
            // Every other kind is named, so that a new one must say what it changes.
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Error => {}
        }
    }

    /// Values read before `later` runs, kept as they are then: one that reads a binding
    /// `later` changes keeps the bounds it has now, as the reference interpreter has read it
    /// already.
    fn read_before<'v>(
        &self,
        st: &Octagon,
        later: ExprId,
        vals: impl IntoIterator<Item = &'v mut Val>,
    ) {
        let mut changed = Vec::new();
        self.changed_expr(later, &mut changed);
        let touched: Vec<usize> = changed.iter().flat_map(|&b| self.vars_of(b)).collect();
        for v in vals {
            if touched.iter().any(|&x| mentions(v, x)) {
                *v = summary_of(st, v);
            }
        }
    }

    fn cand(&mut self, st: &mut Octagon, c: Cand) -> Cond {
        match (
            c,
            &self
                .tree
                .expr(match c {
                    Cand::Expr(e) | Cand::Weak(e) => e,
                })
                .kind,
        ) {
            (Cand::Weak(_), ExprKind::Binary { op, lhs, rhs }) => {
                let weak = if *op == BinaryOp::Lt {
                    Rel::Le
                } else {
                    Rel::Ge
                };
                let l = self.eval(st, *lhs);
                let r = self.eval(st, *rhs);
                cmp(weak, l, r)
            }
            (Cand::Expr(e) | Cand::Weak(e), _) => self.cond(st, e),
        }
    }

    fn cand_text(&self, c: Cand) -> String {
        match (
            c,
            &self
                .tree
                .expr(match c {
                    Cand::Expr(e) | Cand::Weak(e) => e,
                })
                .kind,
        ) {
            (Cand::Weak(_), ExprKind::Binary { op, lhs, rhs }) => format!(
                "{} {} {}",
                paren(self.own_text(*lhs), OPERAND),
                if *op == BinaryOp::Lt { "<=" } else { ">=" },
                paren(self.own_text(*rhs), OPERAND)
            ),
            (Cand::Expr(e) | Cand::Weak(e), _) => self.own_text(e).0,
        }
    }

    /// A state in which candidate `c` does not hold, or `None` where it holds wherever `st`
    /// does. `c` is one by its syntax ([`Fx::not_a_candidate`]), so its evaluation changes no
    /// binding and leaves nowhere; it holds only where that evaluation also cannot trap and
    /// gives `true` (`ghost-contracts-and-totality.md`, item 2, "Facts at a loop head"): every
    /// check it makes is proven in `st` itself, before the facts its evaluation leaves, that a
    /// divisor was not 0 or that a narrowed value fit, are added. Otherwise those facts would
    /// prove the candidate's own checks once it is assumed at the head. `st` itself is the
    /// state in which it fails then. An evaluation that may trap is the only one that can end
    /// with no state of one that had some, so no head is left empty by a candidate: were one
    /// to, every check of the loop `s` would count as proven, so the check stops the compile
    /// there, in every build, with an internal error that names the loop and the candidate.
    fn refute_cand(&mut self, st: &Octagon, c: Cand, s: StmtId) -> Option<Octagon> {
        let mut after = st.copy(self.steps);
        let outer = std::mem::replace(&mut self.unproven, 0);
        let k = self.cand(&mut after, c);
        let may_trap = self.unproven > 0;
        self.unproven = outer;
        if may_trap {
            return Some(st.copy(self.steps));
        }
        if after.is_empty() && !st.is_empty() {
            let at = self.tree.stmt(s).span;
            panic!(
                "internal error: in `{}`, the loop at {}:{} has the candidate `{}`, which cannot trap, and its evaluation left no state of one that had some (ghost-contracts-and-totality.md, item 2, loop-candidates-by-syntax)",
                self.syntax.name,
                at.line,
                at.col,
                self.cand_text(c)
            );
        }
        self.refute(&after, &k)
    }

    /// The state at a loop head: the entry state with every binding the loop changes
    /// forgotten but for its type, the surviving candidates, and the routed invariants.
    fn head(
        &mut self,
        entry: &Octagon,
        changed: &[usize],
        cands: &[Cand],
        alive: &[bool],
        axioms: &[ExprId],
    ) -> Octagon {
        let mut h = entry.copy(self.steps);
        for &b in changed {
            if let Some(v) = self.vars[b] {
                self.track(&mut h, v, &TOP);
                h.forget(v);
                let shape = self.binding_shape(b);
                self.facts(&mut h, v, &shape);
            }
            self.havoc_paths(&mut h, b, &[]);
        }
        // A candidate is the loop's own text, which reports what it must where it runs, in the
        // round: here it only narrows the head.
        let was = self.recording;
        self.recording = false;
        for (c, ok) in cands.iter().zip(alive) {
            if *ok {
                let k = self.cand(&mut h, *c);
                self.assume(&mut h, &k, true);
            }
        }
        self.recording = was;
        for &a in axioms {
            let k = self.cond(&mut h, a);
            self.assume(&mut h, &k, true);
        }
        h
    }

    /// Runs the body once from the head: the state at the back edge and at the exit, where a
    /// `break` is one more exit.
    fn pass(
        &mut self,
        head: &Octagon,
        (s, cond, body): (StmtId, ExprId, BlockId),
        entry: &Octagon,
    ) -> (Octagon, Octagon) {
        self.passes += 1;
        self.note_point(head, states::Point::Head(s));
        let header = self.head_of.replace(s);
        let mut at = head.copy(self.steps);
        let c = self.decide(&mut at, cond);
        let mut b = at.copy(self.steps);
        self.assume(&mut b, &c, true);
        // The measures at the start of a round that runs: never negative, and followed. One
        // linear in bindings is tracked by its change; any other is kept, to compare with.
        let measures = self.loop_measures(s);
        let outer = self.tracks.len();
        let mut tracked = Vec::new();
        for (k, &(e, start, _)) in measures.iter().enumerate() {
            let v = self.eval(&mut b, e);
            let k = u16::try_from(k).unwrap_or(u16::MAX);
            self.measure_never_negative(&b, &v, (k, e), (s, cond, body), (entry, (&at, &c)));
            let terms = match &v {
                Val::Lin(t, _) if t.iter().all(|t| self.vars.contains(&Some(t.var))) => {
                    Some(t.clone())
                }
                Val::Lin(..) | Val::Quot { .. } | Val::Itv(..) | Val::Arr(_) | Val::Other => None,
            };
            tracked.push(terms.is_some());
            match terms {
                Some(terms) => {
                    self.assign(&mut b, start, &lin(Vec::new(), 0));
                    self.tracks.push(Track {
                        delta: start,
                        terms,
                    });
                }
                None => self.assign(&mut b, start, &v),
            }
        }
        self.head_of = header;
        self.loops.push(Frame {
            at: Some(s),
            ..Frame::default()
        });
        let mut ends = self.body_ends(b, body);
        self.tracks.truncate(outer);
        let frame = self.loops.pop().unwrap_or_default();
        ends.extend(frame.continues);
        self.measure_decreases(&ends, (s, cond), &measures, &tracked);
        let back = ends
            .iter()
            .skip(1)
            .fold(ends[0].copy(self.steps), |acc, x| acc.join(x, self.steps));
        self.assume(&mut at, &c, false);
        let exit = frame
            .breaks
            .iter()
            .fold(at, |acc, x| acc.join(x, self.steps));
        (back, exit)
    }

    /// A loop's `decreases` measures with the variables of each.
    fn loop_measures(&self, s: StmtId) -> Vec<(ExprId, usize, usize)> {
        match &self.tree.stmt(s).kind {
            StmtKind::While { decreases, .. } => decreases
                .iter()
                .zip(&self.measures[s.0 as usize])
                .map(|(e, (start, end))| (*e, *start, *end))
                .collect(),
            StmtKind::Binding { .. }
            | StmtKind::Assign { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Return(_)
            | StmtKind::Break
            | StmtKind::Continue
            | StmtKind::Discard(_)
            | StmtKind::Expr(_) => Vec::new(),
        }
    }

    /// A loop's measure at the head of a round that runs is never negative. The guard goes
    /// before the loop when the first round can break it, else at the end of the body.
    fn measure_never_negative(
        &mut self,
        b: &Octagon,
        v: &Val,
        (k, e): (u16, ExprId),
        (s, cond, body): (StmtId, ExprId, BlockId),
        (entry, (head, held)): (&Octagon, (&Octagon, &Cond)),
    ) {
        if !self.recording {
            return;
        }
        let never_negative = cmp(Rel::Ge, v.clone(), lin(Vec::new(), 0));
        let failing = self.refute(b, &never_negative);
        self.record(
            ObligationKind::Decreases,
            self.span(e),
            failing.is_none(),
            self.id(Performer::Stmt(s), Role::Measure(k)),
            |fx| vec![(b.copy(fx.steps), Goal::Holds(never_negative))],
        );
        let Some(failing) = failing else {
            return;
        };
        self.recording = false;
        let mut first = entry.copy(self.steps);
        let c = self.decide(&mut first, cond);
        self.assume(&mut first, &c, true);
        let v0 = self.eval(&mut first, e);
        let on_entry = self.refute(&first, &cmp(Rel::Ge, v0, lin(Vec::new(), 0)));
        // The state in which the loop ends instead, past the place of the `guard`: before the
        // loop, the entry's with the condition false, and at the end of the body, the head's.
        let (anchor, mut ended) = match on_entry {
            Some(_) => {
                let mut ended = entry.copy(self.steps);
                let c = self.decide(&mut ended, cond);
                self.assume(&mut ended, &c, false);
                (Anchor::Before(s), ended)
            }
            None => {
                let mut ended = head.copy(self.steps);
                self.assume(&mut ended, held, false);
                (Anchor::After(body), ended)
            }
        };
        let last = self.eval(&mut ended, e);
        let ends_right = self
            .refute(&ended, &cmp(Rel::Ge, last, lin(Vec::new(), 0)))
            .is_none();
        self.recording = true;
        // An operation checked at its operator may trap, which nothing here rules out.
        let quiet = self.tree.subtree(e).exprs.iter().all(|&x| {
            checked::at_operator(self.tree, self.typing, Performer::Expr(x)) == checked::Check::Not
        });
        let leaves = effects::of(self.tree, Body::Expr(cond), &self.resolution.targets).leaves;
        let text = self.own_text(e);
        let (valuation, _) = self.valuation(&failing, &[], &[]);
        let message = Fx::cannot_rule_out(
            &valuation,
            &format!(
                "at the head of a round of this loop, where its measure `{}` is negative: a `decreases` measure is never negative",
                text.0
            ),
            &format!(
                "this loop's measure `{}` is negative at the head of a round: a `decreases` measure is never negative",
                text.0
            ),
        );
        let offer = if !self.followed(e) {
            Offer::Not(
                "it reads a value Tier 1 does not follow, so no `guard` it can use states it"
                    .to_string(),
            )
        } else if ends_right && quiet && !leaves {
            Offer::Guard(Stated {
                cond: format!("{} >= 0", paren(text, OPERAND)),
                repeats: Vec::new(),
                reads: Vec::new(),
                when: Moment::Now,
            })
        } else {
            Offer::Not(
                "a measure is read only where the loop runs a round, and the loop may end where this one is negative or traps, so a `guard` would stop a run that is right, and none is offered"
                    .to_string(),
            )
        };
        self.emit(b, E0507, self.span(e), message, offer, anchor);
    }

    /// A round of a loop that the next round follows leaves its measures smaller, in
    /// lexicographic order, than at the round's start.
    /// Runs a loop's body, keeping apart the states in which a trailing `if` statement's
    /// branches end, so that a measure is checked on each path rather than on their join.
    fn body_ends(&mut self, mut st: Octagon, body: BlockId) -> Vec<Octagon> {
        let tree = self.tree;
        let stmts = &tree.block(body).stmts;
        let mark = self.scope.len();
        let saved = self.stmt;
        let mut ends = Vec::new();
        for (i, &s) in stmts.iter().enumerate() {
            if st.is_empty() {
                break;
            }
            self.note_point(&st, states::Point::Before(s));
            self.stmt = Some(s);
            match &tree.stmt(s).kind {
                StmtKind::Expr(e) if i + 1 == stmts.len() => {
                    let none = Octagon::new(0, self.steps);
                    ends = self.if_ends(std::mem::replace(&mut st, none), *e);
                }
                StmtKind::Binding { .. }
                | StmtKind::Assign { .. }
                | StmtKind::While { .. }
                | StmtKind::Guard { .. }
                | StmtKind::Return(_)
                | StmtKind::Break
                | StmtKind::Continue
                | StmtKind::Discard(_)
                | StmtKind::Expr(_) => {
                    self.stmt_eval(&mut st, s, None);
                }
            }
        }
        if ends.is_empty() {
            ends.push(st);
        }
        for end in &ends {
            self.note_point(end, states::Point::End(body));
        }
        self.stmt = saved;
        self.scope.truncate(mark);
        ends
    }

    /// The states an `if` statement's branches end in, one for each branch.
    fn if_ends(&mut self, mut st: Octagon, e: ExprId) -> Vec<Octagon> {
        // A `match` statement's arms end apart, as an `if`'s branches do.
        if let ExprKind::Match { scrutinee, arms } = &self.tree.expr(e).kind {
            return self
                .match_arms(st, e, *scrutinee, arms)
                .into_iter()
                .map(|(s, _)| s)
                .collect();
        }
        let ExprKind::If {
            cond,
            then,
            otherwise,
        } = &self.tree.expr(e).kind
        else {
            self.eval(&mut st, e);
            return vec![st];
        };
        let c = self.decide(&mut st, *cond);
        let mut t = st.copy(self.steps);
        self.assume(&mut t, &c, true);
        self.block(&mut t, *then, None);
        let mut o = st;
        self.assume(&mut o, &c, false);
        let mut ends = vec![t];
        match otherwise {
            Some(Else::Block(b)) => {
                self.block(&mut o, *b, None);
                ends.push(o);
            }
            Some(Else::If(i)) => ends.extend(self.if_ends(o, *i)),
            None => ends.push(o),
        }
        ends
    }

    /// The first path of a round, among `ends`, on which the next round can start without the
    /// measures having got smaller, with the measures' values after and before it.
    fn round_fails(
        &mut self,
        end: &Octagon,
        cond: ExprId,
        measures: &[(ExprId, usize, usize)],
        tracked: &[bool],
    ) -> Option<(Octagon, Vec<Val>, Vec<Val>)> {
        let (next, after, before) = self.round(end, cond, measures, tracked);
        let failing = self.refute(&next, &lex_less(&after, &before))?;
        Some((failing, after, before))
    }

    /// The state in which the next round starts after the path of a round that ends in `end`,
    /// with the measures' values then and at the round's start.
    fn round(
        &mut self,
        end: &Octagon,
        cond: ExprId,
        measures: &[(ExprId, usize, usize)],
        tracked: &[bool],
    ) -> (Octagon, Vec<Val>, Vec<Val>) {
        let mut next = end.copy(self.steps);
        let c = self.decide(&mut next, cond);
        self.assume(&mut next, &c, true);
        // A tracked measure has changed by its delta, which is below 0 when it decreased; any
        // other is evaluated again, to compare with its value at the round's start.
        let mut after = Vec::new();
        let mut before = Vec::new();
        for (m, t) in measures.iter().zip(tracked) {
            if *t {
                after.push(var_val(m.1));
                before.push(lin(Vec::new(), 0));
            } else {
                after.push(self.eval(&mut next, m.0));
                before.push(var_val(m.1));
            }
        }
        (next, after, before)
    }

    fn measure_decreases(
        &mut self,
        ends: &[Octagon],
        (s, cond): (StmtId, ExprId),
        measures: &[(ExprId, usize, usize)],
        tracked: &[bool],
    ) {
        if !self.recording || measures.is_empty() {
            return;
        }
        self.recording = false;
        let found = ends
            .iter()
            .find_map(|end| self.round_fails(end, cond, measures, tracked));
        self.recording = true;
        let span = self.span(measures[0].0);
        // The query of measures that get smaller on every path holds each path's state.
        self.record(
            ObligationKind::Decreases,
            span,
            found.is_none(),
            self.id(Performer::Stmt(s), Role::Smaller),
            |fx| {
                ends.iter()
                    .map(|end| {
                        let (next, after, before) = fx.round(end, cond, measures, tracked);
                        (next, Goal::Holds(lex_less(&after, &before)))
                    })
                    .collect()
            },
        );
        let Some((mut failing, after, before)) = found else {
            return;
        };
        // What the round changed each measure by, read from the failing state.
        for ((a, z), m) in after.iter().zip(&before).zip(measures) {
            let change = add_vals(&failing, a, &negate(z));
            self.assign(&mut failing, m.2, &change);
        }
        let extra: Vec<usize> = measures.iter().map(|m| m.2).collect();
        let (valuation, values) = self.valuation(&failing, &[], &extra);
        let texts: Vec<String> = measures.iter().map(|m| self.own_text(m.0).0).collect();
        let (measure, by) = (texts.join(", "), tuple(&values));
        let message = Fx::cannot_rule_out(
            &valuation,
            &format!(
                "after a round of this loop, where its measure `{}` changes by {}: a `decreases` measure gets smaller at every round",
                measure, by
            ),
            &format!(
                "a round of this loop changes its measure `{}` by {}: a `decreases` measure gets smaller at every round",
                measure, by
            ),
        );
        let why = "no `guard` states what a round changes: the body has to make the measure smaller on every path, or the loop needs another measure";
        self.emit(
            &failing,
            E0507,
            span,
            message,
            Offer::Not(why.to_string()),
            Anchor::Nowhere,
        );
    }

    /// The bindings a call's valuation names: those in scope, or the callee's parameters when
    /// none is.
    fn call_named(&self, callee: Callee<'_>, site: &CallSite) -> Vec<(String, usize)> {
        if self.scope.iter().any(|b| self.vars[*b].is_some()) {
            return Vec::new();
        }
        callee
            .params()
            .iter()
            .zip(&site.ins)
            .filter_map(|(p, v)| v.map(|v| (p.name.clone(), v)))
            .collect()
    }

    /// At a call, the callee's measure is never negative; at a recursive call, it is smaller
    /// than the caller's on entry.
    fn call_measures(
        &mut self,
        st: &Octagon,
        c: &Callee,
        site: &CallSite,
        args: &[Arg],
        (e, span): (ExprId, Span),
    ) {
        let callee = *c;
        let named = self.call_named(callee, site);
        let mut values = Vec::new();
        let mut texts = Vec::new();
        for clause in callee.contracts() {
            if clause.kind != ContractKind::Decreases {
                continue;
            }
            let v = self.callee_val(st, c, site, clause.expr, false);
            let text = print(callee.tree(), clause.expr, &mut no_subst).0;
            let what = format!("the measure `{}` of `{}`", text, callee.name());
            let never_negative = cmp(Rel::Ge, v.clone(), lin(Vec::new(), 0));
            let failing = self.refute(st, &never_negative);
            // The measure's index among the callee's measures, as a loop's are counted.
            let k = u16::try_from(values.len()).unwrap_or(u16::MAX);
            self.record(
                ObligationKind::Decreases,
                span,
                failing.is_none(),
                self.id_of(e, Role::Measure(k)),
                |fx| vec![(st.copy(fx.steps), Goal::Holds(never_negative))],
            );
            if let Some(failing) = failing {
                let (valuation, _) = self.valuation(&failing, &named, &[]);
                let message = Fx::cannot_rule_out(
                    &valuation,
                    &format!(
                        "where {} is negative at this call: a `decreases` measure is never negative",
                        what
                    ),
                    &format!(
                        "{} is negative at this call: a `decreases` measure is never negative",
                        what
                    ),
                );
                let mut from = Sources::default();
                let mut subst = |id: ExprId, _: &str| self.arg_text(callee, args, id, &mut from);
                let at_call = print(callee.tree(), clause.expr, &mut subst);
                let offer = if self.clause_followed(callee, args, clause.expr) {
                    Offer::Guard(Stated {
                        cond: format!("{} >= 0", paren(at_call, OPERAND)),
                        repeats: from.repeats,
                        reads: Vec::new(),
                        when: Moment::Acts(Node::Expr(e)),
                    })
                } else {
                    Offer::Not(format!(
                        "at this call it is `{}`, which reads a value Tier 1 does not follow, so no `guard` it can use states it",
                        at_call.0
                    ))
                };
                let anchor = self.anchor();
                self.emit(st, E0507, span, message, offer, anchor);
            }
            values.push(v);
            texts.push(text);
        }
        // At a direct recursive call, the clauses together, in lexicographic order, are smaller
        // than on the caller's entry. A call is recursive when it calls the function of this
        // one's name, which a session's context and a whole check see alike, two functions of
        // one name (`E0228`) included; the identity of a syntax tree differs between the two.
        if callee.name() != self.syntax.name || values.is_empty() {
            return;
        }
        let entry: Vec<Val> = self.entry_measures.iter().map(|m| var_val(m.0)).collect();
        let smaller = lex_less(&values, &entry);
        let failing = self.refute(st, &smaller);
        self.record(
            ObligationKind::Decreases,
            span,
            failing.is_none(),
            self.id_of(e, Role::Smaller),
            |fx| vec![(st.copy(fx.steps), Goal::Holds(smaller))],
        );
        let Some(mut failing) = failing else {
            return;
        };
        for (v, m) in values.iter().zip(self.entry_measures.clone()) {
            self.assign(&mut failing, m.1, v);
        }
        let extra: Vec<usize> = self
            .entry_measures
            .iter()
            .map(|m| m.1)
            .chain(self.entry_measures.iter().map(|m| m.0))
            .collect();
        let (valuation, picked) = self.valuation(&failing, &named, &extra);
        let (to, from) = picked.split_at(values.len().min(picked.len()));
        let what = format!(
            "the measure `{}` of `{}` is {} at this recursive call and {} on entry",
            texts.join(", "),
            callee.name(),
            tuple(to),
            tuple(from)
        );
        let message = Fx::cannot_rule_out(
            &valuation,
            &format!(
                "where {}: a `decreases` measure gets smaller at every recursive call",
                what
            ),
            &format!(
                "{}: a `decreases` measure gets smaller at every recursive call",
                what
            ),
        );
        let why = "no `guard` states what a call changes: every recursive call has to pass a smaller measure, or the function needs another";
        self.emit(
            &failing,
            E0507,
            span,
            message,
            Offer::Not(why.to_string()),
            Anchor::Nowhere,
        );
    }

    /// A loop, from the state `st` it is entered with. Outside the recording pass nothing is
    /// recorded, so a loop met again with what its outcome depends on unchanged gives the
    /// outcome it gave before, which the memo replays ([`LoopOutcome`]); both are applied alike.
    fn while_loop(
        &mut self,
        st: &mut Octagon,
        s: StmtId,
        cond: ExprId,
        invariants: &[ExprId],
        body: BlockId,
    ) {
        let entry = (!self.recording).then(|| st.copy(self.steps));
        let replayed = entry.as_ref().and_then(|entry| {
            self.loop_memo
                .iter()
                .find(|m| m.stmt == s && m.entry.same_bounds(entry, self.steps))
                .map(|m| m.outcome.restamped(&m.entry, entry, self.steps))
        });
        let outcome = match replayed {
            Some(outcome) => {
                // The replay test analyses the loop again, once: a loop inside it replays.
                if self.replays.as_ref().is_some_and(|r| !r.again) {
                    self.set_replaying(true);
                    let again = self.loop_outcome(st, s, cond, invariants, body);
                    self.set_replaying(false);
                    let span = self.tree.stmt(s).span;
                    if let Some(r) = &mut self.replays {
                        r.compared += 1;
                        if !again.same(&outcome, self.steps) {
                            r.differing.push(span);
                        }
                    }
                }
                outcome
            }
            None => {
                let outcome = self.loop_outcome(st, s, cond, invariants, body);
                if let Some(entry) = entry {
                    self.loop_memo.push(Memo {
                        stmt: s,
                        entry,
                        outcome: outcome.copy(self.steps),
                    });
                }
                outcome
            }
        };
        self.apply_outcome(st, outcome);
    }

    fn set_replaying(&mut self, again: bool) {
        if let Some(r) = &mut self.replays {
            r.again = again;
        }
    }

    /// Analyses a loop entered with `st` against a stand-in frame for each enclosing loop and
    /// a count of unproven obligations of its own, so that all it changes outside the recording
    /// pass lands in what it returns.
    fn loop_outcome(
        &mut self,
        st: &Octagon,
        s: StmtId,
        cond: ExprId,
        invariants: &[ExprId],
        body: BlockId,
    ) -> LoopOutcome {
        let stand_ins = self
            .loops
            .iter()
            .map(|f| Frame {
                at: f.at,
                ..Frame::default()
            })
            .collect();
        let frames = std::mem::replace(&mut self.loops, stand_ins);
        let outer = std::mem::replace(&mut self.unproven, 0);
        let mut exit = st.copy(self.steps);
        self.analyse_loop(&mut exit, s, cond, invariants, body);
        LoopOutcome {
            exit,
            unproven: std::mem::replace(&mut self.unproven, outer),
            escapes: std::mem::replace(&mut self.loops, frames),
        }
    }

    /// Applies a loop's outcome, just computed or replayed: the state at its exit, the
    /// obligations it left unproven, and the states it sent to each enclosing loop.
    fn apply_outcome(&mut self, st: &mut Octagon, outcome: LoopOutcome) {
        let LoopOutcome {
            exit,
            unproven,
            escapes,
        } = outcome;
        *st = exit;
        self.unproven += unproven;
        for (frame, sent) in self.loops.iter_mut().zip(escapes) {
            frame.breaks.extend(sent.breaks);
            frame.continues.extend(sent.continues);
        }
    }

    /// Houdini over a loop's candidates from the state `st` it is entered with, then the pass
    /// that records, from the head it settles on; `st` becomes the state at the loop's exit.
    fn analyse_loop(
        &mut self,
        st: &mut Octagon,
        s: StmtId,
        cond: ExprId,
        invariants: &[ExprId],
        body: BlockId,
    ) {
        let mut changed = Vec::new();
        self.changed_stmt(s, &mut changed);
        // Candidates come only from the loop's text: the written invariants first, then the
        // condition's conjuncts with the non-strict form of each strict one, then the guards.
        let mut cands = Vec::new();
        let mut axioms = Vec::new();
        // The written clause each conjunct of a written invariant comes from, by its index among
        // the loop's invariants.
        let mut clause_of: Vec<usize> = Vec::new();
        for (j, &i) in invariants.iter().enumerate() {
            if self.outside(i).is_some() {
                axioms.push(i);
            } else {
                self.conjuncts(i, &mut cands);
                clause_of.resize(cands.len(), j);
            }
        }
        let written = cands.len();
        // A written invariant in the Tier-1 fragment, which holds no call, `if` or `match`, is a
        // candidate by its syntax, conjunct by conjunct; one outside it is an axiom above, which
        // `@checked` checks at run time and `@prove` trusts until `mn prove` runs (`route`). The
        // check holds in every build, as the one of `refute_cand` does.
        for c in &cands {
            let (Cand::Expr(e) | Cand::Weak(e)) = *c;
            if let Some(why) = self.not_a_candidate(e) {
                let at = self.tree.stmt(s).span;
                panic!(
                    "internal error: in `{}`, the loop at {}:{} has the written invariant `{}` in the Tier-1 fragment, which is no candidate, since {} (ghost-contracts-and-totality.md, item 2, loop-candidates-by-syntax)",
                    self.syntax.name,
                    at.line,
                    at.col,
                    self.cand_text(*c),
                    why
                );
            }
        }
        let mut from_cond = Vec::new();
        self.conjuncts(cond, &mut from_cond);
        let mut from_guards = Vec::new();
        self.guards(body, &mut from_guards);
        // A conjunct or a guard's condition that is no candidate by its syntax is still
        // evaluated where the program evaluates it, and gives the head no fact.
        let mut refused = Vec::new();
        for found in [&mut from_cond, &mut from_guards] {
            found.retain(|c| {
                let e = match c {
                    Cand::Expr(e) | Cand::Weak(e) => *e,
                };
                match self.not_a_candidate(e) {
                    None => true,
                    Some(why) => {
                        refused.push((self.own_text(e).0, why));
                        false
                    }
                }
            });
        }
        let tree = self.tree;
        let weak: Vec<Cand> = from_cond
            .iter()
            .filter_map(|c| match c {
                Cand::Expr(e) => match tree.expr(*e).kind {
                    ExprKind::Binary {
                        op: BinaryOp::Lt | BinaryOp::Gt,
                        ..
                    } => Some(Cand::Weak(*e)),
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
                    | ExprKind::Match { .. }
                    | ExprKind::Array(_)
                    | ExprKind::Repeat { .. }
                    | ExprKind::If { .. }
                    | ExprKind::Error => None,
                },
                Cand::Weak(_) => None,
            })
            .collect();
        cands.extend(from_cond);
        cands.extend(weak);
        cands.extend(from_guards);

        let was = self.recording;
        self.recording = false;
        let entry_ok: Vec<bool> = cands
            .iter()
            .map(|c| self.refute_cand(st, *c, s).is_none())
            .collect();
        let mut alive = entry_ok.clone();
        let mut back;
        loop {
            let head = self.head(st, &changed, &cands, &alive, &axioms);
            back = self.pass(&head, (s, cond, body), st).0;
            let mut dropped = false;
            for (k, c) in cands.iter().enumerate() {
                if alive[k] && self.refute_cand(&back, *c, s).is_some() {
                    alive[k] = false;
                    dropped = true;
                }
            }
            if !dropped {
                break;
            }
        }
        // The written invariants: true on entry and preserved, or an error.
        let mut failures = Vec::new();
        for k in 0..written {
            let failing = if !entry_ok[k] {
                self.refute_cand(st, cands[k], s).map(|f| (f, true))
            } else if !alive[k] {
                self.refute_cand(&back, cands[k], s).map(|f| (f, false))
            } else {
                None
            };
            failures.push(failing);
        }
        self.recording = was;
        // The lowering checks each written clause once, at the loop's head (`check-identity`), so
        // each is one obligation, proven where each of its conjuncts holds on entry and after a
        // round; each conjunct that fails is reported on its own below.
        // It is reported at its first conjunct, as each conjunct is named on its own below.
        for j in 0..invariants.len() {
            let parts: Vec<usize> = (0..written).filter(|&k| clause_of[k] == j).collect();
            let Some(&first) = parts.first() else {
                continue;
            };
            let proven = parts.iter().all(|&k| failures[k].is_none());
            let n = u16::try_from(j).unwrap_or(u16::MAX);
            let (Cand::Expr(at) | Cand::Weak(at)) = cands[first];
            self.record(
                ObligationKind::Invariant,
                self.span(at),
                proven,
                self.id(Performer::Stmt(s), Role::Invariant(n)),
                |fx| {
                    parts
                        .iter()
                        .flat_map(|&k| fx.invariant_paths(st, &back, cands[k]))
                        .collect()
                },
            );
        }
        for (k, failing) in failures.into_iter().enumerate() {
            let c = cands[k];
            let span = self.span(match c {
                Cand::Expr(e) | Cand::Weak(e) => e,
            });
            let Some((state, on_entry)) = failing else {
                continue;
            };
            let text = self.cand_text(c);
            let (valuation, _) = self.valuation(&state, &[], &[]);
            let (with, without, anchor) = if on_entry {
                (
                    format!("on entry to this loop, which violates `invariant {}`", text),
                    format!("this loop is entered with `invariant {}` false", text),
                    Anchor::Before(s),
                )
            } else {
                (
                    format!(
                        "after a round of this loop's body, which violates `invariant {}`: the body does not preserve it",
                        text
                    ),
                    format!("a round of this loop's body leaves `invariant {}` false", text),
                    Anchor::After(body),
                )
            };
            let message = Fx::cannot_rule_out(&valuation, &with, &without);
            let offer = Offer::Guard(Stated {
                cond: text,
                repeats: Vec::new(),
                reads: Vec::new(),
                when: Moment::Now,
            });
            self.emit(&state, E0506, span, message, offer, anchor);
        }
        let head = self.head(st, &changed, &cands, &alive, &axioms);
        let mut facts = Head {
            span: tree.stmt(s).span,
            kept: Vec::new(),
            dropped: Vec::new(),
            refused,
        };
        for (c, ok) in cands.iter().zip(&alive) {
            let text = self.cand_text(*c);
            if *ok {
                facts.kept.push(text);
            } else {
                facts.dropped.push(text);
            }
        }
        self.heads.push(facts);
        let (_, exit) = self.pass(&head, (s, cond, body), st);
        self.heads.pop();
        *st = exit;
    }

    /// The states a proven written invariant was decided on, for its query: on entry, and
    /// after a round of the body from the head of Houdini's last pass, each with the invariant
    /// evaluated there as it was then. Called by [`Fx::record`], which records nothing meanwhile.
    fn invariant_paths(&mut self, entry: &Octagon, back: &Octagon, c: Cand) -> Vec<Path> {
        [entry, back]
            .into_iter()
            .map(|from| {
                let mut s = from.copy(self.steps);
                let k = self.cand(&mut s, c);
                (s, Goal::Holds(k))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use crate::gate::{apply_fix, Shown};
    use mente_syntax::ItemDecl;

    use super::*;
    use crate::check::Signature;
    use crate::check_source;
    use mente_syntax::diagnostics::Applicability;

    fn module(src: &str) -> String {
        format!("module t\n{}\n", src)
    }

    /// Tier 1's report for each function of the module that has a body.
    fn reports(src: &str) -> Vec<Report> {
        each_function(src, |module, f, callees, text| {
            let prover = crate::asked::Prover {
                callees,
                routing: f.routing,
                ask: Ask::default(),
            };
            let checked = module.check(f.syntax, text, Some(prover));
            checked.proven.map(|(r, _)| r).unwrap_or_default()
        })
    }

    /// `go` on each function of the module that has a body, with its callees and text.
    fn each_function<T>(
        src: &str,
        mut go: impl FnMut(&crate::asked::Module, &Function, &[Option<Callee>], &str) -> T,
    ) -> Vec<T> {
        let text = module(src);
        let m = match mente_syntax::parse_module(&text) {
            Ok(m) => m,
            Err(d) => panic!("{:?}", d),
        };
        let parsed = crate::parse_qualified(&text, &m);
        let parsed_structs = mente_syntax::parse_structs(&text, &m);
        let parsed_enums = mente_syntax::parse_enums(&text, &m);
        let (structs, _) = crate::structs::declare(&m, &parsed_structs, &parsed_enums);
        let routings: Vec<Routing> = m
            .items
            .iter()
            .filter_map(|i| match i {
                ItemDecl::Fn(f) => Some(Routing::of(&f.attrs)),
                ItemDecl::Unit(_)
                | ItemDecl::Struct(_)
                | ItemDecl::BitStruct(_)
                | ItemDecl::Enum(_)
                | ItemDecl::Trait(_)
                | ItemDecl::Example(_) => None,
            })
            .collect();
        let names: Vec<String> = parsed.iter().map(|p| p.name.clone()).collect();
        let signatures: Vec<Option<Signature>> = parsed
            .iter()
            .map(|p| p.syntax.as_ref().map(Signature::of))
            .collect();
        let headers: Vec<Option<Header>> = parsed
            .iter()
            .map(|p| p.syntax.as_ref().map(Header::of))
            .collect();
        let callees: Vec<Option<Callee>> =
            headers.iter().map(|h| h.as_ref().map(Callee::of)).collect();
        let mut out = Vec::new();
        for (p, routing) in parsed.iter().zip(&routings) {
            let Some(syntax) = &p.syntax else {
                continue;
            };
            assert!(p.errors.is_empty(), "{:?}", p.errors);
            let (resolution, errors, _) =
                crate::names::resolve(syntax, &names, &signatures, &structs);
            assert!(errors.is_empty(), "{:?}", errors);
            let (typing, errors, _) =
                crate::check::check(syntax, &resolution, &signatures, &structs, &text);
            assert!(errors.is_empty(), "{:?}", errors);
            let f = Function {
                syntax,
                resolution: &resolution,
                typing: &typing,
                routing: *routing,
                structs: &structs,
            };
            let module = crate::asked::Module::of(&names, &signatures, &structs);
            out.push(go(&module, &f, &callees, &text));
        }
        out
    }

    /// The passes over loop bodies Tier 1 makes in the module's last function.
    fn passes(src: &str) -> usize {
        with_fx(src, |fx, st| {
            let mut st = st.copy(&mut Steps::default());
            fx.body(&mut st);
            fx.passes
        })
    }

    /// [`passes`] while the replay test analyses again each loop met again, and how many it
    /// compared.
    fn passes_replaying(src: &str) -> (usize, usize) {
        with_fx(src, |fx, st| {
            fx.replays = Some(Replays::default());
            let mut st = st.copy(&mut Steps::default());
            fx.body(&mut st);
            (fx.passes, fx.replays.as_ref().map_or(0, |r| r.compared))
        })
    }

    /// `f` on Tier 1's analysis of the module's last function, routed, and its entry state.
    fn with_fx<T>(src: &str, run: impl FnOnce(&mut Fx<'_>, &Octagon) -> T) -> T {
        let text = module(src);
        let m = mente_syntax::parse_module(&text).unwrap();
        let parsed = mente_syntax::parse_bodies(&text, &m);
        let names: Vec<String> = parsed.iter().map(|p| p.name.clone()).collect();
        let signatures: Vec<Option<Signature>> = parsed
            .iter()
            .map(|p| p.syntax.as_ref().map(Signature::of))
            .collect();
        let headers: Vec<Option<Header>> = parsed
            .iter()
            .map(|p| p.syntax.as_ref().map(Header::of))
            .collect();
        let callees: Vec<Option<Callee>> =
            headers.iter().map(|h| h.as_ref().map(Callee::of)).collect();
        let syntax = parsed.last().and_then(|p| p.syntax.as_ref()).unwrap();
        let structs = crate::structs::Structs::default();
        let (resolution, _, _) = crate::names::resolve(syntax, &names, &signatures, &structs);
        let (typing, ..) = crate::check::check(syntax, &resolution, &signatures, &structs, &text);
        let f = Function {
            syntax,
            resolution: &resolution,
            typing: &typing,
            routing: Routing::default(),
            structs: &structs,
        };
        let mut steps = Steps::default();
        let mut fx = Fx::new(&f, &callees, &text, &mut steps);
        fx.route();
        let mut st = fx.start();
        fx.entry(&mut st);
        run(&mut fx, &st)
    }

    #[test]
    fn test_nested_loops_are_analysed_in_time_linear_in_their_nesting() {
        let nested = |depth: usize| {
            format!(
                "pub fn deep(x: i32) -> i32 {{\n{}{}  x\n}}",
                "  while x > 0 {\n".repeat(depth),
                "  }\n".repeat(depth)
            )
        };
        let (ten, twenty, forty) = (
            passes(&nested(10)),
            passes(&nested(20)),
            passes(&nested(40)),
        );
        // Each loop met again in the same state is not analysed again, so doubling the nesting
        // doubles the passes; before, every level doubled them.
        assert!(twenty <= 2 * ten + 4, "{} then {}", ten, twenty);
        assert!(forty <= 2 * twenty + 4, "{} then {}", twenty, forty);
        assert!(forty <= 8 * 40, "{}", forty);
        assert!(ten >= 10, "{}", ten);
        assert!(codes(&nested(40)).is_empty());
        // The replay test analyses each loop met again once more, and the loops inside it
        // replay, so it stays linear too.
        let (replaying, compared) = passes_replaying(&nested(40));
        assert!(compared >= 39, "{}", compared);
        assert!(replaying <= 3 * forty, "{} then {}", forty, replaying);
    }

    /// A function past [`RELATIONAL_LIMIT`](crate::octagon::RELATIONAL_LIMIT) variables is
    /// proven over each variable's bounds alone (Norman's decision, `tier1-variable-cap`): a
    /// relation between two variables proves nothing there, each one's bounds still do, and its
    /// cost no longer grows with the cube of its size.
    #[test]
    fn test_a_function_past_the_variable_limit_is_proven_over_bounds() {
        // Each nested call of `g` takes variables of its own: its argument and its result.
        let with = |calls: usize| {
            format!(
                "pub fn g(v: u8) -> u8 = v\npub fn r(n: u8) -> u8\n  decreases n\n{{\n  if n == 0 {{\n    return 0\n  }}\n  _ = {}1{}\n  r(n - 1)\n}}",
                "g(".repeat(calls),
                ")".repeat(calls)
            )
        };
        // That the argument `n - 1` is below `n` is a relation: an octagon proves the measure
        // smaller, and bounds alone do not.
        assert_eq!(codes(&with(10)), NONE);
        assert_eq!(codes(&with(70)), ["E0507"]);
        // The report says on which side of the limit a function lies.
        assert!(crate::octagon::relational(report(&with(10)).variables));
        assert!(!crate::octagon::relational(report(&with(70)).variables));
        assert_eq!(report(&with(11)).variables, report(&with(10)).variables + 2);
        // Bounds alone still prove what bounds prove.
        assert_eq!(
            codes("pub fn g(v: u8) -> u8 = v\npub fn f(x: u8[0..10]) -> u8 {\n  _ = g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(g(1))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))\n  x + 1\n}"),
            NONE
        );
        // Two hundred nested calls once took seconds; over bounds they take a moment.
        let start = std::time::Instant::now();
        let deep = with(200);
        assert_eq!(codes(&deep), ["E0507"]);
        assert!(
            start.elapsed() < std::time::Duration::from_secs(2),
            "{:?}",
            start.elapsed()
        );
    }

    #[test]
    fn test_a_loop_met_in_another_state_is_analysed_again() {
        // The outer loop's first round assumes `s <= 5`, its second does not: the inner loop is
        // met in two states, and the second must not reuse the first's exit, which would keep
        // `s < 100` and prove the result in range.
        let src = "pub fn f() -> u8[0..100] {\n  var i: u8 = 0\n  var s: u8 = 0\n  while s < 100 and i < 10\n    invariant s <= 5\n  {\n    var j: u8 = 0\n    while j < s {\n      j += 1\n    }\n    s = j + 1\n    i += 1\n  }\n  s\n}";
        assert_eq!(codes(src), ["E0506", "E0502"]);
        // Two loops met in the same state are two loops: the second, which raises `s` past the
        // invariant, must not reuse the first's exit, which leaves the state as it was.
        let siblings = "pub fn f() -> u8 {\n  var i: u8 = 0\n  var s: u8 = 0\n  while i < 10\n    invariant s <= 10\n  {\n    while i < 0 {\n    }\n    while s < 50 {\n      s += 1\n    }\n    i += 1\n  }\n  s\n}";
        assert_eq!(codes(siblings), ["E0506"]);
    }

    /// The report of the module's last function.
    fn report(src: &str) -> Report {
        reports(src).pop().unwrap_or_default()
    }

    fn diagnostics(src: &str) -> Vec<Shown> {
        check_source(&module(src)).err().unwrap_or_default()
    }

    fn codes(src: &str) -> Vec<&'static str> {
        diagnostics(src).iter().map(|d| d.code).collect()
    }

    fn messages(src: &str) -> Vec<String> {
        diagnostics(src)
            .into_iter()
            .map(|d| d.message.clone())
            .collect()
    }

    /// The kind, `must` and `proven` of each obligation of the last function.
    fn obligations(src: &str) -> Vec<(ObligationKind, bool, bool)> {
        report(src)
            .obligations
            .iter()
            .map(|o| (o.kind, !o.kind.may_stay(), o.proven))
            .collect()
    }

    /// The module after the first fix of its first diagnostic.
    fn fixed(src: &str) -> String {
        let text = module(src);
        let d = diagnostics(src);
        assert!(!d.is_empty(), "no diagnostic in {}", text);
        assert_eq!(d[0].fixes[0].applicability, Applicability::Suggestion);
        apply_fix(&text, &d[0].fixes[0]).unwrap()
    }

    /// Applying the first fix of the first diagnostic leaves a module that checks.
    fn repairs(src: &str) -> String {
        let text = fixed(src);
        assert_eq!(check_source(&text).err(), None, "{}", text);
        text
    }

    /// A `guard` at the start of an expression body goes in from the body's own `=`, and one in an
    /// arm keeps the value's parentheses: a comment there may hold an `=` too, and is kept.
    #[test]
    fn test_a_guard_opens_a_body_at_its_equals_sign_and_keeps_its_value_whole() {
        let guard = "guard a + b < 5 else { todo(\"a + b < 5 is false here\") }";
        for (body, after) in [
            ("= a + b", format!("{{\n  {guard}\n  a + b\n}}")),
            ("= (a\n  + b)", format!("{{\n  {guard}\n  (a\n  + b)\n}}")),
            (
                "= // the sum =\n  a + b",
                format!("{{\n  {guard}\n  // the sum =\n  a + b\n}}"),
            ),
            (
                "= // one\n\n  // two\n  (a + b)",
                format!("{{\n  {guard}\n  // one\n  // two\n  (a + b)\n}}"),
            ),
            (
                "= match a {\n  0 => 0\n  _ => (low(a\n    + b))\n}",
                format!(
                    "= match a {{\n  0 => 0\n  _ => {{\n    {guard}\n    (low(a\n    + b))\n  }}\n}}"
                ),
            ),
        ] {
            let head =
                "fn low(x: u8[0..5]) -> u8[0..5] = x\npub fn f(a: u8, b: u8) -> u8[0..5] ";
            assert_eq!(
                fixed(&format!("{head}{body}")),
                module(&format!("{head}{after}")),
                "{}",
                body
            );
        }
    }

    /// A `guard` stands only where every run that passes it reaches the check it states, and
    /// where nothing between them changes what it reads. Elsewhere none is offered, and the
    /// message says why: in each program here the `guard` the checker once offered stops, or
    /// lets go on, a run it should not.
    #[test]
    fn test_no_guard_stands_apart_from_its_check() {
        let decls = "fn low(x: u8[0..5]) -> u8 = x\nfn four(x: u8) -> u8\n  requires x < 5\n= x\nfn bump(mut x: u8) -> u8 {\n  x = 9\n  0\n}\nfn two(a: u8, b: u8) -> u8\n  requires b < 5\n= a\nfn first(a: u8[0..5], b: u8) -> u8 = a / 2 + b / 2\nfn both(a: u8, b: u8) -> u8 = a / 2 + b / 2\n";
        let apart = |only: &str| {
            format!("; it is checked only {}, so a `guard` before it would stop a run that is right, and none is offered", only)
        };
        let early = |who: &str, x: &str| {
            format!("; {} changes `{}` before this check reads it, so a `guard` would read it too early, and none is offered", who, x)
        };
        let leaves = "; the code before it may leave without reaching it, so a `guard` before that would stop a run that is right, and none is offered";
        for (f, why) in [
            // A region of its own: the right side of `and` and `or`, and an `else if`.
            ("pub fn f(c: bool, x: u8) -> bool = c and low(x) == 0", apart("where `c` holds")),
            ("pub fn f(c: bool, x: u8) -> bool = c or four(x) == 0", apart("where `c` does not hold")),
            ("pub fn f(c: bool, x: u8) -> u8 {\n  if c {\n    return 1\n  } else if low(x) == 0 {\n    return 2\n  }\n  3\n}", apart("where `c` does not hold")),
            ("pub fn f(c: bool, d: bool, x: u8) -> u8 {\n  if d and (c and low(x) == 0) {\n    return 1\n  }\n  3\n}", apart("where `c` holds")),
            // A loop's measure is read only where a round runs.
            ("pub fn f(c: bool, x: u8) -> u8 {\n  while c decreases four(x) {\n    break\n  }\n  3\n}", apart("where this loop runs a round")),
            // What runs before the check changes what the `guard` reads.
            ("pub fn f() -> u8 {\n  var x: u8 = 0\n  two(bump(mut x), x)\n}", early("`bump`", "x")),
            ("pub fn f() -> u8 {\n  var x: u8 = 0\n  bump(mut x) + low(x)\n}", early("`bump`", "x")),
            ("pub fn f(q: u8) -> u8 {\n  var x: u8 = 0\n  (if q > 3 {\n    x = q\n    1\n  } else {\n    0\n  }) + low(x)\n}", early("an assignment in it", "x")),
            // What runs before the check may leave: a value lands once every argument is in.
            ("pub fn f(c: bool, x: u8) -> u8 {\n  val y: u8 = first(x, if c {\n    return 1\n  } else {\n    0\n  })\n  y\n}", leaves.to_string()),
            ("pub fn f(c: bool, x: u8) -> u8 {\n  val y: u8 = (if c {\n    return 1\n  } else {\n    0\n  }) + low(x)\n  y\n}", leaves.to_string()),
            // An element lands once the outermost literal around it is in.
            ("pub fn f(c: bool, x: u8) -> u8 {\n  val e: [2][1]u8[0..5] = [[x], if c { return 7 } else { [1] }]\n  e[0][0]\n}", leaves.to_string()),
        ] {
            let d = diagnostics(&format!("{decls}{f}"));
            assert_eq!(d.len(), 1, "{}: {:?}", f, d);
            assert!(d[0].fixes.is_empty(), "{}: {:?}", f, d[0].fixes);
            assert!(d[0].message.ends_with(&why), "{}: {}", f, d[0].message);
        }
        // A `guard` that would repeat an `if` or a `match`, whole or in a part of the value, and
        // one that would repeat literals of no one value.
        let choice = "; a `guard` that repeats an `if` or a `match` tells Tier 1 nothing of this one, so none is offered: bind its value to a `val`, and `guard` that";
        let literals = "; its literals would take the other side's type in a `guard`, so none is offered: bind its value to a `val`, and `guard` that";
        for (value, why) in [
            ("if c { x } else { 9 }", choice),
            ("x + (if c { 1 } else { 2 })", choice),
            ("x + (if c {\n    1\n  } else {\n    2\n  })", choice),
            (
                "x + (match c {\n    true => 1\n    false => 2\n  })",
                choice,
            ),
            ("if c { 1 } else { 9 }", literals),
            ("[1, 9][i]", literals),
            ("9 >> i", literals),
        ] {
            let d = diagnostics(&format!("{decls}pub fn f(c: bool, x: u8[0..99], i: usize[0..2]) -> u8 {{\n  low({value})\n}}"));
            assert_eq!(d.len(), 1, "{}: {:?}", value, d);
            assert!(d[0].fixes.is_empty(), "{}: {:?}", value, d[0].fixes);
            assert!(d[0].message.ends_with(why), "{}: {}", value, d[0].message);
        }
        // A write of another binding, and an operand that comes after the check, change nothing.
        for f in [
            "pub fn f(y: u8) -> u8 {\n  var x: u8 = 0\n  bump(mut x) + low(y)\n}",
            "pub fn f(y: u8) -> u8 {\n  var x: u8 = y\n  low(x) + bump(mut x)\n}",
            "pub fn f(c: bool, x: u8) -> bool = low(x) == 0 and c",
            // A check inside an argument comes before the next argument, which may leave.
            "pub fn f(c: bool, x: u8) -> u8 {\n  val y: u8 = both(low(x), if c {\n    return 1\n  } else {\n    0\n  })\n  y\n}",
            // A statement that shares its line.
            "pub fn f(c: bool, x: u8) -> u8 {\n  if c { return low(x) }\n  3\n}",
        ] {
            repairs(&format!("{decls}{f}"));
        }
    }

    /// A loop's measure is read only where a round runs, so a `guard` that states it goes in
    /// only where the loop, ending there, would keep it true too: a run that ends the loop with
    /// a negative measure is right.
    #[test]
    fn test_a_guard_of_a_measure_stops_no_loop_that_ends() {
        let why = "; a measure is read only where the loop runs a round, and the loop may end where this one is negative or traps, so a `guard` would stop a run that is right, and none is offered";
        for f in [
            // Before a loop that is never entered.
            "pub fn f(n: i8) -> i8 {\n  var i: i8 = 0\n  while i < n and n > -5 decreases n {\n    i += 1\n  }\n  i\n}",
            // At the end of a body whose loop then ends.
            "pub fn f() -> i8 {\n  var i: i8 = 5\n  while i > -1 decreases i - 1 {\n    i -= 2\n  }\n  i\n}",
            // Where the condition itself may leave, which no state the loop ends in shows.
            "pub fn f(n: i8, m: i8) -> i8 {\n  while n < (if m > 3 { return 1 } else { 3 }) decreases n - 3 {\n    return 0\n  }\n  n\n}",
            // Where the loop ends with a measure that would trap at its operator.
            "pub fn f(n: i128) -> i128 {\n  while n < -1 decreases n + 1 {\n    return 0\n  }\n  n\n}",
        ] {
            let d = diagnostics(f);
            assert_eq!(d[0].code, "E0507", "{}: {:?}", f, d);
            assert!(d[0].fixes.is_empty(), "{}: {:?}", f, d[0].fixes);
            assert!(d[0].message.ends_with(why), "{}: {}", f, d[0].message);
        }
        // The same loops with neither get one.
        for f in [
            "pub fn f(n: i8, m: i8) -> i8 {\n  while n < (if m > 3 { 3 } else { 3 }) decreases n - 3 {\n    return 0\n  }\n  n\n}",
            "pub fn f(n: i64) -> i64 {\n  while n < -1 decreases n + 1 {\n    return 0\n  }\n  n\n}",
        ] {
            assert_eq!(diagnostics(f)[0].fixes.len(), 1, "{}", f);
        }
    }

    /// The enum of the tests of `match`: a payload of a refined field.
    const READING: &str =
        "pub enum Reading {\n  Missing\n  Level(n: u8[0..10], m: u16)\n}\nfn next(mut i: u8) -> u8 {\n  i = i / 2 + 1\n  i\n}\n";

    /// A `match`'s integer scrutinee is narrowed into its type ([`match-scrutinee-narrowing`]):
    /// Tier 1 proves it fits, or reports `E0502` with a true valuation and a `guard` that makes
    /// the module check once applied, or `E0508` where it never fits; a place or a call's
    /// result fits by its type, and the arms read the value within the type.
    ///
    /// [`match-scrutinee-narrowing`]: ../../docs/design-review.md#match-scrutinee-narrowing
    #[test]
    fn test_a_scrutinee_is_narrowed_into_its_type() {
        let sum = "pub fn f(x: u8) -> u8 = match x + 1 {\n  0 => 1\n  _ => 2\n}";
        assert_eq!(
            messages(sum),
            ["Tier 1 cannot rule out `x = 255`, where `x + 1` is 256, outside `u8`, the type of what the `match` reads"]
        );
        repairs(sum);
        let neg = "pub fn f(x: u8) -> u8 {\n  val r: u8 = match -x {\n    0 => 1\n    _ => 2\n  }\n  r\n}";
        assert_eq!(
            messages(neg),
            ["Tier 1 cannot rule out `x = 1`, where `-x` is -1, outside `u8`, the type of what the `match` reads"]
        );
        repairs(neg);
        assert_eq!(
            codes("pub fn f(x: u8[1..=255]) -> u8 = match -x {\n  0 => 1\n  _ => 2\n}"),
            ["E0508"]
        );
        for src in [
            "pub fn f(x: u8) -> u8 = match x / 2 {\n  0 => 1\n  _ => 2\n}",
            "pub fn f(x: u8[0..10]) -> u8 = match x + 1 {\n  1 => 1\n  _ => 2\n}",
            "pub fn f(x: u8) -> u8 {\n  guard x < 255 else {\n    return 0\n  }\n  match x + 1 {\n    0 => 1\n    _ => 2\n  }\n}",
            "pub fn f(x: u128, y: i128) -> u8 = match x {\n  0 => match y {\n    0 => 1\n    _ => 2\n  }\n  _ => 3\n}",
            "fn g() -> u8 = 7\npub fn f() -> u8 = match g() {\n  7 => 1\n  _ => 2\n}",
        ] {
            assert!(codes(src).is_empty(), "{}: {:?}", src, messages(src));
        }
        // A signed type's lower bound is negative, and an unsigned type's guard reads 0.
        let low = "pub fn f(a: i8) -> u8 = match a - 1 {\n  0 => 1\n  _ => 2\n}";
        assert_eq!(
            messages(low),
            ["Tier 1 cannot rule out `a = -128`, where `a - 1` is -129, outside `i8`, the type of what the `match` reads"]
        );
        repairs(low);
        assert!(
            diagnostics(neg)[0].fixes[0]
                .message
                .contains("guard -x >= 0 else"),
            "{:?}",
            diagnostics(neg)[0].fixes
        );
        // A value of one 128-bit type is checked at its operator (`core-calculus.md`, item 4),
        // so it lies within its type already: nothing to prove, nothing recorded, and so is an
        // operation with such an operand. One of narrower operands is not checked there, and
        // may leave the type that joins them.
        for src in [
            "pub fn f(x: i128, c: bool) -> u8 = match (if c { x } else { 0 }) {\n  0 => 1\n  _ => 2\n}",
            "pub fn f(x: i128) -> u8 = match x / 3 {\n  0 => 1\n  _ => 2\n}",
            "pub fn f(x: i128) -> u8 = match x - 1 {\n  0 => 1\n  _ => 2\n}",
            "pub fn f(x: u128) -> u8 = match x + 1 {\n  0 => 1\n  _ => 2\n}",
            "pub fn f(x: u128) -> u8 = match -x {\n  0 => 1\n  _ => 2\n}",
            // Operands only a 128-bit type holds, one of them of it: checked there too.
            "pub fn f(x: u16, w: u128) -> u8 = match x - w {\n  0 => 1\n  _ => 2\n}",
            "pub fn f(x: i16, w: i128) -> u8 = match x - w * w {\n  0 => 1\n  _ => 2\n}",
        ] {
            assert!(codes(src).is_empty(), "{}: {:?}", src, messages(src));
            assert!(
                obligations(src).iter().all(|o| o.0 != ObligationKind::Refinement),
                "{}",
                src
            );
        }
        assert_eq!(
            codes("pub fn f(b: u64, a: i8[0..5]) -> u8 = match b * b + a {\n  0 => 1\n  _ => 2\n}"),
            ["E0502"]
        );
        // A literal alone is an `i64`: one beyond it never fits.
        assert_eq!(
            codes("pub fn f() -> u8 = match 9223372036854775808 {\n  _ => 1\n}"),
            ["E0508"]
        );
        // A scrutinee Tier 1 proves fits, or a place, records no refinement to prove.
        for src in [
            "pub fn f(x: u8) -> u8 = match x / 2 {\n  0 => 1\n  _ => 2\n}",
            "pub fn f(x: u128) -> u8 = match x {\n  0 => 1\n  _ => 2\n}",
        ] {
            assert!(
                !obligations(src)
                    .iter()
                    .any(|o| o.0 == ObligationKind::Refinement),
                "{}: {:?}",
                src,
                obligations(src)
            );
        }
        // A name, an element or a call's result already lies within its type, where it was
        // stored or returned (`core-calculus.md`, item 4): nothing is proven at the `match`, so
        // no check is recorded there, and `mn view --checks` lists none. The element's index is
        // checked, as anywhere.
        for (src, kinds) in [
            (
                "pub fn f(x: u8) -> bool = match x {\n  0 => true\n  _ => false\n}",
                vec![],
            ),
            (
                "fn g() -> u8 = 7\npub fn f() -> bool = match g() {\n  7 => true\n  _ => false\n}",
                vec![],
            ),
            (
                "pub fn f(xs: [2]u8, i: u8[0..2]) -> bool = match xs[i] {\n  7 => true\n  _ => false\n}",
                vec![ObligationKind::Index],
            ),
        ] {
            assert_eq!(
                obligations(src).iter().map(|o| o.0).collect::<Vec<_>>(),
                kinds,
                "{}",
                src
            );
        }
        // Past the narrowing, an arm reads the value within the type, at either end, so only the
        // scrutinee is reported.
        for src in [
            "pub fn f(x: u8) -> u8[1..=255] = match x + 1 {\n  0 => 1\n  _ => x + 1\n}",
            "pub fn f(x: u8) -> u8[0..=254] = match x - 1 {\n  _ => x - 1\n}",
        ] {
            assert_eq!(codes(src), ["E0502"], "{}: {:?}", src, messages(src));
        }
        // Past the narrowing the value lies within the type: here `x + 1` is 1 to 255, so the
        // arm `_` gives a value of `u8[1..=255]`.
        let within = "pub fn f(x: u8) -> u8[1..=255] {\n  guard x < 255 else {\n    return 1\n  }\n  match x + 1 {\n    0 => 1\n    _ => x + 1\n  }\n}";
        assert!(codes(within).is_empty(), "{:?}", messages(within));
    }

    /// A `match` is control flow, its arms joined: a literal arm gives a scrutinee Tier 1
    /// follows its value; `_` the range the literals before it leave at either end; `true` and
    /// `false` decide a condition; and a payload's binding takes its field's refinement.
    #[test]
    fn test_match_arms_narrow_the_state() {
        let with = |f: &str| format!("{}{}", READING, f);
        // `_` leaves out the literals before it at each end of the range on its own, an end
        // beyond the octagon's reach included; and an arm no value reaches proves anything.
        for src in [
            "pub fn f(x: u128) -> u128[1..=340282366920938463463374607431768211455] = match x {\n  0 => 1\n  _ => x\n}",
            "fn take(x: i128) -> i128\n  requires x < 5\n= x\npub fn f(a: i128) -> i128 {\n  guard a <= 5 else {\n    return 0\n  }\n  match a {\n    5 => 0\n    _ => take(a)\n  }\n}",
            "pub fn f(x: u8) -> u8[0..5] {\n  guard x == 5 else {\n    return 0\n  }\n  match x {\n    5 => 1\n    _ => x\n  }\n}",
        ] {
            assert!(codes(src).is_empty(), "{}: {:?}", src, messages(src));
        }
        // An integer `match`'s value keeps its relation to each arm's; any other value is the
        // join of the arms' values.
        for src in [
            "pub fn f(x: u8, c: bool) -> u8[0..1] {\n  val k: u8 = match c {\n    true => x\n    false => x\n  }\n  x - k\n}",
            "pub fn f(c: bool) -> [2]u8[0..10] = match c {\n  true => [1, 2]\n  false => [3, 4]\n}",
        ] {
            assert!(codes(src).is_empty(), "{}: {:?}", src, messages(src));
        }
        for src in [
            "pub fn f(x: u8) -> u8[0..1] = match x {\n  0 => x\n  _ => 0\n}",
            "pub fn f(n: u8) -> u8[1..=255] = match n {\n  0 => 1\n  _ => n\n}",
            "pub fn f(n: i8) -> i8[-126..=125] = match n {\n  -128 => 0\n  -127 => 0\n  127 => 0\n  126 => 0\n  _ => n\n}",
            "pub fn f(x: u8) -> u8[0..10] = match x < 10 {\n  true => x\n  false => 0\n}",
            "pub fn f(r: Reading) -> u8[0..10] = match r {\n  Reading.Level(n: n, m: _) => n\n  Reading.Missing => 0\n}",
            "pub fn f(p: Reading, x: u8) -> u8[0..20] {\n  var y: u8 = 0\n  match p {\n    Reading.Level(n: n, m: _) => {\n      y = n + n\n    }\n    Reading.Missing => {}\n  }\n  y\n}",
            "pub fn f(x: u128) -> u128[0..=1] = match x {\n  340282366920938463463374607431768211455 => 0\n  _ => if x < 2 { x } else { 1 }\n}",
        ] {
            assert_eq!(codes(&with(src)), NONE, "{}", src);
        }
        // Without the fact the arm needs, each is an error.
        for src in [
            "pub fn f(x: u8) -> u8[0..1] = match x {\n  1 => x\n  _ => 0\n}",
            "pub fn f(n: u8) -> u8[1..=255] = match n {\n  1 => 1\n  _ => n\n}",
            "pub fn f(x: u8) -> u8[0..10] = match x < 11 {\n  true => x\n  false => 0\n}",
            "pub fn f(r: Reading) -> u8[0..5] = match r {\n  Reading.Level(n: n, m: _) => n\n  Reading.Missing => 0\n}",
            "pub fn f(x: u8) -> Reading = Reading.Level(n: x, m: 0)",
        ] {
            assert_eq!(codes(&with(src)), ["E0502"], "{}", src);
        }
        // A narrowing into a payload's field that always traps is an error too.
        assert_eq!(
            codes(&with("pub fn f() -> Reading = Reading.Level(n: 300, m: 0)")),
            ["E0508"]
        );
        // A `match` is a value as an `if` is: one that flows into a refined type is proven as a
        // whole, and offers no guard, since Tier 1 does not follow it.
        let src = with(
            "pub fn f(r: Reading) -> u8[0..5] = match r {\n  Reading.Level(n: n, m: _) => n\n  Reading.Missing => 0\n}",
        );
        assert!(diagnostics(&src)[0].fixes.is_empty());
        // An obligation inside an arm names the arm's binding in its valuation; its guard goes
        // inside the arm, made a block where it was an expression, and the module then checks.
        let src = with(
            "fn take(k: u8) -> u8\n  requires k < 5\n= k\npub fn f(r: Reading) -> u8 = match r {\n  Reading.Level(n: n, m: _) => take(n)\n  Reading.Missing => 0\n}",
        );
        assert_eq!(codes(&src), ["E0504"]);
        assert!(messages(&src)[0].contains("n = 5"), "{:?}", messages(&src));
        let repaired = repairs(&src);
        assert!(
            repaired.contains("Reading.Level(n: n, m: _) => {\n    guard n < 5 else { todo(\"n < 5 is false here\") }\n    take(n)\n  }"),
            "{}",
            repaired
        );
        let repaired = repairs(&with(
            "pub fn f(x: u8) -> Reading = match x {\n  0 => Reading.Missing\n  _ => Reading.Level(n: x, m: 1)\n}",
        ));
        assert!(repaired.contains("guard x < 10"), "{}", repaired);
        let repaired = repairs(&with(
            "pub fn f(r: Reading) -> u8[0..5] {\n  match r {\n    Reading.Level(n: n, m: _) => {\n      val k: u8[0..5] = n\n      k\n    }\n    Reading.Missing => 0\n  }\n}",
        ));
        assert!(repaired.contains("      guard n < 5"), "{}", repaired);
    }

    /// A `mut` call in a scrutinee, in an arm, and in a `match` at the top of a loop's body
    /// changes the binding it is passed: what Tier 1 knew of it before holds no longer, and a
    /// loop forgets at its head what any of them changes.
    #[test]
    fn test_a_match_changes_what_its_mut_calls_pass() {
        let with = |f: &str| format!("{}{}", READING, f);
        for src in [
            // The scrutinee changes `j` before any arm runs.
            "pub fn f() -> u8[0..1] {\n  var j: u8 = 0\n  val k = match next(mut j) {\n    0 => 0\n    _ => j\n  }\n  k\n}",
            // An arm changes `j`, and the join keeps both states.
            "pub fn f(c: bool) -> u8[0..1] {\n  var j: u8 = 0\n  val k = match c {\n    true => next(mut j)\n    false => 0\n  }\n  j + k * 0\n}",
            // A `match` at the top of a loop's body changes `i` in every round.
            "pub fn f() -> u8[0..1] {\n  var i: u8 = 0\n  var r: u8 = 0\n  while true {\n    val go = match next(mut i) {\n      1 => r < 3\n      _ => false\n    }\n    guard go else {\n      break\n    }\n    r += 1\n  }\n  i\n}",
            // A `match` statement in a loop's body binds afresh at every round.
            "pub fn f(rs: [3]Reading) -> u8[0..1] {\n  var i: usize = 0\n  var last: u8 = 0\n  while i < 3 {\n    match rs[i] {\n      Reading.Level(n: n, m: _) => {\n        last = n\n      }\n      Reading.Missing => {}\n    }\n    i += 1\n  }\n  last\n}",
        ] {
            assert_eq!(codes(&with(src)), ["E0502"], "{}", src);
        }
        // What the arms give is joined, whatever the call changed.
        assert_eq!(
            codes(&with(
                "pub fn f() -> u8[1..=2] {\n  var j: u8 = 0\n  val k = match next(mut j) {\n    0 => 1\n    _ => 2\n  }\n  k\n}"
            )),
            NONE
        );
    }

    use ObligationKind::*;

    const NONE: [&str; 0] = [];

    #[test]
    fn test_a_refined_value_must_be_proven_where_it_enters() {
        // A binding's initializer, an assignment, an element store, a returned value, an
        // expression body, an argument, an element of an array literal, a compound assignment.
        let cases = [
            (
                "pub fn f(x: u8) -> u8 {\n  val y: u8[0..10] = x\n  y\n}",
                "x < 10",
            ),
            (
                "pub fn f(x: u8) -> u8 {\n  var y: u8[0..10] = 0\n  y = x\n  y\n}",
                "x < 10",
            ),
            (
                "pub fn f(x: u8) -> [2]u8 {\n  var xs: [2]u8[0..5] = [0, 0]\n  xs[1] = x\n  xs\n}",
                "x < 5",
            ),
            ("pub fn f(x: u8) -> u8[0..10] {\n  return x\n}", "x < 10"),
            ("pub fn f(x: u8) -> u8[0..10] = x", "x < 10"),
            (
                "pub fn g(i: u8[2..=9]) -> u8 = i\npub fn f(x: u8) -> u8 = g(x)",
                "x >= 2 and x <= 9",
            ),
            ("pub fn f(x: u8) -> [2]u8[0..5] = [x, 0]", "x < 5"),
            ("pub fn f(x: u8) -> [2]u8[0..5] = [x; 2]", "x < 5"),
            (
                "pub fn f(x: u8) -> u8 {\n  var y: u8[0..10] = 0\n  y += x\n  y\n}",
                "y + x < 10",
            ),
            (
                "pub fn f(x: u8) -> u8 {\n  var y: u8[0..10] = 5\n  y -= x - 1\n  y\n}",
                "y - (x - 1) >= 0",
            ),
        ];
        for (src, guard) in cases {
            let d = diagnostics(src);
            assert_eq!(d.len(), 1, "{}: {:?}", src, d);
            assert_eq!(d[0].code, "E0502", "{}", src);
            assert!(
                d[0].fixes[0]
                    .message
                    .contains(&format!("guard {} else", guard)),
                "{}: {}",
                src,
                d[0].fixes[0].message
            );
            assert!(report(src)
                .obligations
                .iter()
                .any(|o| (o.kind, !o.kind.may_stay(), o.proven) == (Refinement, true, false)));
        }
        // Their near misses: a fact from a guard, a refined parameter, a literal, a condition.
        for src in [
            "pub fn f(x: u8) -> u8 {\n  guard x < 10 else {\n    return 0\n  }\n  val y: u8[0..10] = x\n  y\n}",
            "pub fn f(x: u8[0..10]) -> u8[0..=9] = x",
            "pub fn f() -> [2]u8[0..5] = [4, 0]",
            "pub fn f(x: u8) -> u8[0..10] = if x < 10 { x } else { 9 }",
            "pub fn g(i: u8[2..=9]) -> u8 = i\npub fn f(x: u8[3..5]) -> u8 = g(x)",
            "pub fn f(n: usize, i: usize[0..n]) -> usize[0..n] = i",
            "pub fn f(xs: [3]u8, i: usize[0..xs.len]) -> usize[0..=2] = i",
            "pub fn f(x: i8[-3..=-1]) -> i8[-3..0] = x",
            "pub fn g(n: usize, i: usize[0..n]) -> usize = i\npub fn f(k: usize[1..5]) -> usize = g(5, k)",
            "pub fn g(xs: [4]u8, i: usize[0..xs.len]) -> u8 = xs[i]\npub fn f(ys: [4]u8) -> u8 = g(ys, 3)",
        ] {
            assert_eq!(codes(src), NONE, "{}", src);
            assert!(
                report(src)
                    .obligations
                    .iter()
                    .filter(|o| !o.kind.may_stay())
                    .all(|o| o.proven),
                "{}",
                src
            );
        }
        // A bound that names an argument takes the argument's text in the guard.
        let named = "pub fn g(n: usize, i: usize[0..n]) -> usize = i\npub fn f(k: usize, m: usize) -> usize = g(m + 1, k)";
        assert!(diagnostics(named)[0].fixes[0]
            .message
            .contains("guard k < m + 1 else"));
        let len = "pub fn g(xs: [4]u8, i: usize[0..xs.len]) -> u8 = xs[i]\npub fn f(ys: [4]u8, k: usize) -> u8 = g(ys, k)";
        assert!(diagnostics(len)[0].fixes[0]
            .message
            .contains("guard k < 4 else"));
    }

    /// A refinement whose bound lies beyond the octagon's reach, at a 128-bit type's limit, is
    /// checked exactly: every value Tier 1 bounds within it is proven, `0` and a literal at the
    /// bound included, and so is a value carrying the same refinement or narrowed by a `guard`;
    /// one it cannot bound draws `E0502` with the exact value it cannot rule out, and the guard
    /// that proves it.
    #[test]
    fn test_refinements_at_a_128_bit_limit_are_checked_exactly() {
        let u = "340282366920938463463374607431768211455";
        let take = format!("pub fn take(x: u128[0..{}]) -> u128 = x\n", u);
        let with = |f: &str| format!("{}{}", take, f);
        for f in [
            "pub fn f() -> u128 = take(0)".to_string(),
            "pub fn f(y: u64) -> u128 = take(y)".to_string(),
            "pub fn f() -> u128 = take(340282366920938463463374607431768211454)".to_string(),
            format!("pub fn f(y: u128[0..{}]) -> u128 = take(y)", u),
            format!("pub fn f(y: u128[0..{}]) -> u128[0..{}] = y", u, u),
            format!(
                "pub fn f(y: u128) -> u128 {{\n  guard y < {} else {{\n    return 0\n  }}\n  take(y)\n}}",
                u
            ),
            format!(
                "pub fn f(y: u128) -> u128 {{\n  guard {} > y else {{\n    return 0\n  }}\n  take(y + 0)\n}}",
                u
            ),
        ] {
            assert_eq!(codes(&with(&f)), NONE, "{}", f);
        }
        let d = diagnostics(&with("pub fn f(y: u128) -> u128 = take(y)"));
        assert_eq!(d.len(), 1);
        assert_eq!(
            d[0].message,
            format!(
                "Tier 1 cannot rule out that `y` is {}, outside `u128[0..{}]`, the type of parameter `x` of `take`",
                u, u
            )
        );
        // Its guard is one Tier 1 can use: applied, the function checks.
        let src = format!("module m\n{}", with("pub fn f(y: u128) -> u128 = take(y)"));
        let fixed = crate::gate::apply_fix(&src, &d[0].fixes[0]).unwrap();
        assert!(
            fixed.contains(&format!("guard y < {} else", u)),
            "{}",
            fixed
        );
        assert!(crate::check_source(&fixed).is_ok(), "{}", fixed);
        assert_eq!(
            messages(&with(&format!("pub fn f() -> u128 = take({})", u))),
            [format!(
                "Tier 1 cannot rule out that `{}` is {}, outside `u128[0..{}]`, the type of parameter `x` of `take`",
                u, u, u
            )]
        );
        // A binding of its own refinement names its value, and a sum names the nearest
        // value past the bound.
        let r = format!("pub fn f(y: u128) -> u128[0..{}] = y", u);
        assert_eq!(
            messages(&r),
            [format!(
                "Tier 1 cannot rule out `y = {}`, outside `u128[0..{}]`, the type of the result of `f`",
                u, u
            )]
        );
        // A value of two terms entering a refinement directly, a result here, is bounded by
        // its interval: a sum of two `i8`s lies within both far bounds, a sum of two `u128`s
        // may pass the upper one, and a negated sum the lower one.
        let both = "i128[-170141183460469231731687303715884105727..=170141183460469231731687303715884105726]";
        assert_eq!(
            codes(&format!("pub fn f(y: i8, z: i8) -> {} = y + z", both)),
            NONE
        );
        assert_eq!(
            codes(&format!(
                "pub fn f(y: u128, z: u128) -> u128[0..{}] = y + z",
                u
            )),
            ["E0502"]
        );
        assert_eq!(
            codes("pub fn f(y: u128, z: u128) -> i128[-170141183460469231731687303715884105727..=0] = -y - z"),
            ["E0502"]
        );
        assert_eq!(
            messages("pub fn f(y: u128, z: u128) -> i128[-170141183460469231731687303715884105727..=0] = -y - z"),
            ["Tier 1 cannot rule out that `-y - z` is -170141183460469231731687303715884105728, outside `i128[-170141183460469231731687303715884105727..=0]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        // A negative literal in a guard is exact too.
        assert_eq!(
            codes("pub fn take(x: i128[-170141183460469231731687303715884105727..=0]) -> i128 = x\npub fn f(y: i128) -> i128 {\n  guard y >= -170141183460469231731687303715884105727 and y <= 0 else {\n    return 0\n  }\n  take(y)\n}"),
            NONE
        );
        // So is a negated term compared with one.
        assert_eq!(
            codes("pub fn take(x: i128[-170141183460469231731687303715884105727..=0]) -> i128 = x\npub fn f(y: i128) -> i128 {\n  guard -y <= 170141183460469231731687303715884105727 and y <= 0 else {\n    return 0\n  }\n  take(y)\n}"),
            NONE
        );
        // A guard's equality with a far constant bounds its binding both ways, and a guard on
        // two terms that no value passes leaves what follows unreachable.
        let upper = format!("pub fn take(x: u128[0..{}]) -> u128 = x\n", u);
        assert_eq!(
            codes(&format!(
                "{}pub fn f(y: u128) -> u128 {{\n  guard y == 340282366920938463463374607431768211454 else {{\n    return 0\n  }}\n  take(y)\n}}",
                upper
            )),
            NONE
        );
        assert_eq!(
            codes("pub fn f(y: u8, z: u8) -> u8[0..1] {\n  guard y + z - 600 <= -170141183460469231731687303715884105727_i128 else {\n    return 0\n  }\n  y\n}"),
            NONE
        );
        assert_eq!(
            codes("pub fn f(y: u8, z: u8) -> u8[0..1] {\n  guard y + z - 600 < -170141183460469231731687303715884105727_i128 else {\n    return 0\n  }\n  y\n}"),
            NONE
        );
        // The i128 limits: its smallest value and one below its largest.
        let lo = "-170141183460469231731687303715884105728";
        let hi = "170141183460469231731687303715884105726";
        let take = format!("pub fn take(x: i128[{}..={}]) -> i128 = x\n", lo, hi);
        let with = |f: &str| format!("{}{}", take, f);
        for f in [
            "pub fn f() -> i128 = take(0)".to_string(),
            format!("pub fn f() -> i128 = take({})", lo),
            format!("pub fn f() -> i128 = take({})", hi),
            "pub fn f(y: i64) -> i128 = take(y)".to_string(),
            format!(
                "pub fn f(y: i128) -> i128 {{\n  guard y <= {} else {{\n    return 0\n  }}\n  take(y)\n}}",
                hi
            ),
        ] {
            assert_eq!(codes(&with(&f)), NONE, "{}", f);
        }
        assert_eq!(
            messages(&with("pub fn f(y: i128) -> i128 = take(y)")),
            [format!(
                "Tier 1 cannot rule out that `y` is 170141183460469231731687303715884105727, outside `i128[{}..={}]`, the type of parameter `x` of `take`",
                lo, hi
            )]
        );
        // A lower bound beyond reach: values below it are named exactly too.
        let take =
            "pub fn take(x: i128[-170141183460469231731687303715884105727..=0]) -> i128 = x\n";
        assert_eq!(
            messages(&format!("{}pub fn f(y: i128) -> i128 = take(y)", take)),
            ["Tier 1 cannot rule out that `y` is -170141183460469231731687303715884105728, outside `i128[-170141183460469231731687303715884105727..=0]`, the type of parameter `x` of `take`"]
        );
        // The value named is the nearest one outside the bound that the state allows, which a
        // guard may put past the bound's own nearest, on either side.
        assert_eq!(
            messages("pub fn take(x: u128[0..340282366920938463463374607431768211400]) -> u128 = x\npub fn f(y: u128) -> u128 {\n  guard y > 340282366920938463463374607431768211450 else {\n    return 0\n  }\n  take(y)\n}"),
            ["Tier 1 cannot rule out that `y` is 340282366920938463463374607431768211451, outside `u128[0..340282366920938463463374607431768211400]`, the type of parameter `x` of `take`"]
        );
        assert_eq!(
            messages("pub fn take(x: i128[-170141183460469231731687303715884105000..=0]) -> i128 = x\npub fn f(y: i128) -> i128 {\n  guard y < -170141183460469231731687303715884105700 else {\n    return 0\n  }\n  take(y)\n}"),
            ["Tier 1 cannot rule out that `y` is -170141183460469231731687303715884105701, outside `i128[-170141183460469231731687303715884105000..=0]`, the type of parameter `x` of `take`"]
        );
        // So it is for a sum, of the bounds its terms give it.
        assert_eq!(
            messages("pub fn f(y: u64, z: u64) -> i128[100000000000000000000000000000000000000..=170141183460469231731687303715884105727] = y + z"),
            ["Tier 1 cannot rule out that `y + z` is 36893488147419103230, outside `i128[100000000000000000000000000000000000000..=170141183460469231731687303715884105727]`, the type of the result of `f`"]
        );
        // An inclusive bound at a 128-bit type's end holds every value of the type: a value
        // nothing narrows is proven, at either end of a refinement, a sum of two too.
        let full = format!("pub fn take(x: u128[0..={}]) -> u128 = x\n", u);
        for f in [
            "pub fn f(y: u128) -> u128 = take(y)".to_string(),
            format!("pub fn f(y: u128[1..={}]) -> u128[1..={}] = y", u, u),
            format!("pub fn f(y: u128[{}..={}]) -> u128[{}..={}] = y", u, u, u, u),
            format!("pub fn f(y: u128, z: u128) -> u128[0..={}] = y + z", u),
            format!(
                "pub fn f(y: u128) -> u128 {{\n  guard y <= {} else {{\n    return 0\n  }}\n  take(y)\n}}",
                u
            ),
            format!("pub fn f(y: i128) -> i128[{}..=170141183460469231731687303715884105727] = y", lo),
        ] {
            assert_eq!(codes(&format!("{}{}", full, f)), NONE, "{}", f);
        }
        // A valuation names a value beyond the octagon's reach exactly, within every bound Tier 1
        // holds: above `i128::MAX`, below `-BIG`, and from a guard.
        assert_eq!(
            messages(&format!("pub fn f(x: u128[300000000000000000000000000000000000000..{}], y: u8) -> u8[0..1] = y", u)),
            ["Tier 1 cannot rule out `x = 300000000000000000000000000000000000000, y = 1`, outside `u8[0..1]`, the type of the result of `f`"]
        );
        assert_eq!(
            messages(&format!("pub fn f(x: i128[{}..=-100000000000000000000000000000000000000], y: u8) -> u8[0..1] = y", lo)),
            ["Tier 1 cannot rule out `x = -100000000000000000000000000000000000000, y = 1`, outside `u8[0..1]`, the type of the result of `f`"]
        );
        assert_eq!(
            messages("pub fn f(x: u128, y: u8) -> u8[0..1] {\n  guard x > 300000000000000000000000000000000000000 else {\n    return 0\n  }\n  y\n}"),
            ["Tier 1 cannot rule out `x = 300000000000000000000000000000000000001, y = 1`, outside `u8[0..1]`, the type of the result of `f`"]
        );
        assert_eq!(
            messages("pub fn f(x: u8) -> u8[1..2] = x / 42535295865117307932921825928971026432"),
            ["Tier 1 cannot rule out that `x / 42535295865117307932921825928971026432` is 0, outside `u8[1..2]`, the type of the result of `f`"]
        );
    }

    #[test]
    fn test_a_failed_refinement_names_a_valuation_and_a_guard() {
        let src = "pub fn next(x: u8) -> u8[1..=255] {\n  return x + 1\n}";
        let d = &diagnostics(src)[0];
        assert_eq!(
            d.message,
            "Tier 1 cannot rule out `x = 255`, where `x + 1` is 256, outside `u8[1..=255]`, the type of the result of `next`"
        );
        assert_eq!((d.primary.line, d.primary.col), (3, 10));
        assert_eq!(
            d.fixes[0].message,
            "insert `guard x + 1 <= 255 else { todo(\"x + 1 <= 255 is false here\") }`"
        );
        assert_eq!(d.fixes[0].applicability, Applicability::Suggestion);
        let edit = &d.fixes[0].edits[0];
        assert_eq!((edit.span.line, edit.span.col), (3, 1));
        assert_eq!(edit.span.start, edit.span.end);
        let text = repairs(src);
        assert!(
            text.contains("{\n  guard x + 1 <= 255 else { todo(\"x + 1 <= 255 is false here\") }\n  return x + 1\n}"),
            "{}",
            text
        );
        // A value named alone needs no `where`; one Tier 1 does not follow exactly gets no
        // valuation of the bindings, only a value it cannot rule out.
        assert_eq!(
            messages("pub fn f(x: u8) -> u8[0..10] = x"),
            ["Tier 1 cannot rule out `x = 10`, outside `u8[0..10]`, the type of the result of `f`"]
        );
        assert_eq!(
            messages("pub fn f(a: u8, b: u8) -> u16[0..100] = a * b"),
            ["Tier 1 cannot rule out that `a * b` is 100, outside `u16[0..100]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        assert_eq!(
            messages("pub fn f(x: i8) -> i8[-5..5] = x"),
            ["Tier 1 cannot rule out `x = -6`, outside `i8[-5..5]`, the type of the result of `f`"]
        );
        assert_eq!(
            messages("pub fn f() -> u8[1..5] = 0"),
            ["Tier 1 cannot rule out that `0` is 0, outside `u8[1..5]`, the type of the result of `f`"]
        );
        // Both sides failing put both in the guard.
        assert_eq!(
            diagnostics("pub fn f(x: i8) -> i8[-5..5] = x")[0].fixes[0].message,
            "insert `guard x >= -5 and x < 5 else { todo(\"x >= -5 and x < 5 is false here\") }`"
        );
        // A bound outside the value's type states the place's type, not the smallest that holds it.
        assert_eq!(
            diagnostics("pub fn f(x: u8) -> i64[300..1000] = x")[0].fixes[0].message,
            "insert `guard x >= 300_i64 else { todo(\"x >= 300_i64 is false here\") }`"
        );
        // A `guard` that repeats an `if` would give its value a variable of its own, and tell
        // Tier 1 nothing of the one it checks, so none is offered; the message says how to write
        // one that works, and that one checks.
        let d = &diagnostics("pub fn f(x: u8, c: bool) -> u8[0..5] = if c { x } else { 4 }")[0];
        assert!(d.fixes.is_empty(), "{:?}", d.fixes);
        assert!(d
            .message
            .ends_with("so none is offered: bind its value to a `val`, and `guard` that"));
        assert_eq!(
            codes("pub fn f(x: u8, c: bool) -> u8[0..5] {\n  val v = if c { x } else { 4 }\n  guard v < 5 else { todo(\"v\") }\n  v\n}"),
            NONE
        );
        assert_eq!(
            codes("pub fn f(x: u8, c: bool) -> u8[0..5] {\n  guard (if c { x } else { 4 }) < 5 else { todo(\"v\") }\n  if c { x } else { 4 }\n}"),
            ["E0502"]
        );
        // Nor does one that repeats a value Tier 1 has no relation for: the gate withholds it, and
        // the message says how to write one that works.
        for value in ["x & y", "x * y", "x / (y + 1)", "[x, y][y % 2]"] {
            let head = "pub fn f(x: u8, y: u8) -> u8[0..5]";
            let d = &diagnostics(&format!("{head} = {value}"))[0];
            assert!(d.fixes.is_empty(), "{:?}", d.fixes);
            assert!(d.message.ends_with(crate::asked::BIND_IT), "{}", d.message);
            let bound =
                format!("{head} {{\n  val v = {value}\n  guard v < 5 else {{ return 0 }}\n  v\n}}");
            assert_eq!(codes(&bound), NONE, "{}", bound);
        }
    }

    #[test]
    fn test_requires_are_proven_at_calls_and_ensures_assumed() {
        let pick = "pub fn pick(lo: usize[0..64], hi: usize[0..=64]) -> usize[0..=64]\n  requires lo < hi\n  ensures lo <= result and result < hi\n{\n  return lo\n}\n";
        assert!(reports(pick).iter().all(|r| r.diagnostics.is_empty()));
        // The callee's `ensures` proves the index in bounds; its body is never read.
        let use_it = format!("{}pub fn use_it(a: [64]i32, n: usize[0..=64]) -> i32 {{\n  guard n > 0 else {{\n    return 0\n  }}\n  val k: usize = pick(0, n)\n  return a[k]\n}}", pick);
        assert_eq!(
            obligations(&use_it),
            [
                (Range, false, true),
                (Range, false, true),
                (Range, false, true),
                (Refinement, true, true),
                (Refinement, true, true),
                (Requires, true, true),
                (Range, false, true),
                (Index, false, true),
                (Range, false, true),
            ]
        );
        let bad = format!("{}pub fn bad(n: usize[0..=64]) -> usize = pick(0, n)", pick);
        let d = &diagnostics(&bad)[0];
        assert_eq!(d.code, "E0504");
        assert_eq!(
            d.message,
            "Tier 1 cannot rule out `n = 0`, which violates `requires lo < hi` of `pick` at this call"
        );
        assert_eq!(
            d.fixes[0].message,
            "insert `guard 0 < n else { todo(\"0 < n is false here\") }`"
        );
        repairs(&bad);
        // With no binding in scope, the valuation names the callee's parameters.
        let nothing = format!("{}pub fn nothing() -> usize = pick(5, 5)", pick);
        assert_eq!(
            messages(&nothing),
            ["Tier 1 cannot rule out `lo = 5, hi = 5`, which violates `requires lo < hi` of `pick` at this call"]
        );
        let empty = "pub fn never()\n  requires 1 > 2\n{\n}\npub fn f() {\n  never()\n}";
        assert_eq!(
            messages(empty),
            ["Tier 1 cannot rule out that this call violates `requires 1 > 2` of `never`"]
        );
        // An argument is substituted with parentheses where it needs them.
        let sub = "pub fn g(a: i32, b: i32)\n  requires a - b > 0\n{\n}\npub fn f(x: i32, y: i32) {\n  g(x, y - 1)\n}";
        assert_eq!(
            diagnostics(sub)[0].fixes[0].message,
            "insert `guard x - (y - 1) > 0 else { todo(\"x - (y - 1) > 0 is false here\") }`"
        );
        // A result refinement that names a parameter is a fact about the call.
        let named = "pub fn below(n: usize) -> usize[0..n] = todo(\"later\")\npub fn f(xs: [8]u8) -> u8 = xs[below(8)]";
        assert!(report(named).obligations.iter().all(|o| o.proven));
    }

    #[test]
    fn test_ensures_are_proven_at_every_return() {
        let inc = "pub fn inc(x: u8) -> u8\n  ensures result > x\n{\n  if x == 9 {\n    return x\n  }\n  x + 1\n}";
        let d = diagnostics(inc);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].code, "E0505");
        assert_eq!(
            d[0].message,
            "Tier 1 cannot rule out `x = 9, result = 9`, which violates `ensures result > x` of `inc` at this return"
        );
        assert_eq!(d[0].primary.line, 6);
        assert_eq!(
            d[0].fixes[0].message,
            "insert `guard x > x else { todo(\"x > x is false here\") }`"
        );
        assert_eq!(
            obligations(inc),
            [
                (Range, false, true),
                (Ensures, true, false),
                (Range, false, false),
                (Ensures, true, true)
            ]
        );
        // The end of the body and an expression body are returns too.
        let tail = "pub fn f(x: u8) -> u8\n  ensures result > 3\n{\n  x\n}";
        assert_eq!(
            messages(tail),
            ["Tier 1 cannot rule out `x = 0, result = 0`, which violates `ensures result > 3` of `f` at its end"]
        );
        assert!(
            fixed(tail).contains("{\n  guard x > 3 else { todo(\"x > 3 is false here\") }\n  x\n}")
        );
        let expr = "pub fn f(x: u8) -> u8\n  ensures result > 3\n= x";
        assert_eq!(codes(expr), ["E0505"]);
        let unit = "pub fn f(mut x: u8)\n  ensures x > 3\n{\n  x = 1\n}";
        assert_eq!(
            messages(unit),
            ["Tier 1 cannot rule out `x = 1`, which violates `ensures x > 3` of `f` at its end"]
        );
        assert_eq!(
            fixed(unit),
            module("pub fn f(mut x: u8)\n  ensures x > 3\n{\n  x = 1\n  guard x > 3 else { todo(\"x > 3 is false here\") }\n}")
        );
        let no_param = "pub fn f() -> u8\n  ensures result > 3\n= 2";
        assert_eq!(
            messages(no_param),
            ["Tier 1 cannot rule out `result = 2`, which violates `ensures result > 3` of `f` at its end"]
        );
        let unit_empty = "pub fn f()\n  ensures 1 > 2\n{\n}";
        assert_eq!(
            messages(unit_empty),
            ["Tier 1 cannot rule out that `ensures 1 > 2` of `f` at its end fails"]
        );
        assert_eq!(
            fixed(unit_empty),
            module("pub fn f()\n  ensures 1 > 2\n{\n  guard 1 > 2 else { todo(\"1 > 2 is false here\") }\n}")
        );
        for ok in [
            "pub fn f(x: u8) -> u8\n  ensures result >= x\n{\n  if x == 9 {\n    return x\n  }\n  x\n}",
            "pub fn f(x: u8[0..9]) -> u8\n  ensures result > x\n= x + 1",
            "pub fn f(mut x: u8)\n  ensures x == 4\n{\n  x = 4\n}",
            "pub fn f(x: u8) -> u8[0..5]\n  ensures result < 5\n= if x < 5 { x } else { 0 }",
        ] {
            assert_eq!(codes(ok), NONE, "{}", ok);
        }
    }

    #[test]
    fn test_written_invariants_hold_on_entry_and_are_preserved() {
        let preserved = "pub fn count(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n\n    invariant i <= 5\n  {\n    i += 1\n  }\n  i\n}";
        let d = diagnostics(preserved);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].code, "E0506");
        assert_eq!(
            d[0].message,
            "Tier 1 cannot rule out `n = 6, i = 6`, after a round of this loop's body, which violates `invariant i <= 5`: the body does not preserve it"
        );
        assert_eq!((d[0].primary.line, d[0].primary.col), (5, 15));
        assert_eq!(
            repairs(preserved),
            module("pub fn count(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n\n    invariant i <= 5\n  {\n    i += 1\n    guard i <= 5 else { todo(\"i <= 5 is false here\") }\n  }\n  i\n}")
        );
        let entry = "pub fn f(n: u8) -> u8 {\n  var i: u8 = 7\n  while i < n invariant i <= 5 {\n    i += 1\n  }\n  i\n}";
        assert_eq!(
            messages(entry),
            ["Tier 1 cannot rule out `n = 0, i = 7`, on entry to this loop, which violates `invariant i <= 5`"]
        );
        assert!(fixed(entry).contains(
            "  var i: u8 = 7\n  guard i <= 5 else { todo(\"i <= 5 is false here\") }\n  while"
        ));
        assert_eq!(
            obligations(entry)
                .into_iter()
                .filter(|o| o.0 == Invariant)
                .collect::<Vec<_>>(),
            [(Invariant, true, false)]
        );
        let ok = "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n invariant i <= n {\n    i += 1\n  }\n  i\n}";
        assert_eq!(codes(ok), NONE);
        assert!(obligations(ok).contains(&(Invariant, true, true)));
        // Each conjunct is a candidate and an obligation of its own.
        let both = "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n invariant i <= n and i <= 3 {\n    i += 1\n  }\n  i\n}";
        assert_eq!(codes(both), ["E0506"]);
        assert!(messages(both)[0].contains("`invariant i <= 3`"));
        let none =
            "pub fn f() {\n  var i: u8 = 0\n  while i < 9 invariant 1 > 2 {\n    i += 1\n  }\n}";
        assert_eq!(
            messages(none),
            ["Tier 1 cannot rule out `i = 0`, on entry to this loop, which violates `invariant 1 > 2`"]
        );
        let nothing = "pub fn f(c: bool) {\n  while c invariant 1 > 2 {\n  }\n}";
        assert_eq!(
            messages(nothing),
            ["Tier 1 cannot rule out that this loop is entered with `invariant 1 > 2` false"]
        );
        let kept_false =
            "pub fn f(c: bool) {\n  var i: u8 = 0\n  while c invariant i == 0 {\n    i = 1\n  }\n}";
        assert_eq!(
            messages(kept_false),
            ["Tier 1 cannot rule out `i = 1`, after a round of this loop's body, which violates `invariant i == 0`: the body does not preserve it"]
        );
        let not_kept =
            "pub fn f() {\n  var i: u8 = 0\n  while i < 9 invariant i < 9 {\n    i += 1\n  }\n}";
        assert_eq!(
            messages(not_kept),
            ["Tier 1 cannot rule out `i = 9`, after a round of this loop's body, which violates `invariant i < 9`: the body does not preserve it"]
        );
        let every = "pub fn f() {\n  var i: u8 = 0\n  var j: u8 = 0\n  while i < 9 invariant j == 0 {\n    i += 1\n    j = 1\n  }\n}";
        assert!(messages(every)[0].contains("after a round"));
    }

    #[test]
    fn test_houdini_keeps_only_inductive_candidates() {
        // `i < hi`, the condition, is not inductive and is dropped; its non-strict form
        // `i <= hi` is, so after the loop `i <= hi` holds without being written.
        let src = "pub fn f(lo: usize[0..64], hi: usize[0..=64]) -> usize[0..=64]\n  requires lo < hi\n{\n  var i: usize = lo\n  while i < hi invariant lo <= i {\n    i += 1\n  }\n  return i\n}";
        assert_eq!(codes(src), NONE);
        // A non-strict condition proposes nothing weaker, and `i + 1 <= hi` is not inductive.
        let unbounded = src.replace("while i < hi", "while i + 1 <= hi");
        assert_eq!(codes(&unbounded), ["E0502"]);
        let greater = "pub fn f(n: u8) -> u8\n  ensures result == n\n{\n  var i: u8 = 255\n  while i > n {\n    i -= 1\n  }\n  i\n}";
        assert_eq!(codes(greater), NONE);
        let lower = "pub fn f(n: u8[0..100]) -> u8[0..100] {\n  var i: u8 = 0\n  while n > i {\n    i += 1\n  }\n  i\n}";
        assert_eq!(codes(lower), NONE);
        // A guard in the body is a candidate, from inside a guard's `else` or an `if` too.
        for body in [
            "    guard i <= 50 else {\n      return 0\n    }",
            "    guard c else {\n      guard i <= 50 else {\n        return 0\n      }\n      continue\n    }\n    return 0",
            "    if c {\n      guard i <= 50 else {\n        return 0\n      }\n    } else {\n      return 0\n    }",
            "    if c {\n      return 0\n    } else {\n      guard i <= 50 else {\n        return 0\n      }\n    }",
            "    if c {\n      return 0\n    } else if n > 3 {\n      guard i <= 50 else {\n        return 0\n      }\n    } else {\n      return 0\n    }",
        ] {
            let src = format!(
                "pub fn f(n: u8, c: bool) -> u8[0..=50] {{\n  var i: u8 = 0\n  while i < n {{\n    i += 1\n{}\n  }}\n  i\n}}",
                body
            );
            assert_eq!(codes(&src), NONE, "{}", body);
            let unguarded = src.replace("i <= 50", "i <= 60");
            assert_eq!(codes(&unguarded), ["E0502"], "{}", body);
        }
        // A guard of an inner loop is that loop's candidate, not the outer one's.
        let inner = "pub fn f(n: u8, c: bool) -> u8[0..=50] {\n  var i: u8 = 0\n  while i < n {\n    i += 1\n    while c {\n      guard i <= 50 else {\n        return 0\n      }\n    }\n  }\n  i\n}";
        assert_eq!(codes(inner), ["E0502"]);
        // A binding the loop never changes keeps its facts; one it changes keeps its type.
        let kept = "pub fn f(n: u8) -> u8[0..10] {\n  var k: u8 = 3\n  k = 4\n  var i: u8 = 0\n  while i < n {\n    i += 1\n  }\n  k\n}";
        assert_eq!(codes(kept), NONE);
        for changes in [
            "    k = i",
            "    k += 1",
            "    _ = set(mut k)",
            "    while k < n {\n      k += 1\n    }",
            "    guard n > 2 else {\n      k = 99\n      break\n    }",
            "    if n > 2 {\n      k = 0\n    } else if n > 1 {\n      k = 99\n    }",
            "    if n > 2 {\n      k = 0\n    } else {\n      k = 99\n    }",
            "    _ = [1, 2][id(set(mut k))]",
            "    _ = [set(mut k), true]",
            "    _ = [set(mut k)].len",
            "    _ = [set(mut k); 2]",
            "    val m = id(set(mut k))\n    _ = m",
            "    i = i + 0 * id(set(mut k))",
            "    var xs: [2]u8 = [0, 0]\n    xs[id(set(mut k))] = 1\n    _ = xs",
        ] {
            let src = format!(
                "pub fn set(mut x: u8) -> bool {{\n  x = 200\n  true\n}}\npub fn id(b: bool) -> u8 = if b {{ 1 }} else {{ 0 }}\npub fn f(n: u8) -> u8[0..10] {{\n  var k: u8 = 3\n  var i: u8 = 0\n  while i < n {{\n    i += 1\n{}\n  }}\n  k\n}}",
                changes
            );
            assert_eq!(codes(&src), ["E0502"], "{}", changes);
        }
        // A condition changes nothing (`core-calculus.md`, item 10): one that passes `k` as `mut`
        // is refused before Tier 1 runs, so a loop never learns of a change from a condition.
        for changes in [
            "    while set(mut k) {\n      return 0\n    }",
            "    guard not set(mut k) else {\n      return 0\n    }",
            "    guard set(mut k) and true else {\n      return 0\n    }",
            "    if set(mut k) {\n      return 0\n    }",
            "    _ = if set(mut k) { 1 } else { 2 }",
        ] {
            let src = format!(
                "pub fn set(mut x: u8) -> bool {{\n  x = 200\n  true\n}}\npub fn f(n: u8) -> u8[0..10] {{\n  var k: u8 = 3\n  var i: u8 = 0\n  while i < n {{\n    i += 1\n{}\n  }}\n  k\n}}",
                changes
            );
            assert_eq!(codes(&src), ["E0236"], "{}", changes);
        }
    }

    /// A condition is decided on the evaluations its state ran (`ghost-contracts-and-totality.md`,
    /// item 2, `no-site-value-from-another-evaluation`). Fable's final review of pull request 182
    /// found the remainder `x % 4` of a loop's candidate evaluated at the head, its fact `<= 1` left
    /// in the state, and the round, after `x = v`, deciding the guard on it: the right operand of
    /// `and` ran in a copy of the state, and its condition was applied to the state itself, which
    /// held the head's evaluation. The `else` then knew `w` was 0, and `a[w]` lost its check;
    /// `f(3, 1, 1)` read past the array natively. Each form below kept the stale fact so: an
    /// `if`-valued conjunct, an `or` under the `and`, and a `not`. A loop's exit after a conjunct
    /// that assigns did too, which no condition holds now (`core-calculus.md`, item 10).
    #[test]
    fn test_a_condition_names_only_evaluations_its_state_ran() {
        let head = "pub fn f(v: u8, w: u8[0..=1], n: u8) -> u8 {\n  var x: u8 = 0\n  var i: u8 = 0\n  val a: [1]u8 = [5]\n  var r: u8 = 0\n";
        let guarded = |cond: &str| {
            format!(
                "{}  while i < n {{\n    x = v\n    guard {} else {{\n      r = a[w]\n      break\n    }}\n    x = 0\n    i += 1\n  }}\n  r\n}}",
                head, cond
            )
        };
        let programs: Vec<String> = [
            "w > 0 and x % 4 <= 1",
            "w > 0 and (if x > 1 { 1 } else { 0 }) == 0",
            "w > 0 and (x % 4 <= 1 or w > 5)",
            "not (w == 0) and x % 4 <= 1",
        ]
        .iter()
        .map(|c| guarded(c))
        .collect();
        for src in &programs {
            let found: Vec<(ObligationKind, bool)> = obligations(src)
                .into_iter()
                .map(|(k, _, proven)| (k, proven))
                .collect();
            assert!(
                found.contains(&(ObligationKind::Index, false)),
                "{}\n{:?}",
                src,
                found
            );
            assert_eq!(codes(src), NONE, "{}", src);
        }
    }

    /// The condition of the one `guard` of the function `fx` analyses.
    fn guard_condition(fx: &Fx<'_>) -> ExprId {
        fx.tree
            .stmts
            .iter()
            .find_map(|s| match s.kind {
                StmtKind::Guard { cond, .. } => Some(cond),
                StmtKind::Binding { .. }
                | StmtKind::Assign { .. }
                | StmtKind::While { .. }
                | StmtKind::Return(_)
                | StmtKind::Break
                | StmtKind::Continue
                | StmtKind::Discard(_)
                | StmtKind::Expr(_) => None,
            })
            .unwrap_or(ExprId(0))
    }

    const STALE: &str =
        "pub fn f(x: u8) -> u8 {\n  guard x % 4 <= 1 else {\n    return 0\n  }\n  x\n}";

    /// A value read from an evaluation the state does not hold stops the compile, in every build,
    /// with an internal error that names the expression (`no-site-value-from-another-evaluation`).
    /// Planted here as pull request 182 read it: the guard's condition decided in a copy of the
    /// state that evaluated `x % 4` again, and applied to the state, which holds the earlier
    /// evaluation.
    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the value of `x % 4` at 3:9 is read as one evaluation, where the state holds another"
    )]
    fn test_a_value_read_from_another_evaluation_stops_the_compile() {
        with_fx(STALE, |fx, st| {
            let cond = guard_condition(fx);
            let mut held = st.copy(&mut Steps::default());
            fx.cond(&mut held, cond);
            let mut again = held.copy(&mut Steps::default());
            let c = fx.cond(&mut again, cond);
            fx.assume(&mut held, &c, true);
        });
    }

    /// The same where the state joins two evaluations: the right operand's values not forgotten
    /// where it did not run, before the join of `Fx::cond`.
    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the value of `x % 4` at 3:9 is read as one evaluation, where the state holds two joined"
    )]
    fn test_a_value_read_where_two_evaluations_are_joined_stops_the_compile() {
        with_fx(STALE, |fx, st| {
            let cond = guard_condition(fx);
            let mut one = st.copy(&mut Steps::default());
            fx.cond(&mut one, cond);
            let mut two = st.copy(&mut Steps::default());
            let c = fx.cond(&mut two, cond);
            let mut joined = one.join(&two, &mut Steps::default());
            fx.assume(&mut joined, &c, true);
        });
    }

    /// A compound remainder `y %= e` whose right side has a site variable, an index, a field
    /// read through an index, a remainder, an `if` or a `match`, gives its value a variable of its
    /// own (`Fx::compounds`): it once took `e`'s, and related the remainder to its divisor, the
    /// same variable, `v <= v - 1`, which emptied the state, so that Tier 1 proved whatever
    /// followed. Since the stamps, the read of `e` after the write stopped the compile, which the
    /// 4000 generated programs of pull request 204 met in 18. A call, whose value is no site value,
    /// and a field Tier 1 follows were never in the class. The remainder lies in `[0, 8]` for each:
    /// `u8[0..9]` holds, and `u8[0..5]` is not proven. Every form is tried before any fails.
    #[test]
    fn test_a_compound_remainder_keeps_the_value_it_divides_by() {
        let with = |rhs: &str, result: &str| {
            format!(
                "pub struct S {{\n  d: u8[1..=9]\n}}\npub fn f(x: u8, a: [2]u8[1..=9], b: [2]S, c: bool) -> {} {{\n  var y = x\n  y %= {}\n  y\n}}",
                result, rhs
            )
        };
        let mut wrong = Vec::new();
        for rhs in [
            "a[1]",
            "b[1].d",
            "x % 7",
            "(if c { 3 } else { 9 })",
            "match c {\n    true => 3\n    false => 9\n  }",
        ] {
            for (result, expected) in [("u8[0..9]", &NONE[..]), ("u8[0..5]", &["E0502"][..])] {
                let found = codes(&with(rhs, result));
                if found != expected {
                    wrong.push(format!("{} within {}: {:?}", rhs, result, found));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
        // The remainder's own variable keeps its relations: below the divisor, here a field
        // Tier 1 follows, so that `s.d - y` cannot go below 0, and every check is proven.
        let kept = "pub struct S {\n  d: u8[1..=9]\n}\npub fn f(x: u8, s: S) -> u8 {\n  var y = x\n  y %= s.d\n  s.d - y\n}";
        let unproven: Vec<(ObligationKind, bool)> = obligations(kept)
            .into_iter()
            .filter(|(_, _, proven)| !proven)
            .map(|(k, _, proven)| (k, proven))
            .collect();
        assert_eq!(unproven, Vec::new());
    }

    /// A compound remainder's place is an integer, or the `Any` of `todo` or `unreachable`, which
    /// the checker accepts too (`Fx::rest`): Tier 1 meets such a place only where no run
    /// reaches, since evaluating either empties the state first. For each, the program checks, and
    /// the statement after it is reached in an empty state.
    #[test]
    fn test_a_compound_remainder_of_a_todo_place_is_met_only_where_no_run_reaches() {
        for leaves in ["todo(\"later\")", "unreachable(\"later\")"] {
            let src = format!(
                "pub fn f(a: [2]u8[1..=9]) -> u8 {{\n  var y = {}\n  y %= a[1]\n  _ = y\n  0\n}}",
                leaves
            );
            assert_eq!(codes(&src), NONE, "{}", leaves);
            with_fx(&src, |fx, st| {
                let Some(Body::Block(b)) = fx.syntax.body else {
                    panic!("a block body");
                };
                let stmts = fx.tree.block(b).stmts.clone();
                let mut at = st.copy(&mut Steps::default());
                fx.stmt_eval(&mut at, stmts[0], None);
                assert!(at.is_empty(), "the state after {} is reached", leaves);
            });
        }
    }

    /// Every compound operator, after a site value on its right side, proves only what holds:
    /// a refinement the result does not hold stays unproven, `E0502` for each of the ten, so that
    /// an operator that later takes a site variable of its own is held to it too.
    #[test]
    fn test_every_compound_operator_by_a_site_value_proves_only_what_holds() {
        let mut wrong = Vec::new();
        for (op, x, divisor) in [
            ("+=", "u8[0..10]", "u8[1..=9]"),
            ("-=", "u8[20..30]", "u8[1..=9]"),
            ("*=", "u8[0..10]", "u8[1..=9]"),
            ("/=", "u8", "u8[1..=9]"),
            ("%=", "u8", "u8[1..=9]"),
            ("&=", "u8", "u8[1..=9]"),
            ("|=", "u8", "u8[1..=9]"),
            ("^=", "u8", "u8[1..=9]"),
            ("<<=", "u8[0..3]", "u8[1..=3]"),
            (">>=", "u8", "u8[1..=3]"),
        ] {
            let src = format!(
                "pub fn f(x: {}, a: [2]{}) -> u8[0..5] {{\n  var y = x\n  y {} a[1]\n  y\n}}",
                x, divisor, op
            );
            let found = codes(&src);
            if found != ["E0502"] {
                wrong.push(format!("{}: {:?}", op, found));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// A compound assignment whose right side mixes a `u128` with a narrower type is an
    /// operation with a `u128` operand ([`Int::operand_type`]), checked against `u128` at the
    /// right side's span, where the right side's own check is keyed too. Tier 1 once took that
    /// operand as of no type and recorded only the right side's check, which it proves, so MIR
    /// left out the operation's: `y -= x + w` ran past `u128` below 0 (seeds 124733977 and
    /// 31191511 of the nightly generated programs). Each arithmetic operator's check is
    /// recorded, and the subtraction's, which a run with `x` at 1 fails, stays unproven.
    #[test]
    fn test_a_compound_assignment_by_a_mixed_right_side_checks_its_operation() {
        for (op, proven) in [
            ("+=", true),
            ("-=", false),
            ("*=", true),
            ("/=", true),
            ("%=", true),
        ] {
            let src = format!(
                "pub fn f(x: u16) -> u8 {{\n  var y: u8 = 1\n  val w: u128 = x\n  y {} x + w\n  y\n}}",
                op
            );
            let r = report(&src);
            let wide: Vec<&Obligation> = r
                .obligations
                .iter()
                .filter(|o| {
                    o.kind == ObligationKind::Range
                        && (o.span.line, o.span.col) == (5, 8)
                        && o.detail == "into `u128`"
                })
                .collect();
            // The right side's check and the operation's, both reported at the right side's
            // span, on the fourth line of the function and the fifth of its module: two
            // identities, the operation's performed by the statement (`check-identity`).
            assert_eq!(wide.len(), 2, "{}: {:?}", op, wide);
            assert_ne!(wide[0].id, wide[1].id, "{}", op);
            assert!(
                wide.iter()
                    .any(|o| matches!(o.id.by, Performer::Stmt(_)) && o.id.role == Role::Result),
                "{}: {:?}",
                op,
                wide
            );
            let all = wide.iter().all(|o| o.proven);
            assert_eq!(all, proven, "{}: {:?}", op, wide);
        }
    }

    /// Where the left operand of `and` decided that the right one does not run, only the right
    /// operand's values are forgotten (`Fx::sites_of_operands`): `x % 4`, evaluated before the
    /// condition and read after it, keeps its facts, and the sum fits the result's refinement.
    #[test]
    fn test_a_right_operand_forgets_only_its_own_values() {
        let src = "pub fn f(x: u8, w: u8, y: u8) -> u8[0..5] = x % 4 + (if w > 0 and y > 1 { 1 } else { 0 })";
        assert_eq!(codes(src), NONE);
    }

    /// One value never combines two evaluations of a variable (`Octagon::one_evaluation`): a
    /// compound remainder once related the remainder to its divisor through one variable, and
    /// `v - r` cancelled `x@new - x@old` to `[] <= -1`, which emptied the state with neither term
    /// read, so that only a later relation, which read `r`, tripped a stamp. Planted here as
    /// that sum: it stops the compile, whatever relation comes after.
    #[test]
    #[should_panic(
        expected = "internal error: variable 0 is combined in one value from two evaluations"
    )]
    fn test_a_value_of_two_evaluations_of_one_variable_stops_the_compile() {
        let st = Octagon::new(1, &mut Steps::default());
        lin_add(&st, &[Term::of(0, 5)], &[Term::of(0, 4).negated()]);
    }

    /// A loop replayed from the memo restores the state its analysis left, computed from an entry
    /// that held other evaluations of the values the loop leaves alone. The replay rebases them
    /// on the entry it is replayed at (`LoopOutcome::restamped`), so that a value read before the
    /// loop is read after it as the evaluation it is: without it, the second read of `x % 4`
    /// below stops the compile.
    #[test]
    fn test_a_loop_replayed_from_the_memo_holds_the_evaluations_it_was_entered_with() {
        let src = "pub fn f(x: u8) -> u8 {\n  val k = x % 4\n  var j: u8 = 0\n  while j < 2 {\n    j += 1\n  }\n  k + j\n}";
        with_fx(src, |fx, st| {
            let tree = fx.tree;
            let rem = (0..tree.exprs.len())
                .map(|i| ExprId(i as u32))
                .find(|&e| fx.own_text(e).0 == "x % 4")
                .unwrap_or(ExprId(0));
            let (s, cond, invariants, body) = tree
                .stmts
                .iter()
                .enumerate()
                .find_map(|(i, s)| match &s.kind {
                    StmtKind::While {
                        cond,
                        invariants,
                        body,
                        ..
                    } => Some((StmtId(i as u32), *cond, invariants.clone(), *body)),
                    StmtKind::Binding { .. }
                    | StmtKind::Assign { .. }
                    | StmtKind::Guard { .. }
                    | StmtKind::Return(_)
                    | StmtKind::Break
                    | StmtKind::Continue
                    | StmtKind::Discard(_)
                    | StmtKind::Expr(_) => None,
                })
                .unwrap_or((StmtId(0), ExprId(0), Vec::new(), BlockId(0)));
            fx.recording = false;
            let mut first = st.copy(&mut Steps::default());
            fx.eval(&mut first, rem);
            fx.while_loop(&mut first, s, cond, &invariants, body);
            let mut again = st.copy(&mut Steps::default());
            let v = fx.eval(&mut again, rem);
            fx.while_loop(&mut again, s, cond, &invariants, body);
            assert_eq!(fx.loop_memo.len(), 1, "the second loop is replayed");
            assert_eq!(interval(&again, &v), (0, 3));
        });
    }

    /// A loop's candidate holds only where evaluating it cannot trap (`ghost-contracts-and-
    /// totality.md`, item 2): the facts its evaluation leaves, a divisor that is not 0 or a
    /// narrowed value that fits, never prove its own checks. The nightly's generated programs
    /// found such wrong proofs (2026-11-16 to 11-21). The conjuncts below that call or leave are
    /// no candidates by their syntax ([`test_a_candidate_is_one_by_its_syntax`]), and leave
    /// the head its state.
    #[test]
    fn test_a_candidate_holds_only_where_it_cannot_trap() {
        let take = "fn take(x: u8) -> u8 = x\n";
        let checks = |params: &str, body: &str| -> Vec<(ObligationKind, bool)> {
            let src = format!(
                "{}pub fn f({}) -> u8 {{\n  var i: u8 = 0\n{}\n  i\n}}",
                take, params, body
            );
            obligations(&src)
                .into_iter()
                .map(|(k, _, proven)| (k, proven))
                .collect()
        };
        // `7 % d` traps where `d` is 0, so as a conjunct of the condition, first or last, or as a
        // guard of the body it does not hold on entry, and its divisor stays a run-time check.
        for body in [
            "  while i < 1 and 7 % d < 9 {\n    i += 1\n  }",
            "  while 7 % d < 9 and i < 1 {\n    i += 1\n  }",
            "  while i < 1 {\n    guard 7 % d >= 0 else {\n      return 9\n    }\n    i += 1\n  }",
        ] {
            let found = checks("d: u8", body);
            assert!(
                found.contains(&(ObligationKind::Divisor, false)),
                "{}",
                body
            );
            // Where the refinement rules out 0, the candidate holds and its divisor is proven.
            let found = checks("d: u8[1..=5]", body);
            assert!(
                found.iter().all(|(_, proven)| *proven),
                "{}: {:?}",
                body,
                found
            );
        }
        // One true on entry that a round breaks is dropped: the head's `d >= 1` came from the
        // candidate alone, and the round makes `d` 0.
        let broken = "  var d: u8 = 5\n  while 7 % d < 9 {\n    d -= 1\n    i = d\n  }";
        assert!(checks("", broken).contains(&(ObligationKind::Divisor, false)));
        // One true on entry and after every round is kept, with the facts its evaluation leaves:
        // `d >= 1` at the head proves the divisor of the next round.
        let kept =
            "  var d: u8 = 5\n  while i < 3 and 7 % d < 9 {\n    i += 1\n    d = d / 2 + 1\n  }";
        let found = checks("", kept);
        assert!(
            found.contains(&(ObligationKind::Divisor, true)),
            "{:?}",
            found
        );
        assert!(
            !found.contains(&(ObligationKind::Divisor, false)),
            "{:?}",
            found
        );
        // A narrowing clamps what it narrows, which proves nothing of the narrowing itself.
        let narrowed = checks(
            "d: u8",
            "  while i < 1 and take(d + 250) < 255 {\n    i += 1\n  }",
        );
        assert!(
            narrowed.contains(&(ObligationKind::Range, false)),
            "{:?}",
            narrowed
        );
        // A narrowing that always traps is `E0508`, as it is outside a loop, and in a call it is
        // no candidate, so it leaves no head without a state.
        let always = format!(
            "{}pub fn f() -> u8 {{\n  var i: u8 = 0\n  while take(300) == 0 and i < 1 {{\n    i += 1\n  }}\n  i\n}}",
            take
        );
        assert_eq!(codes(&always), ["E0508"]);
        // A call that never returns is no candidate; the exit, where `n > 9` is false and the
        // call is never made, keeps the state of the entry, so `m + 1` stays a check.
        let never = "fn never(x: u8) -> u8\n  ensures result > 200 and result < 100\n= todo(\"never\")\npub fn f(d: u8, n: u8, m: u8) -> u8 {\n  var i: u8 = 0\n  while n > 9 and never(d) == i {\n    i += 1\n  }\n  val y: u8 = m + 1\n  y\n}";
        let found: Vec<(ObligationKind, bool)> = obligations(never)
            .into_iter()
            .map(|(k, _, proven)| (k, proven))
            .collect();
        assert!(
            found.contains(&(ObligationKind::Range, false)),
            "{:?}",
            found
        );
        // Nor is a guard whose condition always leaves by `break`: the loop's exit, from the
        // `break` of its first round, has `i` at 1, which `u8[0..1]` does not hold.
        let leaves = "pub fn f(x: u8) -> u8 {\n  var i: u8 = 0\n  while i < 3 {\n    i = i + 1\n    guard (if x > 1 { break } else { break }) else {\n      return 7\n    }\n  }\n  val y: u8[0..1] = i\n  y\n}";
        assert_eq!(codes(leaves), ["E0502"]);
        assert_eq!(codes(&leaves.replace("u8[0..1]", "u8[0..4]")), NONE);
    }

    /// A loop candidate holding a negation that can trap is refuted, as one holding `0 - y` is
    /// (`ghost-contracts-and-totality.md`, item 2, "Facts at a loop head"): a negation on an
    /// `i128` operand is checked at its operator (`core-calculus.md`, item 4), and Tier 1 records
    /// that check, which is not proven where the candidate is judged. A negation recorded nothing
    /// before, which held, by its silence alone, that it never traps. A negation of a constant
    /// whose check holds cannot trap, and its candidate is kept: Tier 1 judges the constant
    /// exactly, `i128::MAX` beyond what its intervals bound.
    #[test]
    fn test_a_loop_candidate_holding_a_negation_that_can_trap_is_refuted() {
        let g = "fn g(a: i128, b: i128) -> i128\n  requires a + b >= 0\n= a + b\n";
        let looped = |cond: &str| {
            format!(
                "{}pub fn f(y: i128) -> i128 {{\n  var i: i128 = 0 - y\n  while {} <= i and i < 100\n    decreases 100 - i\n  {{\n    i = i + 1\n  }}\n  g(i, y)\n}}",
                g, cond
            )
        };
        assert_eq!(codes(&looped("0 - y")), ["E0504"]);
        assert_eq!(codes(&looped("-(y)")), ["E0504"]);
        assert_eq!(messages(&looped("-(y)")), messages(&looped("0 - y")));
        // The negation's own check: left to run time where it can trap, as a binary operation's
        // is, and proven where its operand's bounds hold it.
        let negation = |param: &str| {
            obligations(&format!("pub fn f(y: {}) -> i128 = -(y)", param))
                .into_iter()
                .filter(|(k, _, _)| *k == ObligationKind::Range)
                .map(|(_, _, proven)| proven)
                .collect::<Vec<bool>>()
        };
        assert!(negation("i128").contains(&false), "{:?}", negation("i128"));
        assert!(negation("i128[0..10]").iter().all(|p| *p));
        // The negation of a literal is judged exactly at its operator: `i128::MAX`'s is proven,
        // though that value lies beyond what Tier 1's intervals bound, and `5_u128`'s is not.
        let at_operator = |src: &str| {
            report(src)
                .obligations
                .iter()
                .filter(|o| o.kind == ObligationKind::Range && o.id.role == Role::Result)
                .map(|o| o.proven)
                .collect::<Vec<bool>>()
        };
        assert_eq!(
            at_operator("pub fn f() -> i128 = -(170141183460469231731687303715884105727_i128)"),
            [true]
        );
        assert_eq!(at_operator("pub fn g() -> u128 = -(5_u128)"), [false]);
        // The negation of a constant is judged exactly: `i128::MAX`'s holds, `i128::MIN`'s does
        // not, and a candidate holding the negation of a value that can be `i128::MIN` is
        // refuted.
        let kept = |negated: &str| {
            format!(
                "fn h(a: i128) -> i128\n  requires a >= 0\n= a\npub fn f(n: u8, m: i128) -> i128 {{\n  var i: i128 = 0\n  while (i >= 0 or -({}) > 0) and i < n\n    decreases n - i\n  {{\n    i = i + 1\n  }}\n  h(i)\n}}",
                negated
            )
        };
        assert_eq!(
            codes(&kept("170141183460469231731687303715884105727_i128")),
            NONE
        );
        assert_eq!(codes(&kept("m")), ["E0504"]);
    }

    /// A loop met again with the same entry state outside the recording pass leaves the state it
    /// left before and counts again the obligations it left unproven, which a candidate around
    /// it reads: otherwise a candidate that meets it twice would hold the second time.
    #[test]
    fn test_a_loop_met_again_counts_its_unproven_obligations_again() {
        // The narrowing of `d + 1` is left unproven before the loop is met, so the count is not
        // 0 there: the memo keeps what the loop added, not what the count held when it ended.
        let src = "pub fn f(d: u8) -> u8 {\n  var i: u8 = d + 1\n  while i < 3 {\n    i += 7 % d\n  }\n  i\n}";
        with_fx(src, |fx, st| {
            fx.recording = false;
            let mut first = st.copy(&mut Steps::default());
            fx.body(&mut first);
            let (once, passes) = (fx.unproven, fx.passes);
            assert!(once > 1);
            let mut again = st.copy(&mut Steps::default());
            fx.body(&mut again);
            assert_eq!(fx.passes, passes, "the loop is met again from its memo");
            assert_eq!(fx.unproven, 2 * once);
            assert!(first == again);
        });
    }

    /// A candidate is one by its syntax alone (`ghost-contracts-and-totality.md`, item 2,
    /// `loop-candidates-by-syntax`): it calls nothing, assigns nothing and leaves nowhere, and
    /// each branch of an `if` or a `match` in it is one expression that is one. The reviews of
    /// pull request 182 found each form below held as a candidate and proving what the reference
    /// interpreter traps on.
    #[test]
    fn test_a_candidate_is_one_by_its_syntax() {
        let loop_then_y = |head: &str, body: &str, y: &str| {
            format!(
                "pub fn f(x: u8, n: u8) -> u8 {{\n  var i: u8 = 0\n  while {} {{\n{}  }}\n  val y: {} = x\n  y\n}}",
                head, body, y
            )
        };
        // A guard whose condition leaves on one branch, by `return`, `break` or `continue`, and
        // a conjunct that may stop at `todo` or `unreachable`, in an `if` or a `match`: none
        // gives the head `x <= 5`, which after the loop `x` need not keep.
        let guarded = |leave: &str, step_first: bool| {
            let guard = format!(
                "    guard (if x > 5 {{ {} }} else {{ 0 }}) == 0 else {{\n      return 7\n    }}\n",
                leave
            );
            match step_first {
                true => format!("    i += 1\n{}", guard),
                false => format!("{}    i += 1\n", guard),
            }
        };
        for src in [
            loop_then_y("i < n", &guarded("return 9", false), "u8[0..=5]"),
            loop_then_y("i < n", &guarded("break", false), "u8[0..=5]"),
            loop_then_y("i < n", &guarded("continue", true), "u8[0..=5]"),
            loop_then_y(
                "i < n and (if x > 5 { todo(\"t\") } else { 0 }) == 0",
                "    i += 1\n",
                "u8[0..=5]",
            ),
            loop_then_y(
                "i < n and (if x > 5 { unreachable(\"u\") } else { 0 }) == 0",
                "    i += 1\n",
                "u8[0..=5]",
            ),
            loop_then_y(
                "i < n and (match x {\n    0 => 0\n    1 => 0\n    _ => unreachable(\"x\")\n  }) == 0",
                "    i += 1\n",
                "u8[0..=1]",
            ),
        ] {
            assert_eq!(codes(&src), ["E0502"], "{}", src);
        }
        // A call whose `ensures` constrains its argument: it holds only where the call runs and
        // returns, and at the exit, where `i < n` fails first, `pin` is never called.
        let pin = "fn pin(v: u8) -> u8\n  ensures v <= 9 and result == 0\n{\n  guard v <= 9 else {\n    todo(\"past 9\")\n  }\n  0\n}\n";
        let called = format!(
            "{}{}",
            pin,
            loop_then_y("i < n and pin(x) == 0", "    i += 1\n", "u8[0..=9]")
        );
        assert_eq!(codes(&called), ["E0502"]);
        // A branch that assigns, b2 of the reviews: assumed at the head, it set `j` to 0 there,
        // and the round, where the body has made `j` 9, proved that `j + 250` fits in `take`'s
        // parameter. A condition changes nothing now (`core-calculus.md`, item 10), so the
        // checker refuses it before Tier 1 runs.
        let assigns = "fn take(x: u8) -> u8 = x\npub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  var j: u8 = 0\n  while take(j + 250) > 0 and (if n < 255 {\n    j = 0\n    0\n  } else {\n    j = 0\n    0\n  }) == 0 and i < 3 {\n    j = 9\n    i += 1\n  }\n  i\n}";
        assert_eq!(codes(assigns), ["E0236"]);
        // The note at the loop says which conjuncts are no candidates, and why.
        let noted = format!(
            "{}pub fn f(x: u8, n: u8) -> u8 {{\n  var i: u8 = 0\n  while i < n and pin(x) == 0 {{\n    val z: u8[0..=5] = i\n    i = z + 1\n  }}\n  i\n}}",
            pin
        );
        let d = diagnostics(&noted);
        assert_eq!(d.len(), 1, "{:?}", d);
        assert!(
            d[0].related.iter().any(|r| r
                .message
                .contains("; `pin(x) == 0` is no candidate, since it calls a function")),
            "{:?}",
            d[0].related
        );
        // An `if` whose branches are single expressions that are candidates is one, held where
        // it holds on entry and after every round.
        let branches = "pub fn f(x: u8, n: u8) -> u8 {\n  var i: u8 = 0\n  val j: u8 = x % 6\n  while i < n and (if j > 5 { 1 } else { 0 }) == 0 {\n    val z: u8[0..=5] = i\n    i = z + 1\n  }\n  j\n}";
        let d = diagnostics(branches);
        assert_eq!(d.len(), 1, "{:?}", d);
        assert!(
            d[0].related.iter().any(|r| r
                .message
                .contains("holds `(if j > 5 { 1 } else { 0 }) == 0`, `i <= n`")
                && !r.message.contains("no candidate")),
            "{:?}",
            d[0].related
        );
    }

    /// The outcome of a loop met again outside the recording pass is replayed whole: the state
    /// a `break` in its condition sends to the loop around it is part of it, as are its exit
    /// state and the obligations it left unproven ([`LoopOutcome`]). The review of pull request
    /// 182 found the innermost loop below replayed without its `break`: the middle loop's exit
    /// then had `a` at 0 only, the outer loop kept `a == 0` at its head, and `a + 255` was proven
    /// to fit in `take`'s parameter, where the reference interpreter traps.
    #[test]
    fn test_a_loop_met_again_sends_the_states_of_its_condition_again() {
        let src = "fn take(x: u8) -> u8 = x\npub fn f(n: u8) -> u8 {\n  var a: u8 = 0\n  var k: u8 = 0\n  while take(a + 255) > 0 and k < 2 and a == 0 {\n    var m: u8 = 0\n    while m < 1 {\n      a = 7\n      var c: u8 = 0\n      while (if a == 7 { break } else { c }) < 1 {\n        c += 1\n      }\n      a = 0\n      guard a == 0 else {\n        return 2\n      }\n      m += 1\n    }\n    k += 1\n  }\n  k\n}";
        let found: Vec<(ObligationKind, bool)> = obligations(src)
            .into_iter()
            .map(|(k, _, proven)| (k, proven))
            .collect();
        assert!(
            found.contains(&(ObligationKind::Range, false)),
            "{:?}",
            found
        );
        // The replay test sees a memo that loses what a loop sends to the loops around it.
        with_fx(src, |fx, st| {
            fx.recording = false;
            let mut first = st.copy(&mut Steps::default());
            fx.body(&mut first);
            assert!(fx.loop_memo.iter().any(|m| m
                .outcome
                .escapes
                .iter()
                .any(|f| !f.breaks.is_empty())));
            fx.replays = Some(Replays::default());
            let mut again = st.copy(&mut Steps::default());
            fx.body(&mut again);
            assert_eq!(fx.replays.as_ref().map(|r| r.differing.len()), Some(0));
            // Only the innermost loop's outcomes stay, without the state its `break` sends: the
            // loops around it are analysed afresh, and replay it.
            fx.loop_memo
                .retain(|m| m.outcome.escapes.iter().any(|f| !f.breaks.is_empty()));
            assert!(!fx.loop_memo.is_empty());
            for m in &mut fx.loop_memo {
                m.outcome.escapes.iter_mut().for_each(|f| f.breaks.clear());
            }
            let mut lossy = st.copy(&mut Steps::default());
            fx.body(&mut lossy);
            assert!(fx.replays.as_ref().is_some_and(|r| !r.differing.is_empty()));
        });
    }

    #[test]
    fn test_break_is_one_more_exit_of_its_loop() {
        let src = "pub fn f(n: usize[0..=10]) -> usize[0..=10] {\n  var i: usize = 0\n  while i < n invariant i <= n {\n    guard i != 5 else {\n      break\n    }\n    i += 1\n  }\n  return i\n}";
        assert_eq!(codes(src), NONE);
        // The state a `break` leaves with reaches the code after the loop.
        let broken = "pub fn f(n: u8) -> u8[0..5] {\n  var i: u8 = 0\n  while i < 3 {\n    if n > 7 {\n      i = n\n      break\n    }\n    i += 1\n  }\n  i\n}";
        assert_eq!(codes(broken), ["E0502"]);
        // `continue` goes back to the head, where its state must keep the invariant.
        let skipped = "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < 9 invariant i <= 9 {\n    i += 1\n    if n > 2 {\n      i = 20\n      continue\n    }\n  }\n  i\n}";
        assert_eq!(codes(skipped), ["E0506"]);
        let infinite =
            "pub fn f() -> u8[0..3] {\n  var i: u8 = 0\n  while true {\n    i = 1 - i\n  }\n  i\n}";
        assert_eq!(codes(infinite), NONE);
    }

    #[test]
    fn test_remainder_and_division_by_a_constant_have_their_facts() {
        for src in [
            "pub fn f(x: u32, y: u32[1..100]) -> u32[0..100] = x % y",
            // A zero divisor traps, so where x % y runs it lies strictly between -y and y.
            "pub fn f(x: u32, y: u32[0..100]) -> u32[0..100] = x % y",
            "pub fn f(x: u8, y: u8) -> u8 {\n  val r: u8[0..y] = x % y\n  r\n}",
            "pub fn f(x: i8, y: i8) -> i16 {\n  guard y > 0 else {\n    return 0\n  }\n  val r = x % y\n  val s: i16[0..=300] = r + y - 1\n  s\n}",
            "pub fn f(x: i8, y: i8[-100..=0]) -> i8 {\n  val r: i8[y..=100] = x % y\n  r\n}",
            "pub fn f(x: i8, y: i8) -> i16 {\n  guard y < 0 else {\n    return 0\n  }\n  val r = x % y\n  val s: i16[-300..0] = r + y\n  s\n}",
            "pub fn f(x: u32, y: u32) -> u32 {\n  guard y > 0 else {\n    return 0\n  }\n  val r: u32[0..y] = x % y\n  r\n}",
            "pub fn f(x: u8[0..20], y: u8[1..=200]) -> u8[0..=20] = x % y",
            "pub fn f(x: u8, y: u8) -> u8 {\n  guard x < 20 else {\n    return 0\n  }\n  val r: u8[0..=x] = x % 7\n  r\n}",
            "pub fn f(x: i8[-20..=0], y: i8[1..=100]) -> i8[-20..=0] = x % y",
            "pub fn f(x: i8, y: i8) -> i8 {\n  guard x <= 0 and x > -20 else {\n    return 0\n  }\n  val r: i8[x..=0] = x % 7\n  r\n}",
            "pub fn f(x: i8[-20..=0], y: i8[-100..=-1]) -> i8[-99..=0] = x % y",
            "pub fn f(x: i8, y: i8[-100..=-1]) -> i8[-99..=99] = x % y",
            "pub fn f(x: i8, y: i8) -> i8 {\n  guard y < 0 else {\n    return 0\n  }\n  val r: i8[y..=127] = x % y\n  r\n}",
            "pub fn f(lo: usize, hi: usize) -> usize\n  requires lo < hi\n  ensures lo <= result and result < hi\n= lo + (hi - lo) / 2",
            "pub fn f(lo: usize, hi: usize) -> usize\n  requires lo < hi\n  ensures lo < result and result <= hi\n= hi - (hi - lo) / 2",
            "pub fn f(x: u8) -> u8[0..=85] = x / 3",
            "pub fn f(x: i8) -> i8[-42..=42] = x / -3",
            "pub fn f(x: u8) -> u8[0..=128] = (x + 1) / 2",
            "pub fn f(x: u8, y: u8[2..=4]) -> u8[0..=127] = x / y",
            "pub fn f(x: u8, y: i8[-4..=-2]) -> i16[-127..=0] = x / y",
            "pub fn f(x: u8, y: i8[-4..=4]) -> i16[-255..=255] = x / y",
            "pub fn f(x: u8) -> u8[0..=255] = x / 1",
            "pub fn f(x: u8, y: u8[1..4]) -> u8[0..=255] = (x * 2) / 4 + 0 * y",
            "pub fn f(lo: u8, hi: u8) -> u8\n  requires lo < hi\n  ensures result <= hi + 1\n= lo + 1 + (hi + 2 - lo) / 2",
        ] {
            assert_eq!(codes(src), NONE, "{}", src);
        }
        for src in [
            "pub fn f(x: i8, y: i8[1..=100]) -> i8[0..100] = x % y",
            "pub fn f(x: i8, y: i8[1..=100]) -> i8[-98..100] = x % y",
            "pub fn f(lo: usize, hi: usize) -> usize\n  requires lo < hi\n  ensures result < hi\n= (lo + hi) / 2",
            "pub fn f(lo: usize, hi: usize) -> usize\n  requires lo < hi\n  ensures lo < result\n= lo + (hi - lo) / 2",
            "pub fn f(x: u8) -> u8[0..=84] = x / 3",
            "pub fn f(lo: u8, hi: u8) -> u8\n  requires lo < hi\n  ensures result <= hi\n= lo + 1 + (hi + 2 - lo) / 2",
            "pub fn f(x: i8) -> i8[-41..=42] = x / -3",
            "pub fn f(x: u8, y: u8[2..=4]) -> u8[0..=126] = x / y",
            "pub fn f(x: u8, y: u8) -> u8[0..=254] = x / y",
            "pub fn f(x: u8, y: i8[-4..=4]) -> i16[-254..=255] = x / y",
            "pub fn f(x: u8) -> u8[0..=254] = x / 0",
        ] {
            assert_ne!(codes(src), NONE, "{}", src);
        }
    }

    #[test]
    fn test_plain_narrowings_indexes_divisors_and_shifts_stay_run_time_checks() {
        // Recorded, proven or not, and never an error.
        let add = "pub fn f(a: i32, b: i32) -> i32 = a + b";
        assert_eq!(obligations(add), [(Range, false, false)]);
        assert_eq!(codes(add), NONE);
        assert_eq!(
            obligations("pub fn f(a: i8, b: i8) -> i32 = a + b"),
            [(Range, false, true)]
        );
        // A value that may be negative is never proven to fit `u128`, whose range starts at 0
        // though its top lies past the domain's bound; one that is never negative is.
        for src in [
            "pub fn f(x: i8) -> u128 = x",
            "pub fn f(p: i32) -> u128 = 4 * p",
            "pub fn f(p: i32) -> u128 = p + 1",
        ] {
            assert_eq!(obligations(src), [(Range, false, false)], "{}", src);
        }
        assert_eq!(
            obligations("pub fn f(x: u64) -> u128 = x"),
            [(Range, false, true)]
        );
        assert_eq!(
            obligations("pub fn f(x: i8[0..=5]) -> u128 = x"),
            [(Range, false, true)]
        );
        // An array argument narrows each element into the parameter's element type.
        assert_eq!(
            obligations("pub fn g(xs: [2]u8) -> u8 = xs[0]\npub fn f(ys: [2]u8) -> u8 = g(ys)"),
            [(Range, false, true), (Range, false, true)]
        );
        assert_eq!(
            obligations("pub fn g(xs: [2]u8) -> u8 = xs[0]\npub fn f(ys: [2]u16) -> u8 = g(ys)"),
            [(Range, false, false), (Range, false, true)]
        );
        let index = "pub fn f(xs: [4]u8, i: usize) -> u8 = xs[i]";
        assert_eq!(
            obligations(index),
            [(Index, false, false), (Range, false, true)]
        );
        assert_eq!(
            obligations("pub fn f(xs: [4]u8, i: usize[0..4]) -> u8 = xs[i]"),
            [(Index, false, true), (Range, false, true)]
        );
        assert_eq!(
            obligations("pub fn f(xs: [4]u8, i: usize[0..=4]) -> u8 = xs[i]")[0],
            (Index, false, false)
        );
        assert_eq!(
            obligations("pub fn f(xs: [4]u8) -> u8 = xs[-1]")[0],
            (Index, false, false)
        );
        assert_eq!(
            obligations("pub fn f(x: u8, y: u8) -> u8 = x / y")[0],
            (Divisor, false, false)
        );
        assert_eq!(
            obligations("pub fn f(x: i8, y: i8[-5..=-1]) -> i8 = x % y")[0],
            (Divisor, false, true)
        );
        assert_eq!(
            obligations("pub fn f(x: i8, y: i8[-5..=0]) -> i8 = x % y")[0],
            (Divisor, false, false)
        );
        assert_eq!(
            obligations("pub fn f(x: u8, y: u8[1..5]) -> u8 = x / y")[0],
            (Divisor, false, true)
        );
        // A shift amount within the width, and the shifted value narrowed into its type.
        assert_eq!(
            obligations("pub fn f(x: u8, k: u8) -> u8 = x << k"),
            [
                (Shift, false, false),
                (Range, false, false),
                (Range, false, true)
            ]
        );
        assert_eq!(
            obligations("pub fn f(x: u8, k: u8[0..8]) -> u8 = x >> k"),
            [
                (Shift, false, true),
                (Range, false, true),
                (Range, false, true)
            ]
        );
        assert_eq!(
            obligations("pub fn f(x: u8, k: u8[0..=8]) -> u8 = x >> k")[0],
            (Shift, false, false)
        );
        assert_eq!(
            obligations("pub fn f(x: u8, k: i8[-1..=3]) -> u8 = x >> k")[0],
            (Shift, false, false)
        );
        // A literal shifted is an `i64`, whatever place it lands in (`core-calculus.md`,
        // item 5): the amount lies within that type's width, and the value the shift narrows
        // into it fits the place.
        assert_eq!(
            obligations("pub fn f(k: u8[0..8]) -> i64 = 1 << k"),
            [
                (Shift, false, true),
                (Range, false, false),
                (Range, false, true)
            ]
        );
        assert_eq!(
            obligations("pub fn f(k: u8[0..=8]) -> u8 = 1 << k")[0],
            (Shift, false, true)
        );
        assert_eq!(
            obligations("pub fn f(k: u8[0..=64]) -> u8 = 1 << k")[0],
            (Shift, false, false)
        );
        assert_eq!(
            obligations("pub fn f(x: u8[0..16]) -> u8 = x << 4"),
            [
                (Shift, false, true),
                (Range, false, true),
                (Range, false, true)
            ]
        );
        // The operands of a bit operation narrow into their one type.
        assert_eq!(
            obligations("pub fn f(x: u8) -> u8 = x & 15"),
            [
                (Range, false, true),
                (Range, false, true),
                (Range, false, true)
            ]
        );
        // 128-bit operands narrow at each operator, and their range lies beyond the domain.
        assert_eq!(
            obligations("pub fn f(a: u128, b: u128) -> u128 = a + b"),
            [(Range, false, false), (Range, false, false)]
        );
        assert_eq!(
            obligations("pub fn f(a: u128[0..9], b: u128[0..9]) -> u128 = a + b"),
            [(Range, false, true), (Range, false, true)]
        );
        assert_eq!(
            obligations("pub fn f(a: i128[-9..9], b: i128[-9..0]) -> i128 = a * b"),
            [(Range, false, true), (Range, false, true)]
        );
        // An end Tier 1 does not bound is not proven, the other end bounded or not.
        assert_eq!(
            obligations(
                "pub fn f(a: i128) -> i128 {
  guard a < 5 else {
    return 0
  }
  a + 1
}"
            )[1],
            (Range, false, false)
        );
        assert_eq!(
            obligations(
                "pub fn f(a: i128) -> i128 {
  guard a > -5 else {
    return 0
  }
  a + 1
}"
            )[1],
            (Range, false, false)
        );
        // A quotient by a constant is bounded through the sum it is taken from too.
        for src in [
            "pub fn f(lo: u8, hi: u8) -> u8 {
  guard lo < hi else {
    return 0
  }
  lo + (hi - lo) / 2
}",
            "pub fn f(lo: u8, hi: u8) -> u8 {
  guard lo < hi else {
    return 0
  }
  hi - (hi - lo) / 2 - 1
}",
        ] {
            assert!(report(src).obligations.iter().all(|o| o.proven), "{}", src);
        }
        // Where no path reaches, every obligation is proven: a statement after a `return` is
        // not even read, and the right operand of an `and` whose left one is false is proven.
        assert_eq!(
            obligations("pub fn f(x: u8, y: u8) -> u8 {\n  return 0\n  x / y\n}"),
            [(Range, false, true)]
        );
        for (src, kinds) in [
            ("pub fn f(xs: [2]u8, x: u8, y: u8) -> bool = x < 0 and xs[y] > 0", vec![Index]),
            ("pub fn f(x: u8, y: u8) -> bool = x < 0 and x / y > 0", vec![Divisor]),
            ("pub fn f(x: u8, k: u8) -> bool = x < 0 and x << k > 0", vec![Shift, Range]),
            ("pub fn g(a: u8[0..3]) -> bool = true\npub fn f(x: u32) -> bool = x < 0 and g(x)", vec![Range, Refinement]),
            ("pub fn g(a: u8) -> bool\n  requires a > 3\n= true\npub fn f(x: u8) -> bool = x < 0 and g(x)", vec![Range, Requires]),
        ] {
            let found: Vec<ObligationKind> = report(src).obligations.iter().map(|o| o.kind).collect();
            assert_eq!(found, kinds, "{}", src);
            assert!(report(src).obligations.iter().all(|o| o.proven), "{}", src);
        }
    }

    #[test]
    fn test_values_of_operators_bound_what_they_compute() {
        for src in [
            "pub fn f(x: u8) -> u8[0..16] = x & 15",
            "pub fn f(x: u8) -> u8[0..16] = 15 & x",
            "pub fn f(x: u8, y: u8[0..9]) -> u8[0..9] = x & y",
            "pub fn f(x: i8, y: i8[0..9]) -> i8[0..9] = x & y",
            "pub fn f(x: i8, y: i8[0..9]) -> i8[0..9] = y & x",
            "pub fn f(x: u8[0..5], y: u8[0..9]) -> u8[0..16] = x | y",
            "pub fn f(x: u8[0..5], y: u8[0..9]) -> u8[0..16] = x ^ y",
            "pub fn f(x: u8) -> u8[0..16] = x >> 4",
            "pub fn f(x: u8, k: u8[0..8]) -> u8[0..=255] = x >> k",
            "pub fn f(x: i8[-8..=-1], k: u8[0..8]) -> i8[-8..=-1] = x >> k",
            "pub fn f(x: i8[-8..=-1]) -> i8[-4..=-1] = x >> 1",
            "pub fn f(x: u8[0..16]) -> u8[0..=240] = x << 4",
            "pub fn f(x: u8[0..16]) -> u8[240..=255] = ~x",
            "pub fn f(x: i8[0..16]) -> i8[-16..=-1] = ~x",
            "pub fn f(x: u8[2..=3], y: u8[4..=5]) -> u8[8..=15] = x * y",
            "pub fn f(x: i8[-3..=2], y: i8[4..=5]) -> i8[-15..=10] = x * y",
            "pub fn f(x: u8) -> u8[0..=255] = x * 1",
            "pub fn f(x: u8) -> i16[-255..=0] = -1 * x",
            "pub fn f(x: u8) -> i16[-255..=0] = x * -1",
            "pub fn f(x: u8) -> u8[0..1] = 0 * x",
            "pub fn f(x: u8) -> u8[0..1] = x * 0",
            "pub fn f(x: u8, y: u8) -> u8 {\n  guard x < y else {\n    return 0\n  }\n  val d: u8[1..=255] = y - x * 1\n  d\n}",
            "pub fn f(x: u8, y: u8) -> u8 {\n  guard x < y else {\n    return 0\n  }\n  val d: u8[1..=255] = y - 1 * x\n  d\n}",
            "pub fn f(x: u8, y: u8) -> i16 {\n  guard x < y else {\n    return 0\n  }\n  val d: i16[1..=255] = y + x * -1\n  d\n}",
            "pub fn f(x: u8, y: u8) -> i16 {\n  guard x < y else {\n    return 0\n  }\n  val d: i16[1..=255] = y + -1 * x\n  d\n}",
            "pub fn f(x: u8[1..16]) -> u8[16..=240] = x << 4",
            "pub fn f(x: i8[0..=9], y: i8[-8..=-1]) -> i8[0..=9] = x & y",
            "pub fn f(x: i8[-3..=2]) -> i8[-2..=3] = -x",
            "pub fn f(x: u8[0..10], y: u8[0..10]) -> u8[0..=18] = x + y",
            "pub fn f(x: u8[0..10], y: u8[0..10]) -> i8[-9..=9] = x - y",
            "pub fn f(x: u8[0..10], y: u8[0..10], z: u8[0..10]) -> u8[0..=27] = x + y + z",
            "pub fn f(x: u8[0..10], y: u8[0..10], z: u8[0..10]) -> u8[0..=27] = z + (x + y)",
        ] {
            assert_eq!(codes(src), NONE, "{}", src);
        }
        for src in [
            "pub fn f(x: u8) -> u8[0..15] = x & 15",
            "pub fn f(x: u8) -> u8[0..15] = 15 & x",
            "pub fn f(x: i8, y: i8) -> i8[0..9] = x & y",
            "pub fn f(x: u8[0..5], y: u8[0..9]) -> u8[0..15] = x | y",
            "pub fn f(x: u8[0..5], y: u8[0..9]) -> u8[0..15] = x ^ y",
            "pub fn f(x: i8, y: i8[0..9]) -> i8[0..9] = x | y",
            "pub fn f(x: u8) -> u8[0..15] = x >> 4",
            "pub fn f(x: i8[-8..=-1], k: u8[0..8]) -> i8[-8..=-2] = x >> k",
            "pub fn f(x: i8[-8..=-1]) -> i8[-3..=-1] = x >> 1",
            "pub fn f(x: u8[0..16]) -> u8[0..=239] = x << 4",
            "pub fn f(x: u8[1..16]) -> u8[17..=240] = x << 4",
            "pub fn f(x: i8[-8..=-1], y: i8[-8..=-1]) -> i8[0..=127] = x & y",
            "pub fn f(x: i8[0..=9], y: i8[-8..=-1]) -> i8[0..1] = x & y",
            "pub fn f(x: u8[0..16]) -> u8[241..=255] = ~x",
            "pub fn f(x: i8[0..16]) -> i8[-15..=-1] = ~x",
            "pub fn f(x: u8[2..=3], y: u8[4..=5]) -> u8[8..15] = x * y",
            "pub fn f(x: i8[-3..=2], y: i8[4..=5]) -> i8[-14..=10] = x * y",
            "pub fn f(x: i8[-3..=2]) -> i8[-1..=3] = -x",
            "pub fn f(x: u8[0..10], y: u8[0..10]) -> u8[0..18] = x + y",
            "pub fn f(x: u8[0..10], y: u8[0..10]) -> i8[-8..=9] = x - y",
        ] {
            assert_ne!(codes(src), NONE, "{}", src);
        }
    }

    #[test]
    fn test_the_len_of_a_fixed_array_is_a_constant_in_clauses() {
        // `x + y <= xs.len` has two variables and the constant 4, so it is inside the fragment.
        let callee =
            "pub fn take(x: u8, y: u8, xs: [4]u8) -> u8\n  requires x + y <= xs.len\n= xs[0]\n";
        assert_eq!(codes(callee), Vec::<&str>::new());
        let proven = format!("{}pub fn f(xs: [4]u8) -> u8 = take(1, 3, xs)", callee);
        assert_eq!(codes(&proven), Vec::<&str>::new());
        let refuted = format!("{}pub fn f(xs: [4]u8) -> u8 = take(2, 3, xs)", callee);
        assert_eq!(codes(&refuted), ["E0504"]);
        // With a third variable in place of the length, the same clause is outside.
        assert_eq!(
            codes("pub fn g(x: u8, y: u8, z: u8)\n  requires x + y <= z\n{\n}"),
            ["E0503"]
        );
    }

    #[test]
    fn test_clauses_outside_the_fragment_are_routed() {
        let cases = [
            ("x % 2 == 0", "`%`"),
            ("x > 1 or x < 0", "`or`"),
            ("x != 3", "`!=`"),
            ("x * y > 3", "a product of variables"),
            ("2 * x > 3", "a coefficient other than 1 or -1"),
            ("x + x <= 3", "a coefficient other than 1 or -1"),
            ("x <= 2 * y", "a coefficient other than 1 or -1"),
            ("x + 2 * x <= 3", "a coefficient other than 1 or -1"),
            ("x * xs.len <= 9", "a coefficient other than 1 or -1"),
            ("x + y + z > 3", "more than two variables"),
            ("id(x) > 3", "a call"),
            ("not x > 3", "`not`"),
            ("c", "a value that is not a comparison"),
            ("c == true", "a value that is not an integer"),
            ("xs[0] > 3", "an array element"),
            (
                "[xs][0].len > 3",
                "a field of a value that is not a binding",
            ),
            ("x > 0 and x % 2 == 0", "`%`"),
            ("x % 2 == 0 and x > 0", "`%`"),
            ("-x > x / 2", "`/`"),
            (
                "x < todo(\"n\")",
                "an expression that is not linear arithmetic",
            ),
        ];
        for (clause, why) in cases {
            let src = format!(
                "pub fn id(v: u8) -> u8 = v\npub fn f(x: u8, y: u8, z: u8, c: bool, one: [1]u8, xs: [2]u8)\n  requires {}\n{{\n}}",
                clause
            );
            let d = diagnostics(&src);
            assert_eq!(d.len(), 1, "{}: {:?}", clause, d);
            assert_eq!(
                d[0].message,
                format!(
                    "`requires {}` lies outside the Tier-1 fragment, since it uses {}; mark `f` `@checked` to check it at run time, or `@prove` to make it a trusted axiom until `mn prove` runs",
                    clause, why
                ),
                "{}",
                clause
            );
            assert_eq!(d[0].fixes.len(), 2);
            assert_eq!(
                d[0].fixes[0].message,
                "mark `f` `@checked`: the clause becomes a run-time check"
            );
            assert_eq!(
                d[0].fixes[1].message,
                "mark `f` `@prove`: the clause becomes a trusted axiom until `mn prove` runs"
            );
            for (fix, attr) in d[0].fixes.iter().zip(["@checked", "@prove"]) {
                assert_eq!(fix.applicability, Applicability::Suggestion);
                let text = apply_fix(&module(&src), fix).unwrap();
                assert!(text.contains(&format!("{}\npub fn f(", attr)), "{}", text);
                assert_eq!(check_source(&text).err(), None, "{}", text);
            }
        }
        // Inside the fragment, in any arrangement.
        for clause in [
            "x < y",
            "xs.len > 0",
            "x + 1 <= y",
            "-x - y >= -400_i16",
            "x - y == 2 - 2",
            "x + x - x <= 3 * 4",
            "x <= 3 * 4 - 1",
            "x * 1 < y",
            "-x + x + y < z",
            "x - x + y + z > 0",
            "x + y <= x + 3",
            "x * one.len < y",
            "(2 - 1) * x < y",
            "x < y and y < z + 0",
        ] {
            let src = format!(
                "pub fn f(x: u8, y: u8, z: u8, one: [1]u8, xs: [2]u8)\n  requires {}\n{{\n}}",
                clause
            );
            assert_eq!(codes(&src), NONE, "{}", clause);
        }
        // `ensures` and `invariant` clauses are routed too, and an indented function keeps
        // its indentation in the fix.
        assert_eq!(
            codes("pub fn f(x: u8) -> u8\n  ensures result != 3\n= 4"),
            ["E0503"]
        );
        let inv = "pub fn f(n: u8) {\n  var i: u8 = 0\n  while i < n invariant i != 300_u16 {\n    i += 1\n  }\n}";
        assert_eq!(codes(inv), ["E0503"]);
        assert!(messages(inv)[0].starts_with("`invariant i != 300_u16` lies outside"));
        let indented = diagnostics("  pub fn f(x: u8)\n    requires x != 3\n  {\n  }");
        assert_eq!(indented[0].fixes[0].edits[0].replacement, "  @checked\n");
        assert_eq!(
            (
                indented[0].fixes[0].edits[0].span.line,
                indented[0].fixes[0].edits[0].span.col
            ),
            (2, 1)
        );
        // `@checked` keeps the clause as a run-time check, `@prove` as a trusted axiom: Tier 1
        // assumes it and proves it nowhere, at the definition or at a call.
        for attr in ["@checked", "@prove"] {
            let src = format!(
                "{}\npub fn half(x: u8) -> u8\n  requires x % 2 == 0\n  ensures result * 2 == x\n= x / 2\npub fn f(y: u8) -> u8 = half(y)\n{}\npub fn g(n: u8) -> u8 {{\n  var i: u8 = 0\n  while i < n invariant i != 300_u16 {{\n    i += 1\n  }}\n  i\n}}",
                attr, attr
            );
            assert_eq!(codes(&src), NONE, "{}", attr);
        }
        // A routed invariant is assumed at the head; the assumption is the trusted part.
        let assumed = "@prove\npub fn f(n: u8) -> u8[0..10] {\n  var i: u8 = 0\n  while i < n invariant i < 10 or i > 300_u16 {\n    i += 1\n  }\n  i\n}";
        assert_eq!(codes(assumed), NONE);
        // A routed `requires` of the function itself is assumed on entry.
        let entry = "@checked\npub fn f(x: u8) -> u8[0..10]\n  requires x < 10 or x > 300_u16\n= x";
        assert_eq!(codes(entry), NONE);
        // A callee's routed `ensures` is assumed after the call.
        let ensured = "@checked\npub fn small(x: u8) -> u8\n  ensures result < 5 or result > 300_u16\n= x\npub fn f(x: u8) -> u8[0..5] = small(x)";
        assert_eq!(codes(ensured), NONE);
    }

    #[test]
    fn test_guard_fixes_go_on_their_own_line() {
        // Before the statement, indented like it.
        let deep = "pub fn f(x: u8, c: bool) -> u8 {\n  if c {\n      val y: u8[0..10] = x\n      return y\n  }\n  0\n}";
        assert_eq!(
            repairs(deep),
            module("pub fn f(x: u8, c: bool) -> u8 {\n  if c {\n      guard x < 10 else { todo(\"x < 10 is false here\") }\n      val y: u8[0..10] = x\n      return y\n  }\n  0\n}")
        );
        // A statement that shares its line with a brace: the guard takes the line, the
        // statement moves to the next one.
        let shared = "pub fn f(x: u8, c: bool) -> u8[0..10] {\n  if c { return x }\n  0\n}";
        assert_eq!(
            repairs(shared),
            module("pub fn f(x: u8, c: bool) -> u8[0..10] {\n  if c { guard x < 10 else { todo(\"x < 10 is false here\") }\n  return x }\n  0\n}")
        );
        let edit = &diagnostics(shared)[0].fixes[0].edits[0];
        assert_eq!((edit.span.line, edit.span.col), (3, 10));
        // An expression body becomes a block.
        assert_eq!(
            repairs("pub fn f(x: u8) -> u8[0..10] = x"),
            module("pub fn f(x: u8) -> u8[0..10] {\n  guard x < 10 else { todo(\"x < 10 is false here\") }\n  x\n}")
        );
        assert_eq!(
            repairs("pub fn f(x: u8) -> u8[0..10]\n=\n  x"),
            module("pub fn f(x: u8) -> u8[0..10]\n{\n  guard x < 10 else { todo(\"x < 10 is false here\") }\n  x\n}")
        );
        assert_eq!(
            repairs("  pub fn f(x: u8) -> u8[0..10] = x"),
            module("  pub fn f(x: u8) -> u8[0..10] {\n    guard x < 10 else { todo(\"x < 10 is false here\") }\n    x\n  }")
        );
        // Without a result, the guard returns.
        let unit = "pub fn g(x: u8[0..10]) {\n}\npub fn f(x: u8) {\n  g(x)\n}";
        assert_eq!(
            repairs(unit),
            module("pub fn g(x: u8[0..10]) {\n}\npub fn f(x: u8) {\n  guard x < 10 else { todo(\"x < 10 is false here\") }\n  g(x)\n}")
        );
        // In a tab-indented block, a tab.
        assert!(
            fixed("pub fn f(x: u8) -> u8[0..10] {\n\treturn x\n}").contains("{\n\tguard x < 10")
        );
        // An obligation in a function's own `requires` has no statement to guard.
        let header = "pub fn g(x: u8) -> bool\n  requires x > 0\n= true\n@checked\npub fn f(y: u8)\n  requires g(y)\n{\n}";
        let d = diagnostics(header);
        assert_eq!(d[0].code, "E0504");
        assert!(d[0].fixes.is_empty());
    }

    #[test]
    fn test_a_guard_leaves_by_todo() {
        assert_eq!(
            guard_line("x < 3"),
            "guard x < 3 else { todo(\"x < 3 is false here\") }"
        );
        // A quote or a backslash, which no M1 clause has, is escaped in the reason.
        assert_eq!(
            guard_line(r#"a"b\c"#),
            r#"guard a"b\c else { todo("a\"b\\c is false here") }"#
        );
    }

    #[test]
    fn test_obligations_inside_a_loop_name_its_head_facts() {
        let src = "pub fn f(n: usize[0..=10], a: [10]u8) -> u8 {\n  var i: usize = 0\n  var t: u8[0..100] = 0\n  while i < n {\n    t = a[i]\n    i += 1\n  }\n  t\n}";
        let d = &diagnostics(src)[0];
        assert_eq!(d.code, "E0502");
        assert_eq!(
            d.message,
            "Tier 1 cannot rule out that `a[i]` is 100, outside `u8[0..100]`, the type of `t`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"
        );
        assert_eq!(d.related.len(), 1);
        assert_eq!(d.related[0].span.line, 5);
        assert_eq!(
            d.related[0].message,
            "at the head of this loop Tier 1 holds `i <= n`, and dropped `i < n`, which it cannot show inductive"
        );
        let always = "pub fn f(n: u8, a: [10]u8) -> u8 {\n  var t: u8[0..100] = 0\n  while true {\n    t = a[n]\n  }\n  t\n}";
        assert_eq!(
            diagnostics(always)[0].related[0].message,
            "at the head of this loop Tier 1 holds `true`"
        );
        let none_kept = "pub fn f(n: u8, a: [10]u8) -> u8 {\n  var t: u8[0..100] = 0\n  var i: u8 = 9\n  while i > n {\n    t = a[n]\n    i = n + 3\n  }\n  t\n}";
        assert_eq!(
            diagnostics(none_kept)[0].related[0].message,
            "at the head of this loop Tier 1 holds no candidate fact, and dropped `i > n`, `i >= n`, which it cannot show inductive"
        );
        // After the loop, no head is named.
        let after = "pub fn f(n: u8) -> u8[0..10] {\n  var i: u8 = 0\n  while i < n {\n    i += 1\n  }\n  i\n}";
        assert!(diagnostics(after)[0].related.is_empty());
    }

    #[test]
    fn test_mut_arguments_are_proven_at_the_call_and_on_the_way_back() {
        let bump = "pub fn bump(mut x: u8[0..10])\n  ensures x > 3\n{\n  x = 5\n}\n";
        // In: the place's value enters the parameter's refinement.
        let into = format!(
            "{}pub fn f(y: u8) {{\n  var z: u8 = y\n  bump(mut z)\n}}",
            bump
        );
        assert_eq!(codes(&into), ["E0502"]);
        // Back: the parameter's final value, which `ensures` bounds, enters the place's.
        let back = format!(
            "{}pub fn f() -> u8[4..10] {{\n  var z: u8 = 1\n  bump(mut z)\n  z\n}}",
            bump
        );
        assert_eq!(codes(&back), NONE);
        let narrow = format!(
            "{}pub fn f() -> u8 {{\n  var z: u8[0..5] = 1\n  bump(mut z)\n  z\n}}",
            bump
        );
        assert_eq!(
            messages(&narrow),
            ["Tier 1 cannot rule out that the value is 5, outside `u8[0..5]`, the type of `z`; it is what `bump` gives back, which no `guard` before the call can read, and an `ensures` of it can state"]
        );
        assert!(diagnostics(&narrow)[0].fixes.is_empty());
        // An element of an array passed as `mut`.
        let element = format!(
            "{}pub fn f() -> [2]u8 {{\n  var zs: [2]u8[0..5] = [1, 1]\n  bump(mut zs[0])\n  zs\n}}",
            bump
        );
        assert_eq!(codes(&element), ["E0502"]);
        // A function whose contract says nothing of its `mut` argument may change it to anything
        // of its type, whatever its body does.
        let opaque = "pub fn touch(mut x: u8) {\n  x = 1\n}\npub fn f() -> u8[0..5] {\n  var z: u8 = 1\n  touch(mut z)\n  z\n}";
        assert_eq!(codes(opaque), ["E0502"]);
        let opaque_element = "pub fn touch(mut x: u8) {\n  x = 1\n}\npub fn f() -> u8[0..5] {\n  var zs: [1]u8 = [1]\n  touch(mut zs[0])\n  3\n}";
        assert_eq!(codes(opaque_element), NONE);
        let array = "pub fn fill(mut xs: [2]u8[0..3]) {\n  xs[0] = 1\n}\npub fn f() -> [2]u8[0..3] {\n  var zs: [2]u8[0..3] = [0, 0]\n  fill(mut zs)\n  zs\n}";
        assert_eq!(codes(array), NONE);
        let read_only = "pub fn keep(x: u8) -> u8\n  ensures result == x\n= x\npub fn f(y: u8[0..5]) -> u8[0..5] = keep(y)";
        assert_eq!(codes(read_only), NONE);
    }

    /// A value is read when the reference interpreter reads it: an operator's left operand, a
    /// compound assignment's place and a struct literal's earlier field before what follows
    /// runs. The operands of `and` and `or`, and a `bool` scrutinee, change nothing
    /// (`core-calculus.md`, item 10): the forms that once tested what Tier 1 read of them, a
    /// right operand's change and a left operand read before it, are refused before Tier 1 runs.
    #[test]
    fn test_values_are_read_in_the_order_the_interpreter_reads_them() {
        let bump = "fn bump(mut x: u8) -> u8\n  ensures x == 9\n  ensures result == 0\n{\n  x = 9\n  0\n}\nfn zap(mut z: u8) -> u8\n  ensures z == 7\n  ensures result == 0\n{\n  z = 7\n  0\n}\n";
        let with = |f: &str| format!("{}{}", bump, f);
        for f in [
            "pub fn f() -> u8[9..=9] {\n  var x: u8 = 0\n  val y = x * 1 + bump(mut x)\n  y\n}",
            "pub fn f() -> u8[9..=9] {\n  var x: u8 = 0\n  x += bump(mut x)\n  x\n}",
            "pub struct P {\n  a: u8\n}\npub fn f(q: P) -> u8[9..=9] {\n  var p = q\n  p.a = 0\n  p.a += bump(mut p.a)\n  p.a\n}",
            "pub struct Q {\n  a: u8\n}\npub struct O {\n  p: u8\n  r: Q\n}\npub fn f() -> u8[9..=9] {\n  var x: u8 = 0\n  val o = O(p: x, r: Q(a: bump(mut x)))\n  o.p\n}",
        ] {
            assert_eq!(codes(&with(f)), ["E0502"], "{}", f);
        }
        for f in [
            "pub fn f() -> u8[0..=0] {\n  var x: u8 = 0\n  val k: u8 = match x == bump(mut x) {\n    true => 1\n    false => 0\n  }\n  k\n}",
            "pub fn f() -> u8[0..=0] {\n  var x: u8 = 0\n  _ = x == 0 and bump(mut x) == 0\n  x\n}",
            "pub fn f() -> u8[0..=0] {\n  var x: u8 = 0\n  _ = x != 0 or bump(mut x) != 0\n  x\n}",
            "pub fn f() -> u8[0..=0] {\n  var x: u8 = 0\n  val k: u8 = match x == 0 and bump(mut x) == 0 {\n    true => x\n    false => 0\n  }\n  k\n}",
            "pub fn f(i: u8) -> u8[0..4] {\n  var z: u8 = 0\n  val k: u8 = match i < 4 and bump(mut z) == 0 {\n    true => i\n    false => 0\n  }\n  k\n}",
            // Without the rule, Tier 1 read the inner `x == 0` after `bump` had made `x` 9,
            // concluded that `zap` always runs, and proved `z` 7 where the run leaves it 0.
            "pub fn f() -> u8[7..=7] {\n  var x: u8 = 0\n  var z: u8 = 0\n  _ = (x == 0 and bump(mut x) == 0) or zap(mut z) == 0\n  z\n}",
        ] {
            assert_eq!(codes(&with(f)), ["E0236"], "{}", f);
        }
        // A value that passes a binding `mut` is offered no `guard`, which would repeat the call
        // and change the binding again; one that does not is.
        for (f, does) in [
            ("pub fn f() -> u8[9..=9] {\n  var x: u8 = 0\n  x * 1 + bump(mut x)\n}", "`bump` changes `x`"),
            ("fn set9(mut xs: [2]u8) -> usize {\n  xs[0] = 9\n  0\n}\npub fn f() -> u8[0..=0] {\n  var xs: [2]u8 = [0, 0]\n  xs[set9(mut xs)]\n}", "`set9` changes `xs`"),
        ] {
            let d = diagnostics(&with(f));
            assert_eq!(d.len(), 1, "{}: {:?}", f, d);
            assert!(d[0].fixes.is_empty(), "{}: {:?}", f, d[0].fixes);
            assert!(
                d[0].message.ends_with(&format!("; {}, which a `guard` that repeats it would change again, so none is offered", does)),
                "{}",
                d[0].message
            );
        }
        let pure = diagnostics(&with(
            "fn same(x: u8) -> u8 = x\npub fn f(y: u8) -> u8[9..=9] {\n  y * 1 + same(y)\n}",
        ));
        // What it repeats changes nothing, but Tier 1 has two values of the two calls.
        assert!(
            pure[0].message.ends_with(crate::asked::BIND_IT),
            "{}",
            pure[0].message
        );
        // What the later operand leaves alone keeps its relations.
        for f in [
            "pub fn f() -> u8[9..=9] {\n  var x: u8 = 0\n  val y = bump(mut x) + x\n  y\n}",
            "pub fn f(a: u8[0..100]) -> u8[0..=0] {\n  var z: u8 = 0\n  val y = a + bump(mut z)\n  y - a\n}",
            "pub fn f(a: u8[0..100]) -> u8[0..=0] {\n  var x: u8 = a\n  var z: u8 = 0\n  x += bump(mut z)\n  x - a\n}",
        ] {
            assert_eq!(codes(&with(f)), NONE, "{}", f);
        }
    }

    /// A dividend smaller in magnitude than every divisor has a quotient of 0 and is its own
    /// remainder, a divisor beyond the octagon's reach and a negative one included; one that
    /// reaches the divisor's least magnitude, on either side, does not.
    #[test]
    fn test_a_dividend_below_every_divisor_has_a_quotient_of_0() {
        let far = "42535295865117307932921825928971026432";
        for f in [
            format!("pub fn f(x: u8) -> i128[-1..=1] = x / {}", far),
            format!("pub fn f(x: u8) -> i128[0..=0] = x / -{}", far),
            format!("pub fn f(x: u8) -> i128[0..=0] = x % {} - x", far),
            "pub fn f(x: i16[-254..=0], y: i16[255..=400]) -> i16[0..=0] = x / y".to_string(),
            "pub fn f(x: i16[0..=255], y: i16[-400..=-256]) -> i16[0..=0] = x / y".to_string(),
            "pub fn f(x: u16[0..=255], y: u16[256..=400]) -> u16[0..=0] = x % y - x".to_string(),
        ] {
            assert_eq!(codes(&f), NONE, "{}", f);
        }
        assert_eq!(
            messages("pub fn f(x: u16[0..=255], y: u16[255..=400]) -> u16[0..=0] = x / y"),
            ["Tier 1 cannot rule out that `x / y` is 1, outside `u16[0..=0]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        assert_eq!(
            messages("pub fn f(x: i16[-255..=0], y: i16[255..=400]) -> i16[0..=0] = x / y"),
            ["Tier 1 cannot rule out that `x / y` is -1, outside `i16[0..=0]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        // A dividend of no bound may reach any divisor.
        assert_eq!(
            codes(&format!("pub fn f(x: i128) -> i128[0..=0] = x / {}", far)),
            ["E0502"]
        );
    }

    /// A bound past the domain's limit is weakened to the nearest the domain holds, and is never
    /// read as no bound on the other side: a product of two values near 2^63 is at least
    /// 2^125 or so, with no upper bound, so a quotient of it by any `u64` is at least 2^61, and
    /// what it divides is not proven small; and less any `u128` it has no lower bound, so it
    /// is not proven positive, nor outside `u64`. Each obligation these values enter stays a
    /// run-time check, and no narrowing of them is said to trap always.
    #[test]
    fn test_a_bound_past_the_domain_is_never_read_as_none() {
        let near = "9223372036854775808..=18446744073709551615";
        let checks = |src: &str| -> Vec<(ObligationKind, bool)> {
            assert_eq!(codes(src), NONE, "{}", src);
            obligations(src)
                .into_iter()
                .map(|(kind, _, proven)| (kind, proven))
                .collect()
        };
        // The index `n / (x * y / z)` may be anything up to 7: neither it nor its narrowing
        // into `usize`... into `[1]u8`'s one element is proven.
        let quotient = format!(
            "pub fn t(x: u64[{near}], y: u64[{near}], z: u64, n: u64) -> u8 {{\n  val xs: [1]u8 = [9]\n  val j: usize = n / (x * y / z)\n  xs[j]\n}}"
        );
        assert!(
            checks(&quotient).contains(&(ObligationKind::Index, false)),
            "{:?}",
            checks(&quotient)
        );
        // `x * y / z` may be 1, for `z` of 2^126: its narrowing into `u8` may not trap.
        let narrowed =
            format!("pub fn g2(x: u128[{near}], y: u128[{near}], z: u128) -> u8 = x * y / z");
        assert!(
            checks(&narrowed).contains(&(ObligationKind::Range, false)),
            "{:?}",
            checks(&narrowed)
        );
        // `x * y - z` may be zero or 44: the divisor is not proven non-zero, and the quotient's
        // narrowing is not proven.
        let difference = format!(
            "pub fn h(x: u128[{near}], y: u128[{near}], z: u128, n: u128) -> u8 {{\n  val r: u8 = n / (x * y - z)\n  r\n}}"
        );
        let found = checks(&difference);
        assert!(
            found.contains(&(ObligationKind::Divisor, false)),
            "{:?}",
            found
        );
        assert!(
            found.contains(&(ObligationKind::Range, false)),
            "{:?}",
            found
        );
        // `x * y - z` may fit `u64`: its narrowing does not always trap.
        let fits = format!(
            "pub fn fits(x: u128[{near}], y: u128[{near}], z: u128) -> u64 {{\n  val w: u64 = x * y - z\n  w\n}}"
        );
        assert!(
            checks(&fits).contains(&(ObligationKind::Range, false)),
            "{:?}",
            checks(&fits)
        );
        // A remainder of two values of no bound has none either, so a quotient of it is not
        // proven small.
        let remainder = "pub fn r(x: i128, y: i128) -> i8[-1..=1] = x % y / 42535295865117307932921825928971026431";
        assert_eq!(codes(remainder), ["E0502"], "{}", remainder);
    }

    /// A divisor that is zero traps, so where a division runs its divisor is not zero: one whose
    /// range only touches zero, as an unsigned type's does, keeps the quotient on the dividend's
    /// side of zero, or across it for a negative divisor. A valuation Tier 1 cannot rule out is
    /// then no value outside the quotient's type, such as -1 for an unsigned one (Engineering
    /// Guardrail #1). A divisor of either sign still gives a quotient of either.
    #[test]
    fn test_a_divisor_that_touches_zero_keeps_the_quotients_sign() {
        for f in [
            "pub fn f(x: u8[0..=9], y: usize) -> usize[0..=9] = x / y",
            "pub fn f(x: i8[-9..=-1], y: u8) -> i8[-9..=0] = x / y",
            "pub fn f(x: u8[0..=9], y: i16[-400..=0]) -> i16[-9..=0] = x / y",
            "pub fn f(x: i8[-9..=-1], y: i16[-400..=0]) -> i16[0..=9] = x / y",
            // The scrutinee of a `match` is narrowed into its type, which Tier 1 proves.
            "pub fn f(p: usize) -> u32 {\n  match 9 / p {\n    0 => 1\n    _ => 2\n  }\n}",
        ] {
            assert_eq!(codes(f), NONE, "{}", f);
        }
        assert_eq!(
            messages("pub fn f(x: u8[0..=9], y: usize) -> usize[0..=8] = x / y"),
            ["Tier 1 cannot rule out that `x / y` is 9, outside `usize[0..=8]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        assert_eq!(
            messages("pub fn f(x: u8[0..=9], y: i16[-400..=0]) -> i16[-8..=0] = x / y"),
            ["Tier 1 cannot rule out that `x / y` is -9, outside `i16[-8..=0]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        assert_eq!(
            messages("pub fn f(x: u8[0..=9], y: i8) -> i16[0..=9] = x / y"),
            ["Tier 1 cannot rule out that `x / y` is -1, outside `i16[0..=9]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
    }

    /// A `guard` Tier 1 prescribes compares a literal with an operand whose type may not hold
    /// it: a refinement's bound beside an exact difference, a callee's clause written over an
    /// argument of a narrower type or a returned value of one. A compared literal takes the
    /// other operand's type (`core-calculus.md`, item 5), so such a literal states its own,
    /// the place's or the smallest standard type that holds it, and the guard compares exactly
    /// what the obligation did; applied, it checks, where without the suffix it would be `E0233`. A
    /// literal the operand's type holds keeps its plain spelling.
    #[test]
    fn test_a_prescribed_guard_states_the_type_of_a_literal_its_operand_does_not_hold() {
        for (f, guard) in [
            (
                "pub fn f(x: u8, y: u8) -> i8[-5..5] = x - y",
                "x - y >= -5_i8 and x - y < 5",
            ),
            (
                "fn big(w: u16) -> u16\n  requires w > 300\n= w\npub fn f(x: u8) -> u16 = big(x)",
                "x > 300_u16",
            ),
            (
                "fn small(w: i16) -> i16\n  requires w > -300\n= w\npub fn f(x: u8, y: u8) -> i16 = small(x - y - 200)",
                "x - y - 200 > -300_i16",
            ),
            (
                "pub fn f(x: u8) -> u16\n  ensures result > 300\n= x",
                "x > 300_u16",
            ),
            (
                "fn big(w: u16) -> u16\n  requires w > 30\n= w\npub fn f(x: u8) -> u16 = big(x)",
                "x > 30",
            ),
            // A suffixed literal gives the operand its type: `x + 0_u16` is a `u16`.
            (
                "fn big(w: u16) -> u16
  requires w + 0_u16 > 300
= w
pub fn f(x: u8) -> u16 = big(x)",
                "x + 0_u16 > 300",
            ),
            // A struct literal's field is its value, of the value's type.
            (
                "pub struct P {
  a: u8
  b: u16
}
fn needs(i: P) -> u16
  requires i.b > 300
= i.b
pub fn f(x: u8, y: u16) -> u16 = needs(P(a: x, b: y))",
                "y > 300",
            ),
            // A literal that comes in as an argument takes its parameter's type, on either
            // side; an expression of literals alone in the clause is written as its value.
            (
                "fn g(a: u16, b: u16) -> u16\n  requires a < b\n= a\npub fn f(x: u8, y: u8) -> u16 = g(x + y, 300)",
                "x + y < 300_u16",
            ),
            (
                "fn g(a: u16, b: u16) -> u16\n  requires a < b\n= a\npub fn f(x: u8, y: u8) -> u16 = g(300, x + y)",
                "300_u16 < x + y",
            ),
            (
                "fn h(a: i16, b: i16) -> i16\n  requires a > b\n= a\npub fn f(x: u8, y: u8) -> i16 = h(x - y, -100)",
                "x - y > -100_i16",
            ),
            (
                "fn r(a: u16) -> u16\n  requires a <= 100 + 200\n= a\npub fn f(x: u8, y: u8) -> u16 = r(x + y)",
                "x + y <= 300_u16",
            ),
            (
                "fn s(a: i16) -> i16\n  requires a < 0 - 200\n= a\npub fn f(x: u8) -> i16 = s(x)",
                "x < -200_i16",
            ),
            (
                "pub fn f(x: u8, y: u8) -> u16\n  ensures result <= 100 + 200\n= x + y",
                "x + y <= 300_u16",
            ),
            // A returned value of literals alone comes in as `result`, in the result's type;
            // one of a type is written as it stands.
            (
                "pub fn f(x: u8) -> u16\n  ensures result < x + 100\n= 100 + 200",
                "300_u16 < x + 100",
            ),
            (
                "pub fn f(x: u8) -> u16\n  ensures result < x + 100\n= x + 200",
                "x + 200 < x + 100",
            ),
            // A refinement's bound that names a parameter a literal is passed as is that value.
            (
                "fn take(n: u16, x: u16[0..n]) -> u16 = x\npub fn f(x: u8, y: u8) -> u16 = take(300, x + y)",
                "x + y < 300_u16",
            ),
            (
                "fn take(n: u16, x: u16[0..n]) -> u16 = x\npub fn f(x: u8, y: u8) -> u16 = take(100 + 200, x + y)",
                "x + y < 300_u16",
            ),
        ] {
            let text = module(f);
            let d = diagnostics(f);
            assert_eq!(d.len(), 1, "{}: {:?}", f, d);
            let fix = &d[0].fixes[0];
            assert!(
                fix.message.contains(&format!("guard {} else", guard)),
                "{}: {}",
                f,
                fix.message
            );
            let applied = apply_fix(&text, fix).unwrap();
            assert!(
                crate::check_program(&applied).is_ok(),
                "{}: {:?}",
                applied,
                crate::check_program(&applied).err()
            );
        }
    }

    /// A bit operation, a shift or `~` over literals alone works in the type its literals
    /// take, the other operands' or `i64`, never the place's (`core-calculus.md`, item 5),
    /// and Tier 1 follows it there: `~3` alone is -4, so a `match` reads it within `i64` and
    /// a narrowing of it into a `u8` always traps (`E0508`); beside a `u8` it is 252; a
    /// literal shifted is an `i64`, so `1 << 7` is 128 and fits a `u8`, and `1 << 8` into
    /// a `u8` always traps where it lands.
    #[test]
    fn test_literals_under_a_bit_operation_have_the_type_they_take() {
        for f in [
            "pub fn f() -> u8 = match ~3 {\n  -4 => 1\n  _ => 2\n}",
            "pub fn f() -> i64[-4..=-4] {\n  val m = ~3\n  m\n}",
            "pub fn f() -> u8[252..=252] {\n  val m: u8 = ~3_u8\n  m\n}",
            "pub fn f(a: u8) -> u16[0..=255] = a & ~3",
            "pub fn f(a: u8[0..=3]) -> u16[252..=255] = a + ~3",
            "pub fn f() -> u8[128..=128] = 1 << 7",
            "pub fn f() -> u8 = -1 & 255",
            "pub fn f(a: u8) -> u8 {\n  var m: u8 = a\n  m &= ~1\n  m\n}",
        ] {
            assert_eq!(codes(f), NONE, "{}", f);
        }
        for f in [
            "pub fn f() -> u8 {\n  val m: u8 = ~3\n  m\n}",
            "pub fn f() -> i8 = 1 << 7",
            "pub fn f() -> u8 = 1 << 8",
            "pub fn f() -> [2]u8 = [~3, 1]",
            "fn mask(m: u8) -> u8 = m\npub fn f() -> u8 = mask(~3)",
        ] {
            assert_eq!(codes(f), ["E0508"], "{}", f);
        }
        assert_eq!(
            messages("pub fn f() -> u8[0..=251] {\n  val m: u8 = ~3_u8\n  m\n}"),
            ["Tier 1 cannot rule out `m = 252`, outside `u8[0..=251]`, the type of the result of `f`"]
        );
    }

    /// An `E0508` of `~` of a literal offers, as a suggestion, since it changes the
    /// value (Norman, 2026-12-22), the literal written with the place's type, and once applied the
    /// module checks: `~3` into a `u8` becomes `~3_u8`,
    /// at a binding, an argument, a field, an element, a result and an assignment, in a hex
    /// literal too. No such fix is offered where the literal does not lie in the type, nor
    /// for a value of another form, whose suffix would not keep it within the type.
    #[test]
    fn test_a_narrowing_of_literals_alone_is_fixed_by_their_suffix() {
        let decls = "struct P {\n  m: u8\n}\nfn mask(m: u8) -> u8 = m\n";
        // Each case, and the text its fix writes, none where it has no fix. Only a fix known to
        // check is offered (Norman's decision on self-verifying fixes, 2026-11-15).
        for (f, fixed) in [
            (
                "pub fn f() -> u8 {\n  val m: u8 = ~3\n  m\n}",
                "val m: u8 = ~3_u8",
            ),
            ("pub fn f() -> u8 = mask(~3)", "mask(~3_u8)"),
            ("pub fn f() -> u8 = P(m: ~3).m", "P(m: ~3_u8)"),
            ("pub fn f() -> [2]u8 = [~3, 1]", "[~3_u8, 1]"),
            ("pub fn f() -> u8 = ~0", "~0_u8"),
            (
                "pub fn f() -> u16 {\n  var m: u16 = 0\n  m = ~0x0F\n  m\n}",
                "m = ~0x0F_u16",
            ),
            ("pub fn f() -> u8 = ~255", "~255_u8"),
            ("pub fn f() -> i8 = ~127 - 1", ""),
            ("pub fn f() -> u8 = ~256", ""),
            ("pub fn f() -> i8 = ~-129", ""),
            ("pub fn f() -> u8 = ~3_i8", ""),
            // Any other expression of literals alone gets none, at a result, a binding and an
            // argument alike: `~(1_u8 << 1) - 1` is 252 and still fails in `u8[0..=252]`.
            ("pub fn f() -> u8 = ~3 + 1", ""),
            ("pub fn f() -> u8 = ~3 | 1", ""),
            ("pub fn f() -> u8 = -1 + 0", ""),
            ("pub fn f() -> u8[0..=252] = ~(1 << 1) - 1", ""),
            (
                "pub fn f() -> u8 {
  val m: u8[0..=252] = ~(1 << 1) - 1
  m
}",
                "",
            ),
            // A refinement the suffix's value leaves gets no fix, nor one whose bound is a name;
            // one it lies in does.
            ("pub fn f() -> u8[0..10] = ~3", ""),
            ("pub fn f() -> u8[200..=255] = ~3", "~3_u8"),
            ("pub fn f() -> u8[0..252] = ~3", ""),
            ("pub fn f() -> u8[0..253] = ~3", "~3_u8"),
            ("pub fn f(n: u8) -> u8[0..n] = ~3", ""),
            // An argument keeps its parameter's refinement in view, as a result does.
            (
                "fn take(x: u8[0..10]) -> u8 = x
pub fn f() -> u8 = take(~3)",
                "",
            ),
            (
                "fn take(x: u8[200..=255]) -> u8 = x
pub fn f() -> u8 = take(~3)",
                "take(~3_u8)",
            ),
            // An argument gets only a fix known to check.
            (
                "fn take(n: u8, x: u8[0..n]) -> u8 = x
pub fn f(n: u8) -> u8 = take(n, ~3)",
                "",
            ),
            (
                "fn take(x: u8[0..=252]) -> u8 = x
pub fn f() -> u8 = take(~(1 << 1) - 1)",
                "",
            ),
        ] {
            let src = format!("{}{}", decls, f);
            let text = module(&src);
            let d = diagnostics(&src);
            assert_eq!(d.len(), 1, "{}: {:?}", f, d);
            assert_eq!(d[0].code, "E0508", "{}", f);
            if fixed.is_empty() {
                assert!(d[0].fixes.is_empty(), "{}: {:?}", f, d[0].fixes);
                continue;
            }
            let fix = &d[0].fixes[0];
            assert_eq!(fix.applicability, Applicability::Suggestion, "{}", f);
            let applied = apply_fix(&text, fix).unwrap();
            assert!(applied.contains(fixed), "{}: {}", f, applied);
            let left = crate::check_program(&applied).err().unwrap_or_default();
            assert!(left.is_empty(), "{}: {:?}", applied, left);
        }
        assert_eq!(
            messages("pub fn f() -> u8 = ~3")[0],
            "Tier 1 proves `~3` is at most -4 here, outside `u8` (0 to 255), so this narrowing always traps"
        );
        // An argument names its expression.
        assert_eq!(
            messages(&format!("{}pub fn f() -> u8 = mask(~3 | 1)", decls))[0],
            "Tier 1 proves `~3 | 1` is at most -3 here, outside `u8` (0 to 255), so this narrowing always traps"
        );
        assert_eq!(
            diagnostics("pub fn f() -> u8 = ~3")[0].fixes[0].message,
            "write the literal as `u8`, `3_u8`, so that `~` works in it"
        );
    }

    /// Where a division runs its divisor is at least 1 in magnitude, so the quotient is no
    /// larger than its dividend: by a divisor whose range only touches zero it lies within the
    /// dividend's bounds over the rest of that range, and the remainder below that range's
    /// greatest magnitude; by one whose range crosses zero it lies between the dividend's
    /// greatest magnitude and its negation. Each bound is the tightest: Tier 1 cannot rule out
    /// the value at it.
    #[test]
    fn test_a_quotient_is_no_larger_than_its_dividend() {
        for f in [
            "pub fn f(x: u8[10..=20], y: u8[0..=3]) -> u8[3..=20] = x / y",
            "pub fn f(x: i8[-20..=-10], y: i8[-3..=0]) -> i8[3..=20] = x / y",
            "pub fn f(x: i8[-20..=-10], y: u8[0..=3]) -> i8[-20..=-3] = x / y",
            "pub fn f(x: i8[-100..=100], y: i8[-3..=3]) -> i8[-100..=100] = x / y",
            "pub fn f(x: i8[-100..=50], y: i8[-3..=3]) -> i8[-100..=100] = x / y",
            "pub fn f(x: u8, y: u8[0..=8]) -> u8[0..=7] = x % y",
            "pub fn f(x: i8[-128..=-1], y: i8[-8..=0]) -> i8[-7..=0] = x % y",
        ] {
            assert_eq!(codes(f), NONE, "{}", f);
        }
        for (f, e, v, t) in [
            (
                "pub fn f(x: u8[10..=20], y: u8[0..=3]) -> u8[4..=20] = x / y",
                "x / y",
                "3",
                "u8[4..=20]",
            ),
            (
                "pub fn f(x: u8[10..=20], y: u8[0..=3]) -> u8[3..=19] = x / y",
                "x / y",
                "20",
                "u8[3..=19]",
            ),
            (
                "pub fn f(x: i8[-20..=-10], y: i8[-3..=0]) -> i8[3..=19] = x / y",
                "x / y",
                "20",
                "i8[3..=19]",
            ),
            (
                "pub fn f(x: i8[-100..=50], y: i8[-3..=3]) -> i8[-100..=99] = x / y",
                "x / y",
                "100",
                "i8[-100..=99]",
            ),
            (
                "pub fn f(x: i8[-100..=50], y: i8[-3..=3]) -> i8[-99..=100] = x / y",
                "x / y",
                "-100",
                "i8[-99..=100]",
            ),
            (
                "pub fn f(x: u8, y: u8[0..=8]) -> u8[0..=6] = x % y",
                "x % y",
                "7",
                "u8[0..=6]",
            ),
        ] {
            assert_eq!(
                messages(f),
                [format!(
                    "Tier 1 cannot rule out that `{}` is {}, outside `{}`, the type of the result of `f`{}",
                    e, v, t, crate::asked::BIND_IT
                )],
                "{}",
                f
            );
        }
    }

    /// `~x` lies within the type of `x`, which `x` is narrowed into first, whatever Tier 1
    /// knows of `x`: a value of no linear form, such as a shift's, still gives one within the
    /// type, and no valuation of it lies outside, such as -1 for an unsigned type (Engineering
    /// Guardrail #1).
    #[test]
    fn test_a_complement_lies_within_its_operands_type() {
        for f in [
            "pub fn f(x: u8, k: u8) -> u16[0..=255] = ~(x >> k)",
            "pub fn f(x: i8, k: u8) -> i16[-128..=127] = ~(x >> k)",
            // The scrutinee of a `match` is narrowed into its type, which Tier 1 proves.
            "pub fn f(p: u8) -> u8 {\n  match ~(18446744073709551615_u64 >> p) {\n    0 => 1\n    _ => 2\n  }\n}",
            // A sum that may leave its type is narrowed before `~` applies, so its linear
            // form bounds `~` only within the type.
            "pub fn f(v: u8) -> u8 {\n  match ~(v + 255_u8) {\n    0 => 1\n    _ => 2\n  }\n}",
            "pub fn f(v: u8) -> u16[0..=0] = ~(v + 255_u8)",
            // One that stays within its type keeps its linear form: `~v` is `255 - v`, and
            // `-v - 1` in a signed type, which only the relation to `v` proves.
            "pub fn f(v: u8[3..=5]) -> u8[250..=252] = ~v",
            "pub fn f(v: u8) -> u8\n  ensures result + v == 255\n= ~v",
            "pub fn f(v: i8) -> i8\n  ensures result + v == -1\n= ~v",
        ] {
            assert_eq!(codes(f), NONE, "{}", f);
        }
        assert_eq!(
            messages("pub fn f(x: u8, k: u8) -> u16[0..=254] = ~(x >> k)"),
            ["Tier 1 cannot rule out that `~(x >> k)` is 255, outside `u16[0..=254]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        assert_eq!(
            messages("pub fn f(x: i8, k: u8) -> i16[-127..=127] = ~(x >> k)"),
            ["Tier 1 cannot rule out that `~(x >> k)` is -128, outside `i16[-127..=127]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
    }

    /// A condition that changes state stops the compile in every build with an internal error
    /// naming the function, the condition and the binding (`Fx::decide`): the checker refuses
    /// it (`E0236`), and `with_fx` runs Tier 1 past the checker's errors to plant one, as a
    /// future change to the checker might let one through. A `guard`'s condition here, and an
    /// `if`'s and a loop's in the tests after it.
    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the condition at 8:9 changes `i`, and a condition changes nothing"
    )]
    fn test_a_guard_condition_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(n: u8) -> u8 {\n  var i = n\n  guard next(mut i) > 3 else {\n    return 0\n  }\n  i\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the condition at 8:19 changes `i`, and a condition changes nothing"
    )]
    fn test_an_if_condition_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(n: u8) -> u8 {\n  var i = n\n  val k: u8 = if (if n > 3 {\n    i = 0\n    true\n  } else {\n    false\n  }) {\n    1\n  } else {\n    0\n  }\n  k + i\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the condition at 9:9 changes `i`, and a condition changes nothing"
    )]
    fn test_a_loop_condition_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(n: u8) -> u8 {\n  var i = n\n  var r: u8 = 0\n  while next(mut i) > 0 and r < 8 {\n    r += 1\n  }\n  r\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    /// The same for a loop's `invariant` and its `decreases`, clauses that the loop's statement
    /// checks before its analysis reads them.
    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the clause at 10:15 changes `i`, and a condition changes nothing"
    )]
    fn test_a_loop_invariant_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(n: u8) -> u8 {\n  var i = n\n  var r: u8 = 0\n  while r < 8\n    invariant next(mut i) >= 0\n  {\n    r += 1\n  }\n  r\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the clause at 10:15 changes `i`, and a condition changes nothing"
    )]
    fn test_a_loop_measure_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(n: u8) -> u8 {\n  var i = n\n  var r: u8 = 0\n  while r < 8\n    decreases next(mut i)\n  {\n    r += 1\n  }\n  r\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    /// The same for a `bool` scrutinee, a clause and the right operand of an `and` in a value.
    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the condition at 8:21 changes `i`, and a condition changes nothing"
    )]
    fn test_a_bool_scrutinee_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(n: u8) -> u8 {\n  var i = n\n  val k: u8 = match next(mut i) > 3 {\n    true => 1\n    false => 0\n  }\n  k + i\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the clause at 7:12 changes `n`, and a condition changes nothing"
    )]
    fn test_a_clause_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(mut n: u8) -> u8\n  requires next(mut n) > 0\n= n";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    /// A jump that reaches no loop Tier 1 is in, here a `break` in a `requires` that the
    /// checker refuses (`E0237`), stops the compile rather than dropping the state it leaves with.
    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the jump at 4:5 reaches no loop Tier 1 is in"
    )]
    fn test_a_jump_that_reaches_no_loop_stops_the_compile() {
        let src = "pub fn f(b: bool, n: u8) -> u8\n  requires (if b {\n    break\n    true\n  } else {\n    true\n  })\n{\n  n\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    #[test]
    #[should_panic(
        expected = "internal error: in `f`, the right operand at 8:21 changes `i`, and a condition changes nothing"
    )]
    fn test_an_operand_that_changes_state_stops_the_compile() {
        let src = "fn next(mut i: u8) -> u8 {\n  i = i / 2\n  i\n}\npub fn f(n: u8) -> bool {\n  var i = n\n  val c = n > 3 and next(mut i) > 0\n  c\n}";
        with_fx(src, |fx, st| fx.body(&mut st.copy(&mut Steps::default())));
    }

    /// A binding a condition declares itself, in a block of an `if` or a pattern of a `match`
    /// inside it, is its own: the condition changes nothing outside it (`Fx::decide`).
    #[test]
    fn test_a_condition_declares_bindings_of_its_own() {
        let with = |f: &str| format!("{}{}", READING, f);
        for f in [
            "pub fn f(c: bool) -> u8 {\n  var k: u8 = 0\n  if (if c {\n    val t: u8 = 1\n    t > 0\n  } else {\n    false\n  }) {\n    k = 1\n  }\n  k\n}",
            "pub fn f(r: Reading) -> u8 {\n  var k: u8 = 0\n  while k < 3 and (match r {\n    Reading.Level(n: n, m: _) => n > 0\n    Reading.Missing => false\n  }) {\n    k += 1\n  }\n  k\n}",
        ] {
            assert_eq!(codes(&with(f)), NONE, "{}", f);
        }
    }

    /// A loop changes at its head what its body passes `mut` or assigns, a struct's field
    /// included: there it keeps only its type and refinement; and a call in the condition reports
    /// a failure once. A condition itself changes nothing (`core-calculus.md`, item 10): one that
    /// passes a binding `mut` is refused before Tier 1 runs.
    #[test]
    fn test_a_loop_changes_at_its_head_what_its_body_passes_mut() {
        let decls = "pub struct P {\n  a: u8\n}\nfn bump(mut x: u8) -> u8\n  ensures x == 9\n{\n  x = 9\n  0\n}\nfn touch(mut p: P) -> u8 {\n  p.a = 9\n  0\n}\nfn take0(x: u8) -> u8[0..=0]\n  requires x == 0\n= x\n";
        let with = |f: &str| format!("{}{}", decls, f);
        let changed_by_the_body = [
            "pub fn f() -> u8 {\n  var x: u8 = 0\n  var i: u8 = 0\n  while take0(x) == 0 and i < 2\n    decreases 2 - i\n  {\n    _ = bump(mut x)\n    i += 1\n  }\n  i\n}",
            "pub fn f(q: P) -> u8 {\n  var p = q\n  p.a = 0\n  var i: u8 = 0\n  while take0(p.a) == 0 and i < 2\n    decreases 2 - i\n  {\n    _ = touch(mut p)\n    i += 1\n  }\n  i\n}",
            "pub fn f() -> u8 {\n  var x: u8 = 0\n  var i: u8 = 0\n  while take0(x) == 0 and i < 2\n    decreases 2 - i\n  {\n    x = 1\n    i += 1\n  }\n  i\n}",
        ];
        for f in changed_by_the_body {
            assert_eq!(codes(&with(f)), ["E0504"], "{}", f);
        }
        for f in [
            "pub fn f() -> u8 {\n  var x: u8 = 0\n  var i: u8 = 0\n  while i < 2 and take0(x) == 0 and bump(mut x) == 0\n    decreases 2 - i\n  {\n    i += 1\n  }\n  i\n}",
            "pub fn f(q: P) -> u8 {\n  var p = q\n  p.a = 0\n  var i: u8 = 0\n  while i < 2 and take0(p.a) == 0 and touch(mut p) == 0\n    decreases 2 - i\n  {\n    i += 1\n  }\n  i\n}",
        ] {
            assert_eq!(codes(&with(f)), ["E0236"], "{}", f);
        }
        // There a `guard` before the loop would not hold at a later round: none is offered.
        for f in changed_by_the_body {
            let d = diagnostics(&with(f));
            assert!(d[0].fixes.is_empty(), "{}: {:?}", f, d[0].fixes);
            assert!(
                d[0].message.ends_with("; this loop changes what it reads, so a `guard` before the loop would not hold at a later round, and none is offered"),
                "{}",
                d[0].message
            );
        }
        // Over what the loop leaves alone, the guard before it holds at every round, and
        // proves the clause once applied.
        let alone = with("pub fn f(x: u8) -> u8 {\n  var i: u8 = 0\n  while take0(x) == 0 and i < 2\n    decreases 2 - i\n  {\n    i += 1\n  }\n  i\n}");
        assert!(diagnostics(&alone)[0].fixes[0]
            .message
            .contains("guard x == 0 else"));
        repairs(&alone);
        // A condition that changes nothing keeps what holds before the loop.
        assert_eq!(
            codes(&with("pub fn f() -> u8 {\n  val x: u8 = 0\n  var i: u8 = 0\n  while i < 2 and take0(x) == 0\n    decreases 2 - i\n  {\n    i += 1\n  }\n  i\n}")),
            NONE
        );
    }

    #[test]
    fn test_arrays_carry_the_bounds_of_their_elements() {
        for src in [
            "pub fn f(xs: [4]u8[0..10], i: usize[0..4]) -> u8[0..10] = xs[i]",
            "pub fn f(i: usize[0..2]) -> u8[0..10] = [3, 9][i]",
            "pub fn f(i: usize[0..2]) -> u8[0..10] = [7; 2][i]",
            "pub fn f(c: bool) -> [2]u8[0..10] = if c { [1, 2] } else { [3, 9] }",
            "pub fn f(xs: [2][3]u8[0..10]) -> u8[0..10] = xs[1][2]",
            "pub fn g() -> [2]u8[0..10] = [1, 2]\npub fn f() -> u8[0..10] = g()[0]",
            "pub fn f(xs: [2]u8[0..10]) -> [2]u8[0..10] = xs",
            "pub fn f() -> [2]u8[0..10] = [5; 2]",
            "pub fn f(c: bool) -> [2]u8[0..10] = if c { [1, 2] } else { todo(\"later\") }",
            "pub fn f(c: bool) -> [2]u8[0..10] = if c { todo(\"later\") } else { [1, 2] }",
            "pub fn f(n: usize, xs: [2]usize[0..n]) -> usize[0..n] = xs[0]",
            "pub fn f(xs: [2]u8) -> u8[0..=255] = xs[0]",
            "pub fn g(n: usize) -> [2]usize[0..=n] = todo(\"later\")\npub fn f() -> usize[0..=3] = g(3)[1]",
        ] {
            assert_eq!(codes(src), NONE, "{}", src);
        }
        for src in [
            "pub fn f(xs: [4]u8, i: usize[0..4]) -> u8[0..10] = xs[i]",
            "pub fn f(i: usize[0..2]) -> u8[0..9] = [3, 9][i]",
            "pub fn f(xs: [2]u8) -> [2]u8[0..10] = xs",
            "pub fn f() -> [2]u8[0..10] = [12; 2]",
            "pub fn f(xs: [2][3]u8[0..10]) -> u8[0..9] = xs[1][2]",
            "pub fn f(c: bool) -> [2]u8[0..9] = if c { [1, 2] } else { [3, 9] }",
            "pub fn f(c: bool, i: usize[0..2]) -> u8[0..10] {\n  val xs = if c { [1, 2] } else { [3, 9] }\n  xs[i]\n}",
        ] {
            assert_eq!(codes(src), ["E0502"], "{}", src);
        }
        assert_eq!(
            messages("pub fn f(xs: [2]u8) -> [2]u8[0..10] = xs"),
            ["Tier 1 cannot rule out that the value is 10, outside `u8[0..10]`, the type of each element of the result of `f`; Tier 1 follows no element of an array, so no `guard` it can use states it"]
        );
    }

    #[test]
    fn test_contracts_are_used_modularly() {
        // The callee's body could prove more; Tier 1 reads only its header.
        let src = "pub fn three() -> u8 = 3\npub fn f() -> u8[0..5] = three()";
        assert_eq!(codes(src), ["E0502"]);
        let stated =
            "pub fn three() -> u8\n  ensures result == 3\n= 3\npub fn f() -> u8[0..5] = three()";
        assert_eq!(codes(stated), NONE);
        let refined = "pub fn three() -> u8[3..=3] = 3\npub fn f() -> u8[0..5] = three()";
        assert_eq!(codes(refined), NONE);
        // Recursion uses the function's own contract.
        let rec = "pub fn down(n: u8) -> u8\n  ensures result == 0\n{\n  if n == 0 {\n    return 0\n  }\n  down(n - 1)\n}";
        assert_eq!(codes(rec), NONE);
        // A callee's `requires` about an array length, and a callee whose result its contract
        // does not bound.
        let len = "pub fn first(xs: [3]u8)\n  requires xs.len > 2\n{\n}\npub fn f(ys: [3]u8) {\n  first(ys)\n}";
        assert_eq!(codes(len), NONE);
        let short = "pub fn first(xs: [3]u8)\n  requires xs.len > 3\n{\n}\npub fn f(ys: [3]u8) {\n  first(ys)\n}";
        assert_eq!(codes(short), ["E0504"]);
        let opaque = "pub fn ext(x: u8) -> u8 = x\npub fn f(x: u8) -> u8[0..5] = ext(x)";
        assert_eq!(codes(opaque), ["E0502"]);
        // The facts of the callee's `ensures` relate its result to the caller's bindings.
        let rel = "pub fn more(x: u8[0..200]) -> u8\n  ensures result > x and result <= x + 5\n= x + 1\npub fn f(y: u8[0..10]) -> u8[1..16] = more(y)";
        assert_eq!(codes(rel), NONE);
        let negated = "pub fn g(a: i8) -> i8\n  ensures -result == a\n= -a\npub fn f(x: i8[0..5]) -> i8[-4..=0] = g(x)";
        assert_eq!(codes(negated), NONE);
        let math = "@checked\npub fn g(a: u8[0..10]) -> u8\n  ensures result == a * 1 + a / 1 - a % 1\n= a\npub fn f(x: u8[0..3]) -> u8[0..5] = g(x)";
        assert_eq!(codes(math), NONE);
        let never = "@checked\npub fn g(a: u8) -> u8\n  ensures false\n= todo(\"never\")\npub fn f(x: u8) -> u8[0..5] = g(x)";
        assert_eq!(codes(never), NONE);
        // A callee's clause over `bool` parameters lies outside the fragment and is skipped at
        // its calls, though the callee has an integer parameter too.
        let bools = "@checked\npub fn g(c: bool, d: bool, n: u8)\n  requires c == d\n{\n}\npub fn f(x: bool) {\n  g(x, x, 1)\n}";
        assert_eq!(codes(bools), NONE);
        let logic ="@checked\npub fn g(a: u8) -> u8\n  ensures (result < 5 and true) or not (result >= 5)\n= 1\npub fn f(x: u8) -> u8[0..5] = g(x)";
        assert_eq!(codes(logic), NONE);
        let unknown = "@checked\npub fn g(a: u8, xs: [2]u8) -> u8\n  ensures result == xs[0] and result < 5 and result == q\n= 1\npub fn f(x: u8, ys: [2]u8) -> u8[0..5] = g(x, ys)";
        assert_eq!(codes(unknown), ["E0201"]);
        let unknown_ok = "@checked\npub fn g(a: u8, xs: [2]u8) -> u8\n  ensures result == xs[0] and result < 5 and a.len == 2\n= 1\npub fn f(x: u8, ys: [2]u8) -> u8[0..5] = g(x, ys)";
        assert!(codes(unknown_ok).iter().all(|c| *c == "E0215"));
    }

    #[test]
    fn test_conditions_narrow_the_state() {
        for src in [
            "pub fn f(x: u8) -> u8[0..10] = if x < 10 { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if not (x >= 10) { x } else { 0 }",
            "pub fn f(x: u8, c: bool) -> u8[0..10] = if x < 10 and c { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if x >= 10 or x == 3 { 3 } else { x }",
            "pub fn f(x: u8) -> u8[0..10] = if x == 4 { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if x != 4 { 0 } else { x }",
            "pub fn f(x: u8) -> u8[0..10] = if 10 > x { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if 9 >= x { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if x <= 9 { x } else { 0 }",
            "pub fn f(x: u8) -> u8[1..10] = if x > 9 { 1 } else if x == 0 { 1 } else { x }",
            "pub fn f(x: u8, y: u8) -> u8[0..10] = if x - y < 10 and y <= x { x - y } else { 0 }",
            "pub fn f(x: u8, y: u8) -> u8[0..10] = if x + y < 10 { x } else { 0 }",
            "pub fn f(a: u8, b: u8, c: u8) -> u8[0..10] = if a + b < c + 10 and c == 0 { a } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] {\n  if x >= 10 {\n    return 0\n  }\n  x\n}",
            "pub fn f(x: u8) -> u8[0..10] = if false { x } else { 1 }",
            "pub fn f(x: u8) -> u8[0..10] = if true { 1 } else { x }",
            "pub fn f(x: u8, c: bool) -> u8[0..10] {\n  val ok = x < 10\n  if ok and x < 10 { x } else { 0 }\n}",
        ] {
            assert_eq!(codes(src), NONE, "{}", src);
        }
        for src in [
            "pub fn f(x: u8) -> u8[0..10] = if x <= 10 { x } else { 0 }",
            "pub fn f(x: u8, c: bool) -> u8[0..10] = if x < 10 or c { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if x != 4 { x } else { 0 }",
            "pub fn f(x: u8, c: bool) -> u8[0..10] = if c { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if 10 >= x { x } else { 0 }",
            "pub fn f(x: u8) -> u8[0..10] = if x > 9 { x } else { 0 }",
        ] {
            assert_eq!(codes(src), ["E0502"], "{}", src);
        }
    }

    #[test]
    fn test_pure_helpers_keep_their_bounds() {
        assert_eq!(lin(vec![], BIG), TOP);
        assert_eq!(lin(vec![], -BIG), TOP);
        assert_eq!(lin(vec![], BIG - 1), Val::Lin(vec![], BIG - 1));
        let u8_ = IntTy::named("u8").unwrap_or(crate::types::I64);
        let i128_ = IntTy::named("i128").unwrap_or(crate::types::I64);
        let u64_ = IntTy::named("u64").unwrap_or(crate::types::I64);
        assert_eq!(int_range(u8_), (0, 255));
        assert_eq!(int_range(i128_), (-INF, INF));
        let u128_ = IntTy::named("u128").unwrap_or(crate::types::I64);
        assert_eq!(int_range(u128_), (0, INF));
        assert_eq!(int_range(u64_), (0, u64::MAX as i128));
        assert_eq!(bit_not(&TOP, Some(u8_)), Val::Itv(0, 255));
        assert_eq!(bit_not(&Val::Other, Some(u8_)), Val::Itv(0, 255));
        assert_eq!(bit_not(&TOP, None), TOP);
        assert_eq!(bit_not(&Val::Lin(vec![], 1), None), TOP);
        assert_eq!(
            bit_not(&Val::Lin(vec![], 1), Some(u8_)),
            Val::Lin(vec![], 254)
        );
        let x = Term::pos(0);
        let y = Term::pos(1);
        let three = Octagon::new(3, &mut Steps::default());
        assert_eq!(lin_add(&three, &[x], &[x.negated()]), Some(vec![]));
        assert_eq!(lin_add(&three, &[x], &[x]), None);
        assert_eq!(lin_add(&three, &[x, y], &[Term::pos(2)]), None);
        assert_eq!(lin_add(&three, &[x], &[y]), Some(vec![x, y]));
        let (x4, x5) = (Term::of(0, 4), Term::of(0, 4).negated());
        assert_eq!(lin_add(&three, &[x4], &[x5]), Some(vec![]));
        assert_eq!(negate(&Val::Other), Val::Other);
        assert_eq!(negate(&Val::Itv(1, 3)), Val::Itv(-3, -1));
        assert_eq!(as_const(&Val::Lin(vec![x], 3)), None);
        assert_eq!(as_const(&Val::Itv(3, 3)), None);
        let st = Octagon::new(3, &mut Steps::default());
        assert_eq!(summary_of(&st, &Val::Other), Val::Other);
        assert_eq!(summary_of(&st, &Val::Lin(vec![], 4)), Val::Itv(4, 4));
        assert_eq!(join_summary(&Val::Other, &Val::Itv(0, 1)), Val::Other);
        assert_eq!(
            join_summary(&Val::Itv(2, 7), &Val::Itv(0, 1)),
            Val::Itv(0, 7)
        );
        assert_eq!(
            join_summary(
                &Val::Arr(Box::new(Val::Itv(0, 1))),
                &Val::Arr(Box::new(Val::Itv(5, 6)))
            ),
            Val::Arr(Box::new(Val::Itv(0, 6)))
        );
        assert_eq!(interval(&st, &Val::Other), (-INF, INF));
        // `x0 + 1 + (x1 - x0 + 2) / 2` with `0 <= x0 < x1 <= 10`: the sum `x1 + 3` bounds it
        // above by 11, tighter than `x0 + 1` and the quotient's bounds apart.
        let mut rel = Octagon::new(2, &mut Steps::default());
        rel.add_lin(&[x.negated()], 0, &mut Steps::default());
        rel.add_lin(&[y], 10, &mut Steps::default());
        rel.add_lin(&[x, y.negated()], -1, &mut Steps::default());
        let q = Val::Quot {
            base: (vec![x], 1),
            num: (vec![y, x.negated()], 2),
            div: 2,
        };
        assert_eq!(interval(&rel, &q), (2, 11));
        assert_eq!(interval(&st, &Val::Lin(vec![x], 3)), (-INF, INF));
        assert_eq!(flip(Rel::Ne), Rel::Eq);
        assert_eq!(flip(Rel::Eq), Rel::Ne);
        // Each comparison is the operator that writes it, and flipping or mirroring it twice gives
        // it back.
        for r in [Rel::Eq, Rel::Ne, Rel::Lt, Rel::Le, Rel::Gt, Rel::Ge] {
            assert_eq!(Rel::of(r.op()), Some(r));
            assert_eq!(flip(flip(r)), r);
            assert_eq!(mirror(mirror(r)), r);
        }
        assert_eq!(Rel::of(BinaryOp::Add), None);
        // Division: by a constant, by a positive or a negative divisor, by one that may be
        // zero, and with an unbounded dividend. One by zero alone has no quotient.
        assert_eq!(
            div_vals(&st, &Val::Itv(1, 9), &lin(vec![], 0)),
            Val::Itv(1, 0)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(1, 9), &Val::Itv(0, 0)),
            Val::Itv(1, 0)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(1, 9), &lin(vec![], 2)),
            Val::Itv(0, 4)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(1, 9), &lin(vec![], -2)),
            Val::Itv(-4, 0)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-9, 9), &Val::Itv(-1, 1)),
            Val::Itv(-9, 9)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-9, 9), &Val::Itv(-3, 0)),
            Val::Itv(-9, 9)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-9, 7), &Val::Itv(2, 3)),
            Val::Itv(-4, 3)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-9, 7), &Val::Itv(-3, -2)),
            Val::Itv(-3, 4)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(5, 7), &Val::Itv(2, 3)),
            Val::Itv(1, 3)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-7, -5), &Val::Itv(2, 3)),
            Val::Itv(-3, -1)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-INF, 10), &Val::Itv(2, 4)),
            Val::Itv(-INF, 5)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-10, INF), &Val::Itv(2, 4)),
            Val::Itv(-5, INF)
        );
        assert_eq!(
            div_vals(&st, &Val::Itv(-10, 10), &Val::Itv(2, INF)),
            Val::Itv(-5, 5)
        );
        assert_eq!(
            add_vals(
                &st,
                &Val::Lin(vec![x, y], 0),
                &Val::Lin(vec![Term::pos(2)], 0)
            ),
            TOP
        );
        let q = Val::Quot {
            base: (vec![x], 0),
            num: (vec![y], 0),
            div: 2,
        };
        assert_eq!(add_vals(&st, &q, &Val::Lin(vec![], BIG)), TOP);
        let q5 = Val::Quot {
            base: (vec![x], 5),
            num: (vec![y], 7),
            div: 2,
        };
        assert_eq!(add_vals(&st, &q5, &Val::Lin(vec![], BIG - 3)), TOP);
        assert_eq!(
            negate(&q5),
            Val::Quot {
                base: (vec![x.negated()], -5),
                num: (vec![y.negated()], -7),
                div: 2
            }
        );
        assert_eq!(add_vals(&st, &q, &Val::Lin(vec![x], 0)), TOP);
        assert_eq!(
            add_vals(&st, &Val::Lin(vec![], 3), &q),
            Val::Quot {
                base: (vec![x], 3),
                num: (vec![y], 0),
                div: 2
            }
        );
        assert_eq!(
            negate(&q),
            Val::Quot {
                base: (vec![x.negated()], 0),
                num: (vec![y.negated()], 0),
                div: 2
            }
        );
        assert_eq!(
            rem_interval(&st, &Val::Itv(-9, 9), &Val::Itv(-1, 3)),
            (-2, 2)
        );
        assert_eq!(
            rem_interval(&st, &Val::Itv(-9, 9), &Val::Itv(-INF, 3)),
            (-9, 9)
        );
        assert_eq!(
            rem_interval(&st, &Val::Itv(-9, 9), &Val::Itv(1, 3)),
            (-2, 2)
        );
        assert_eq!(
            shift_vals(&st, BinaryOp::Shl, &Val::Itv(1, 2), &Val::Itv(0, 1), None),
            TOP
        );
        assert_eq!(
            shift_vals(&st, BinaryOp::Shr, &TOP, &lin(vec![], 2), None),
            TOP
        );
        assert_eq!(
            shift_vals(&st, BinaryOp::Shl, &Val::Itv(1, 2), &lin(vec![], 121), None),
            TOP
        );
        assert_eq!(
            shift_vals(&st, BinaryOp::Shl, &Val::Itv(1, 2), &lin(vec![], -1), None),
            TOP
        );
        assert_eq!(
            shift_vals(&st, BinaryOp::Shr, &Val::Itv(-9, -2), &Val::Itv(0, 3), None),
            Val::Itv(-9, -1)
        );
        assert_eq!(
            shift_vals(&st, BinaryOp::Shr, &Val::Itv(2, 9), &Val::Itv(0, 3), None),
            Val::Itv(0, 9)
        );
        assert_eq!(
            bits_vals(
                &st,
                BinaryOp::BitXor,
                &Val::Itv(-1, 2),
                &Val::Itv(0, 3),
                None
            ),
            TOP
        );
        assert_eq!(
            clamp_to(Val::Itv(-5, 300), Some(u8_), &st),
            Val::Itv(0, 255)
        );
        assert_eq!(clamp_to(Val::Itv(-5, 300), None, &st), Val::Itv(-5, 300));
        assert_eq!(
            bound_text(&Bound::Int {
                negative: true,
                value: 3
            }),
            "-3"
        );
        assert_eq!(bound_text(&Bound::Len("xs".to_string())), "xs.len");
        assert_eq!(bound_int(true, 3), Val::Lin(vec![], -3));
        assert!(matches!(Shape::Other.refinements(), Shape::Other));
        assert!(matches!(Shape::Other.element(), Shape::Other));
        assert!(matches!(Shape::plain(&Ty::Bool), Shape::Other));
        assert!(matches!(
            Shape::plain(&Ty::Int(Int::LITERAL)),
            Shape::Int {
                int: None,
                refine: None
            }
        ));
        assert_eq!(paren(("a + b".to_string(), 9), 10), "(a + b)");
        assert_eq!(paren(("a + b".to_string(), 9), 9), "a + b");
    }

    #[test]
    fn test_assignments_relate_their_targets() {
        let mut st = Octagon::new(3, &mut Steps::default());
        st.add_lin(&[Term::pos(0)], 5, &mut Steps::default());
        st.add_lin(&[Term::pos(0).negated()], -1, &mut Steps::default());
        st.add_lin(&[Term::pos(1)], 3, &mut Steps::default());
        st.add_lin(&[Term::pos(1).negated()], 0, &mut Steps::default());
        constrain_offset(
            &mut st,
            2,
            &[Term::pos(0), Term::pos(1)],
            (1, 0, 0),
            &mut Steps::default(),
        );
        assert_eq!(st.bounds(2), (2, 9));
        assert!(st.implies(&[Term::pos(2), Term::pos(0).negated()], 4));
        assert!(st.implies(&[Term::pos(0), Term::pos(2).negated()], -1));
        assert!(st.implies(&[Term::pos(2), Term::pos(1).negated()], 6));
        assert!(st.implies(&[Term::pos(1), Term::pos(2).negated()], -2));
        assert!(!st.implies(&[Term::pos(2), Term::pos(1).negated()], 5));
        assert!(!st.implies(&[Term::pos(1), Term::pos(2).negated()], -3));
        let mut one = Octagon::new(2, &mut Steps::default());
        constrain_offset(
            &mut one,
            1,
            &[Term::pos(0)],
            (2, -1, 3),
            &mut Steps::default(),
        );
        assert!(one.implies(&[Term::pos(1), Term::pos(0).negated()], 5));
        assert!(!one.implies(&[Term::pos(1), Term::pos(0).negated()], 4));
        assert!(one.implies(&[Term::pos(0), Term::pos(1).negated()], -1));
        assert!(!one.implies(&[Term::pos(0), Term::pos(1).negated()], -2));
        let mut none = Octagon::new(1, &mut Steps::default());
        constrain_offset(&mut none, 0, &[], (2, -1, 3), &mut Steps::default());
        assert_eq!(none.bounds(0), (1, 5));
        // A self-referential assignment, `x = x + 1`, and one through a quotient.
        for (src, ok) in [
            ("pub fn f(x: u8[0..9]) -> u8[1..=9] {\n  var y: u8 = x\n  y = y + 1\n  y\n}", true),
            ("pub fn f(x: u8[0..9]) -> u8[2..=10] {\n  var y: u8 = x\n  y = y + 1\n  y\n}", false),
            ("pub fn f(x: u8[0..9]) -> u8[0..=4] {\n  var y: u8 = x\n  y = y / 2\n  y\n}", true),
            ("pub fn f(x: u8[0..9]) -> u8[0..=3] {\n  var y: u8 = x\n  y = y / 2\n  y\n}", false),
            ("pub fn f(lo: u8, hi: u8) -> u8\n  requires lo < hi\n  ensures result < hi\n{\n  var m: u8 = lo\n  m = m + (hi - m) / 2\n  m\n}", true),
        ] {
            assert_eq!(codes(src).is_empty(), ok, "{}", src);
        }
    }

    #[test]
    fn test_printing_follows_the_grammar() {
        for clause in [
            "a - (b - c) > 0",
            "a - b - c > 0",
            "(a < b) == c",
            "not a < b",
            "-a[0] + ~b * -(-c) >= 0",
            "f(a, mut b) < [1, 2][0] and [a; 3].len == 3",
            "a | b ^ c & d << 1 >> 2 == (a | b) & c",
            "a < b or c and not d",
            "(a or b) and c",
            "(not a) == c",
            "todo(\"x\") == unreachable(\"y\")",
            "1_u8 == true",
            "a % b / c * d == 0",
        ] {
            let text = module(&format!("pub fn f()\n  requires {}\n{{\n}}", clause));
            let m = mente_syntax::parse_module(&text).unwrap();
            let f = mente_syntax::parse_bodies(&text, &m)
                .remove(0)
                .syntax
                .unwrap();
            assert_eq!(print(&f.tree, f.contracts[0].expr, &mut no_subst).0, clause);
        }
        let text = module("pub fn f()\n  requires (if a { 1 } else { 2 }) == 1\n{\n}");
        let m = mente_syntax::parse_module(&text).unwrap();
        let f = mente_syntax::parse_bodies(&text, &m)
            .remove(0)
            .syntax
            .unwrap();
        assert_eq!(
            print(&f.tree, f.contracts[0].expr, &mut no_subst).0,
            "(if a { ... }) == 1"
        );
    }

    #[test]
    fn test_loop_measures_are_never_negative_and_get_smaller() {
        for src in [
            "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n decreases n - i {\n    i += 1\n  }\n  i\n}",
            "pub fn gcd(a: u32, b: u32) -> u32 {\n  var x: u32 = a\n  var y: u32 = b\n  while y != 0 decreases y {\n    val t = x % y\n    x = y\n    y = t\n  }\n  x\n}",
            // Each branch makes the measure smaller, which the join of the two does not show.
            "pub fn f(n: u64) -> u64 {\n  var lo: u64 = 0\n  var hi: u64 = 4294967296\n  while hi - lo > 1 decreases hi - lo {\n    val mid = lo + (hi - lo) / 2\n    if mid * mid <= n {\n      lo = mid\n    } else {\n      hi = mid\n    }\n  }\n  lo\n}",
            "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  var j: u8 = 0\n  while i < n invariant j <= 9 decreases n - i decreases 9 - j {\n    if j < 9 {\n      j += 1\n    } else if n > 200 {\n      i += 2\n      j = 0\n    } else {\n      i += 1\n      j = 0\n    }\n  }\n  i\n}",
            "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n decreases n - i {\n    i += 1\n    if i == 3 {\n      continue\n    }\n  }\n  i\n}",
            "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  var j: u8 = 0\n  while i < 8 decreases 8 - i {\n    j = 0\n    while j < 7 - i decreases 7 - i - j {\n      j += 1\n    }\n    i += 1\n  }\n  j + n\n}",
            "pub fn dist(i: u8) -> u8\n  requires i <= 100\n  ensures result == 100 - i\n= 100 - i\npub fn f() -> u8 {\n  var i: u8 = 0\n  while i < 100 decreases dist(i) {\n    i += 1\n  }\n  i\n}",
            "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n decreases n - i {\n    i += 1\n    if i > 3 {\n      break\n    }\n  }\n  i\n}",
            "pub fn f(c: bool) -> u8 {\n  var i: u8 = 0\n  while c and i < 3 decreases 3 - i {\n    i += 1\n  }\n  i\n}",
        ] {
            assert_eq!(codes(src), NONE, "{}", src);
            assert!(obligations(src).contains(&(Decreases, true, true)), "{}", src);
        }
        let stuck = "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n decreases n - i {\n    i += 0\n  }\n  i\n}";
        let d = diagnostics(stuck);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].code, "E0507");
        assert_eq!(
            d[0].message,
            "Tier 1 cannot rule out `n = 1, i = 0`, after a round of this loop, where its measure `n - i` changes by 0: a `decreases` measure gets smaller at every round; no `guard` states what a round changes: the body has to make the measure smaller on every path, or the loop needs another measure"
        );
        assert_eq!((d[0].primary.line, d[0].primary.col), (4, 25));
        assert!(d[0].fixes.is_empty());
        assert!(obligations(stuck).contains(&(Decreases, true, false)));
        // Several measures go in lexicographic order, each path of the round on its own.
        let lex = "pub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  var j: u8 = 0\n  while i < n invariant j <= 9 decreases n - i decreases 9 - j {\n    if j < 9 {\n      j += 0\n    } else {\n      i += 1\n      j = 0\n    }\n  }\n  i\n}";
        assert_eq!(
            messages(lex),
            ["Tier 1 cannot rule out `n = 1, i = 0, j = 0`, after a round of this loop, where its measure `n - i, 9 - j` changes by (0, 0): a `decreases` measure gets smaller at every round; no `guard` states what a round changes: the body has to make the measure smaller on every path, or the loop needs another measure"]
        );
        let up = lex
            .replace("j += 0", "j += 1")
            .replace("i += 1\n", "i += 0\n");
        assert_eq!(codes(&up), ["E0507"]);
        // A measure Tier 1 does not follow binding by binding is compared with its start.
        let product = "pub fn f() -> u8 {\n  var i: u8 = 0\n  while i < 9 decreases 20 - 2 * i {\n    i += 1\n  }\n  i\n}";
        assert_eq!(codes(product), ["E0507"]);
        let call = "pub fn dist(i: u8) -> u8\n  requires i <= 100\n  ensures result == 100 - i\n= 100 - i\npub fn f() -> u8 {\n  var i: u8 = 0\n  while i < 100 decreases dist(i) {\n    i += 0\n  }\n  i\n}";
        assert_eq!(
            messages(call),
            ["Tier 1 cannot rule out `i = 0`, after a round of this loop, where its measure `dist(i)` changes by 0: a `decreases` measure gets smaller at every round; no `guard` states what a round changes: the body has to make the measure smaller on every path, or the loop needs another measure"]
        );
        let nothing = "pub fn three() -> u8\n  ensures result == 3\n= 3\npub fn f(c: bool) {\n  while c decreases three() {\n  }\n}";
        assert_eq!(
            messages(nothing),
            ["Tier 1 cannot rule out that a round of this loop changes its measure `three()` by 0: a `decreases` measure gets smaller at every round; no `guard` states what a round changes: the body has to make the measure smaller on every path, or the loop needs another measure"]
        );
    }

    #[test]
    fn test_a_loop_measure_follows_every_change_of_its_bindings() {
        let base = "pub fn bump(mut x: u8)\n  ensures x > 0\n{\n  x = 1\n}\npub fn ext(mut x: u8) {\n  x = 1\n}\npub fn f(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n decreases n - i {\n    i += 1\nCHANGE\n  }\n  i\n}";
        assert_eq!(codes(&base.replace("CHANGE\n", "")), NONE);
        for change in [
            "    bump(mut i)\n",
            "    ext(mut i)\n",
            "    i = i - 1\n",
            "    while i > 0 {\n      i -= 1\n    }\n",
        ] {
            let src = base.replace("CHANGE\n", change);
            assert_eq!(codes(&src), ["E0507"], "{}", change);
        }
        // A binding of the measure that only an inner loop leaves alone keeps its change.
        let kept = base.replace(
            "CHANGE\n",
            "    var k: u8 = 0\n    while k < 3 {\n      k += 1\n    }\n",
        );
        assert_eq!(codes(&kept), NONE);
    }

    #[test]
    fn test_a_negative_measure_gets_a_guard_where_it_can() {
        let neg = "pub fn f(n: i8) -> i8 {\n  var i: i8 = n\n  while i != 0 decreases i {\n    i -= 1\n  }\n  i\n}";
        let d = &diagnostics(neg)[0];
        assert_eq!(d.code, "E0507");
        // The first round can break it, and a guard before the loop says nothing of a later
        // round, where the loop has changed `i`: none is offered, and the message says why.
        assert_eq!(
            d.message,
            "Tier 1 cannot rule out `n = 0, i = -1`, at the head of a round of this loop, where its measure `i` is negative: a `decreases` measure is never negative; this loop changes what it reads, so a `guard` before the loop would not hold at a later round, and none is offered"
        );
        assert!(d.fixes.is_empty(), "{:?}", d.fixes);
        // Only a later round can: the guard ends the body, where the loop reads it as a fact
        // at its head, and proves the measure once applied.
        let later = "pub fn f() -> i8 {\n  var i: i8 = 5\n  while i != 0 decreases i {\n    i -= 2\n  }\n  i\n}";
        assert_eq!(
            diagnostics(later)[0].fixes[0].message,
            "insert `guard i >= 0 else { todo(\"i >= 0 is false here\") }`"
        );
        assert!(repairs(later)
            .contains("    i -= 2\n    guard i >= 0 else { todo(\"i >= 0 is false here\") }\n  }"));
        let none = "pub fn f(c: bool) {\n  while c decreases -1 {\n  }\n}";
        assert_eq!(
            messages(none),
            [
                "Tier 1 cannot rule out that this loop's measure `-1` is negative at the head of a round: a `decreases` measure is never negative; a measure is read only where the loop runs a round, and the loop may end where this one is negative or traps, so a `guard` would stop a run that is right, and none is offered",
                "Tier 1 cannot rule out that a round of this loop changes its measure `-1` by 0: a `decreases` measure gets smaller at every round; no `guard` states what a round changes: the body has to make the measure smaller on every path, or the loop needs another measure"
            ]
        );
        let shifted = "pub fn f() -> i8 {\n  var i: i8 = 5\n  while i != 0 decreases i + 1 - 1 {\n    i -= 2\n  }\n  i\n}";
        assert!(diagnostics(shifted)[0].fixes[0]
            .message
            .contains("guard i + 1 - 1 >= 0 else"));
        // A measure over what the loop leaves alone keeps the guard before it, which narrows
        // the head too.
        let kept = "pub fn f(n: i8) -> i8 {\n  var i: i8 = 0\n  while i < 3 decreases n {\n    i += 1\n  }\n  i\n}";
        assert!(diagnostics(kept)[0].fixes[0]
            .message
            .contains("guard n >= 0 else"));
    }

    #[test]
    fn test_a_function_measure_is_proven_at_its_calls() {
        let ok = "pub fn r(n: u8) -> u8\n  decreases n\n{\n  if n == 0 {\n    return 0\n  }\n  r(n - 1)\n}";
        assert_eq!(codes(ok), NONE);
        assert_eq!(
            obligations(ok)
                .into_iter()
                .filter(|o| o.0 == Decreases)
                .collect::<Vec<_>>(),
            [(Decreases, true, true), (Decreases, true, true)]
        );
        let same =
            "pub fn r(n: u8) -> u8\n  decreases n\n{\n  if n == 0 {\n    return 0\n  }\n  r(n)\n}";
        let d = &diagnostics(same)[0];
        assert_eq!(d.code, "E0507");
        assert_eq!(
            d.message,
            "Tier 1 cannot rule out `n = 1`, where the measure `n` of `r` is 1 at this recursive call and 1 on entry: a `decreases` measure gets smaller at every recursive call; no `guard` states what a call changes: every recursive call has to pass a smaller measure, or the function needs another"
        );
        assert!(d.fixes.is_empty());
        let negative = "pub fn down(n: i8) -> i8\n  decreases n\n{\n  if n <= 0 {\n    return 0\n  }\n  down(n - 1)\n}\npub fn start(k: i8) -> i8 = down(k)";
        let d = diagnostics(negative);
        assert_eq!(d.len(), 1);
        assert_eq!(
            d[0].message,
            "Tier 1 cannot rule out `k = -1`, where the measure `n` of `down` is negative at this call: a `decreases` measure is never negative"
        );
        assert_eq!(
            repairs(negative),
            module("pub fn down(n: i8) -> i8\n  decreases n\n{\n  if n <= 0 {\n    return 0\n  }\n  down(n - 1)\n}\npub fn start(k: i8) -> i8 {\n  guard k >= 0 else { todo(\"k >= 0 is false here\") }\n  down(k)\n}")
        );
        let constant =
            "pub fn down(n: i8) -> i8\n  decreases n\n= 0\npub fn start() -> i8 = down(-3)";
        assert_eq!(
            messages(constant),
            ["Tier 1 cannot rule out `n = -3`, where the measure `n` of `down` is negative at this call: a `decreases` measure is never negative"]
        );
        let empty = "pub fn never()\n  decreases -1\n{\n}\npub fn f() {\n  never()\n}";
        assert_eq!(
            messages(empty),
            ["Tier 1 cannot rule out that the measure `-1` of `never` is negative at this call: a `decreases` measure is never negative"]
        );
        // Another function's measure only stays non-negative; it need not be smaller.
        let other = "pub fn b(m: u8) -> u8\n  decreases m\n= 0\npub fn a(n: u8) -> u8\n  decreases n\n= b(n + 5)";
        assert_eq!(codes(other), NONE);
        // The caller's measure is its value on entry, before the body changes a `mut` parameter.
        let entry = "pub fn r(mut n: u8) -> u8\n  decreases n\n{\n  if n == 0 {\n    return 0\n  }\n  n = n - 1\n  r(mut n)\n}";
        assert_eq!(codes(entry), NONE);
        let raised = "pub fn r(mut n: u8) -> u8\n  decreases n\n{\n  if n == 0 or n == 255 {\n    return 0\n  }\n  n = n + 1\n  r(mut n)\n}";
        assert_eq!(codes(raised), ["E0507"]);
        let empty_rec = "pub fn r(c: bool)\n  decreases 3\n{\n  if c {\n    r(c)\n  }\n}";
        assert_eq!(
            messages(empty_rec),
            ["Tier 1 cannot rule out that the measure `3` of `r` is 3 at this recursive call and 3 on entry: a `decreases` measure gets smaller at every recursive call; no `guard` states what a call changes: every recursive call has to pass a smaller measure, or the function needs another"]
        );
    }

    #[test]
    fn test_function_measures_are_lexicographic() {
        // The first part stays and the second gets smaller.
        let second = "pub fn r(a: u8, b: u8) -> u8\n  decreases a\n  decreases b\n{\n  if b == 0 {\n    return a\n  }\n  r(a, b - 1)\n}";
        assert_eq!(codes(second), NONE);
        // Neither gets smaller.
        let neither = "pub fn r(a: u8, b: u8) -> u8\n  decreases a\n  decreases b\n{\n  if b == 0 {\n    return a\n  }\n  r(a, b)\n}";
        assert_eq!(
            messages(neither),
            ["Tier 1 cannot rule out `a = 0, b = 1`, where the measure `a, b` of `r` is (0, 1) at this recursive call and (0, 1) on entry: a `decreases` measure gets smaller at every recursive call; no `guard` states what a call changes: every recursive call has to pass a smaller measure, or the function needs another"]
        );
        // The first gets smaller while the second grows.
        let first = "pub fn r(a: u8, b: u8) -> u8\n  decreases a\n  decreases b\n{\n  if a == 0 or b > 200 {\n    return b\n  }\n  r(a - 1, b + 10)\n}";
        assert_eq!(codes(&format!("@checked\n{}", first)), NONE);
        // The second gets smaller while the first grows.
        let grows = "pub fn r(a: u8, b: u8) -> u8\n  decreases a\n  decreases b\n{\n  if b == 0 or a > 200 {\n    return a\n  }\n  r(a + 1, b - 1)\n}";
        assert_eq!(codes(&format!("@checked\n{}", grows)), ["E0507"]);
        let constant =
            "pub fn r(c: bool)\n  decreases 3\n  decreases 1\n{\n  if c {\n    r(c)\n  }\n}";
        assert_eq!(
            messages(constant),
            ["Tier 1 cannot rule out that the measure `3, 1` of `r` is (3, 1) at this recursive call and (3, 1) on entry: a `decreases` measure gets smaller at every recursive call; no `guard` states what a call changes: every recursive call has to pass a smaller measure, or the function needs another"]
        );
    }

    /// An operation Tier 1 proves traps wherever it is reached is an error (`E0508`), as a
    /// narrowing that always traps is ([`typed-operations-that-always-trap`]): a division or a
    /// remainder by a divisor that is 0, a shift by an amount outside its operand's width, and an
    /// index outside its array, an assigned place's too, and one in a routed `ensures`, which a
    /// run evaluates at every return, where it traps at each return that reaches it. The message names the operand and the rule, and the
    /// suggestion writes `unreachable` in the operation's place, after which the module checks.
    /// Nothing after it is reached, so nothing more is reported there, though what follows reads
    /// nothing of its value. The check itself is never proven, so it stays in MIR wherever a module
    /// holds it unrefused. An operation that may succeed on some path is a run-time check, as
    /// before, and one no path reaches, evaluated where Tier 1 knows no value, is no error.
    ///
    /// [`typed-operations-that-always-trap`]: ../../docs/design-review.md#typed-operations-that-always-trap
    #[test]
    fn test_an_operation_that_always_traps_is_an_error() {
        for (src, message) in [
            (
                "pub fn f(x: u8) -> u8 = x / 0",
                "Tier 1 proves `0` is 0 here, which no divisor may be, so this division always traps",
            ),
            (
                "pub fn f(x: u8, c: u8[0..=0]) -> u8 = x % c",
                "Tier 1 proves `c` is 0 here, which no divisor may be, so this remainder always traps",
            ),
            // The divisor of seed 124678361 of the nightly: the counter of a loop that never runs.
            (
                "pub fn f(v: usize) -> usize {\n  var c: usize = 0\n  while c < 1 and (true and false) {\n    c += 1\n  }\n  v / c\n}",
                "Tier 1 proves `c` is 0 here, which no divisor may be, so this division always traps",
            ),
            (
                "pub fn f(x: u8) -> u8 = x << 8",
                "Tier 1 proves `8` is at least 8 here, outside the shift amounts of `u8` (0 to 7), so this shift always traps",
            ),
            (
                "pub fn f(x: u8, k: i8[-3..=-1]) -> u8 = x >> k",
                "Tier 1 proves `k` is at most -1 here, outside the shift amounts of `u8` (0 to 7), so this shift always traps",
            ),
            (
                "pub fn f(xs: [4]u8) -> u8 = xs[4]",
                "Tier 1 proves `4` is at least 4 here, outside the indexes of an array of 4 (0 to 3), so this index always traps",
            ),
            (
                "pub fn f(xs: [4]u8) -> u8 = xs[-1]",
                "Tier 1 proves `-1` is at most -1 here, outside the indexes of an array of 4 (0 to 3), so this index always traps",
            ),
            (
                "pub fn f(mut xs: [4]u8) {\n  xs[4] = 1\n}",
                "Tier 1 proves `4` is at least 4 here, outside the indexes of an array of 4 (0 to 3), so this index always traps",
            ),
            // Nothing after it is reached: the value narrowed into the refined result says nothing.
            (
                "pub fn f(x: u8) -> u8[0..=3] {\n  val q: u8 = x / 0\n  q + 200\n}",
                "Tier 1 proves `0` is 0 here, which no divisor may be, so this division always traps",
            ),
            // Nor is what follows, though it reads nothing of the refused operation's value: an
            // element has a value of its own, and `x` is no value of the result's.
            (
                "pub fn f(xs: [4]u8, x: u8) -> u8[0..=3] {\n  val q: u8 = xs[4]\n  x + q - q\n}",
                "Tier 1 proves `4` is at least 4 here, outside the indexes of an array of 4 (0 to 3), so this index always traps",
            ),
            (
                "pub fn f(x: u8, y: u8) -> u8[0..=3] {\n  _ = y / 0\n  x\n}",
                "Tier 1 proves `0` is 0 here, which no divisor may be, so this division always traps",
            ),
            (
                "pub fn f(x: u8, y: u8) -> u8[0..=3] {\n  _ = y << 9\n  x\n}",
                "Tier 1 proves `9` is at least 9 here, outside the shift amounts of `u8` (0 to 7), so this shift always traps",
            ),
            // An array of 0 holds no index.
            (
                "pub fn f(xs: [0]u8, i: usize) -> u8 = xs[i]",
                "Tier 1 proves `i` is at least 0 here, where an array of 0 holds no index, so this index always traps",
            ),
            // Whatever the index's sign: values on both sides of bounds that hold none trap.
            (
                "pub fn f(xs: [0]u8, i: i8) -> u8 = xs[i]",
                "Tier 1 proves `i` is at most -1 or at least 0 here, where an array of 0 holds no index, so this index always traps",
            ),
            // A compound assignment's operation, whose right side the suggestion replaces.
            (
                "pub fn f(v: u8) -> u8 {
  var w: u8 = v
  w /= 0
  w
}",
                "Tier 1 proves `0` is 0 here, which no divisor may be, so this division always traps",
            ),
            // A routed `ensures`, checked at run time or trusted, is evaluated at every return.
            (
                "@checked\npub fn f(a: u8, xs: [4]u8) -> u8\n  ensures result < xs[4]\n= a",
                "Tier 1 proves `4` is at least 4 here, outside the indexes of an array of 4 (0 to 3), so this index always traps",
            ),
            (
                "@prove\npub fn f(a: u8, b: u8[0..=0]) -> u8\n  ensures a % b < a\n= a",
                "Tier 1 proves `b` is 0 here, which no divisor may be, so this remainder always traps",
            ),
            (
                "@checked\npub fn f(a: u8) -> u8\n  ensures (a << 9) > a\n= a",
                "Tier 1 proves `9` is at least 9 here, outside the shift amounts of `u8` (0 to 7), so this shift always traps",
            ),
            (
                "@checked\npub fn f(a: u8) -> u8\n  ensures a / 0 <= a\n{\n  if a > 3 {\n    return 0\n  }\n  a\n}",
                "Tier 1 proves `0` is 0 here, which no divisor may be, so this division always traps",
            ),
        ] {
            assert_eq!(messages(src), [message], "{}", src);
            let d = diagnostics(src);
            assert_eq!(d[0].code, "E0508", "{}", src);
            assert!(d[0].fixes[0].edits[0].replacement.starts_with("unreachable(\""));
            repairs(src);
        }
        // Beside a literal, whose type the operation gives, it is not offered.
        for (clause, claim, operand) in [
            (
                "a % b < 3",
                "`b` is 0 here, which no divisor may be, so this remainder",
                "b",
            ),
            (
                "(a << 9) > 0",
                "`9` is at least 9 here, outside the shift amounts of `u8` (0 to 7), so this shift",
                "9",
            ),
            (
                "a / 0 <= 255",
                "`0` is 0 here, which no divisor may be, so this division",
                "0",
            ),
        ] {
            let src = format!(
                "@checked\npub fn f(a: u8, b: u8[0..=0]) -> u8\n  ensures {}\n= a % (b + 1)",
                clause
            );
            let withheld = format!("Tier 1 proves {} always traps; `unreachable` in its place would change how another expression is typed, so change `{}`", claim, operand);
            assert_eq!(messages(&src), [withheld], "{}", src);
            assert_eq!(diagnostics(&src)[0].fixes.len(), 0, "{}", src);
        }
        assert_eq!(
            fixed("pub fn f(x: u8) -> u8 = x / 0"),
            module("pub fn f(x: u8) -> u8 = unreachable(\"divides by 0\")")
        );
        // Where what the `unreachable` would replace leaves, writes or may never end, a run may
        // do that and not trap, so none is offered.
        let bump =
            "pub fn bump(mut n: u8) -> u8 {\n  n = 1\n  1\n}\npub fn same(n: u8) -> u8 = n\n";
        for (body, offered) in [
            ("(if x > 3 { return 1 } else { x }) / 0", 0),
            ("(if x > 3 { todo(\"no\") } else { x }) / 0", 1),
            ("(if x > 3 {\n y = 1\n 1\n} else { x }) / 0", 0),
            ("same(x) / 0", 0),
            ("bump(mut y) / 0", 0),
            ("bump(mut y) % 0", 0),
            ("bump(mut y) << 9", 0),
            ("[bump(mut y); 4][4]", 0),
            ("(x / y) / 0", 1),
        ] {
            let src = format!(
                "{bump}pub fn f(x: u8, a: u8) -> u8 {{\n  var y: u8 = a\n  y = 2\n  val r: u8 = {body}\n  r + y\n}}"
            );
            let d = diagnostics(&src);
            let found: Vec<_> = d.iter().map(|d| (d.code, d.fixes.len())).collect();
            assert_eq!(found, [("E0508", offered)], "{}", body);
        }
        // Two operations on two paths of one function are each refused, at its own place.
        assert_eq!(
            messages("pub fn f(x: u8, xs: [4]u8) -> u8 {
  if x > 3 {
    return x / 0
  }
  xs[4]
}"),
            [
                "Tier 1 proves `0` is 0 here, which no divisor may be, so this division always traps",
                "Tier 1 proves `4` is at least 4 here, outside the indexes of an array of 4 (0 to 3), so this index always traps",
            ]
        );
        let fixes = |src: &str| diagnostics(src)[0].fixes[0].message.clone();
        assert_eq!(
            fixes("pub fn f(x: u8) -> u8 = x / 0"),
            "where the trap is meant, write `unreachable` in the division's place; otherwise change `0`"
        );
        assert_eq!(
            fixes(
                "pub fn f(v: u8) -> u8 {
  var w: u8 = v
  w /= 0
  w
}"
            ),
            "where the trap is meant, write `unreachable` in place of `0`; otherwise change `0`"
        );
        // The divisor's check, recorded where the division runs, is never proven.
        assert_eq!(
            obligations("pub fn f(x: u8) -> u8 = x / 0")[0],
            (Divisor, false, false)
        );
        // An operation that may succeed on some path, or that no path reaches, is no error.
        for src in [
            "pub fn f(x: u8, y: u8) -> u8 = x / y",
            "pub fn f(x: u8, c: u8[0..=1]) -> u8 = x % c",
            "pub fn f(x: u8, k: u8) -> u8 = x << k",
            "pub fn f(xs: [4]u8, i: usize) -> u8 = xs[i]",
            "pub fn f(x: u8) -> u8 {\n  if false {\n    return x / 0\n  }\n  x\n}",
            // Evaluated where Tier 1 knows no value, the right of an `and` whose left side
            // cannot hold: each operation is reached by no run.
            "pub fn f(x: u8) -> bool = x > 3 and x < 2 and x / 0 > 1",
            "pub fn f(x: u8, c: u8[0..=0]) -> bool = x > 3 and x < 2 and x % c > 1",
            "pub fn f(x: u8, y: u8) -> bool = x > 3 and x < 2 and (y << 9) > 1",
            "pub fn f(x: u8, xs: [4]u8) -> bool = x > 3 and x < 2 and xs[9] > 1",
            // A routed `ensures` whose operation may succeed.
            "@checked\npub fn f(a: u8, b: u8) -> u8\n  ensures b == 0 or a / b <= 255\n= a",
            // A routed `ensures` whose operation traps at one return and not at another: one site,
            // reached in two states, which lets it through in one, whichever return comes first.
            "@checked\npub fn f(a: u8, b: u8) -> u8\n  ensures a / b <= 255\n{\n  if b == 0 {\n    return 0\n  }\n  a\n}",
            "@checked\npub fn f(a: u8, b: u8) -> u8\n  ensures a / b <= 255\n{\n  if b != 0 {\n    return a\n  }\n  0\n}",
            "@checked\npub fn f(a: u8, xs: [4]u8, i: usize) -> u8\n  ensures result <= xs[i]\n{\n  if i > 3 {\n    return 0\n  }\n  xs[i]\n}",
            "@prove\npub fn f(a: u8, k: u8) -> u8\n  ensures (a << k) >= 0\n{\n  if k >= 8 {\n    return 1\n  }\n  a\n}",
            "@checked\npub fn f(a: u8, b: u8) -> u8\n  ensures a % b < 255\n{\n  guard b != 0 else {\n    return 7\n  }\n  a % b\n}",
        ] {
            assert!(!codes(src).contains(&"E0508"), "{}", src);
        }
        // A refusal withdrawn takes no other with it, not even one that reads alike: the body's
        // division by `b`, where `b` is 0 and `a` is 7, stays refused when the routed `ensures`'s,
        // refused at the second return, is withdrawn at the last.
        let alike = "@checked\npub fn f(a: u8, b: u8) -> u8\n  ensures a / b <= 255\n{\n  if a == 7 and b == 0 {\n    return a / b\n  }\n  if b == 0 {\n    return 0\n  }\n  a\n}";
        let d = diagnostics(alike);
        assert_eq!(
            d.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(),
            ["Tier 1 proves `b` is 0 here, which no divisor may be, so this division always traps"]
        );
        assert_eq!(
            Some(d[0].primary.start),
            module(alike).find("return a / b").map(|k| k + 11)
        );
        // A check that passes only where Tier 1 evaluates with nothing recorded bars no refusal:
        // the guard's condition, a candidate fact at the loop head, is evaluated there where `d`
        // may be anything, while `d` is 0 wherever the guard runs.
        assert_eq!(
            codes("pub fn f(x: u8, n: u8) -> u8 {\n  var d: u8 = 1\n  var i: u8 = 0\n  while i < n {\n    d = 0\n    guard x / d <= x else {\n      return 0\n    }\n    i += 1\n  }\n  d\n}"),
            ["E0508"]
        );
    }

    /// An operation or a narrowing is refused once Tier 1 has seen every state that reaches its
    /// check, from all of them, and nothing is withdrawn ([`typed-operations-that-always-trap`];
    /// the final pass of pull request 229). A trap ends its path whatever the value narrowed, so
    /// what follows it there is reached by no run; the claim is what every state where the check
    /// traps proves, true at each return whatever their order; and a diagnostic written after a
    /// check one return lets through keeps its place.
    ///
    /// [`typed-operations-that-always-trap`]: ../../docs/design-review.md#typed-operations-that-always-trap
    #[test]
    fn test_a_refusal_is_decided_once_every_state_is_seen() {
        let helpers = "pub struct P {\n  x: u8\n  y: u8\n}\npub fn takes(xs: [2]u8) -> bool = true\npub fn holds(q: P) -> bool = true\npub fn g(x: u8) -> bool = true\n";
        let routed = |clause: &str, first: u8, last: u8| {
            format!(
                "{}@checked\npub fn f(a: u8, b: u8[0..=1]) -> u8\n  ensures {}\n{{\n  if b == 0 {{\n    return {}\n  }}\n  {}\n}}",
                helpers, clause, first, last
            )
        };
        // A narrowing of an array, of an array literal's element or of a struct literal's field
        // that traps at one return ends that path, so the operation after it, which the other
        // return passes by, is reached by no run.
        for src in [
            routed(
                "takes([result + 200; 2]) and (b == 0 or g(result + 250))",
                10,
                100,
            ),
            routed(
                "holds(P(x: result + 200, y: 0)) and (b == 0 or g(result + 250))",
                10,
                100,
            ),
            routed(
                "takes([result + 200, result + 201]) and (b == 1 or g(result + 250))",
                100,
                10,
            ),
            routed(
                "takes([result + 200; 2]) and (b == 0 or a / (b - 1) < 9)",
                10,
                100,
            ),
        ] {
            assert_eq!(codes(&src), Vec::<&str>::new(), "{}", src);
        }
        // Nor does a state past such a trap let through a check that traps wherever it is reached.
        assert_eq!(
            messages(&routed("takes([result + 200; 2]) and (a / b < 255)", 10, 100)),
            ["Tier 1 proves `b` is 0 here, which no divisor may be, so this division always traps; `unreachable` in its place would change how another expression is typed, so change `b`"]
        );
        // The claim holds at both returns, in either order: above the type at both, and on
        // either side of it, or of an array's indexes.
        let two = |result: &str, first: &str, last: &str, clause: &str| {
            format!(
                "fn g(x: u8) -> bool = true\n@checked\npub fn f(xs: [4]u8, c: bool) -> {}\n  ensures {}\n{{\n  if c {{\n    return {}\n  }}\n  {}\n}}",
                result, clause, first, last
            )
        };
        let above = "Tier 1 proves `result` is at least 256 here, outside `u8` (0 to 255), so this narrowing always traps";
        assert_eq!(messages(&two("u16", "300", "256", "g(result)")), [above]);
        assert_eq!(messages(&two("u16", "256", "300", "g(result)")), [above]);
        let either = "Tier 1 proves `result` is at most -5 or at least 300 here, outside `u8` (0 to 255), so this narrowing always traps";
        assert_eq!(messages(&two("i16", "-5", "300", "g(result)")), [either]);
        assert_eq!(messages(&two("i16", "300", "-5", "g(result)")), [either]);
        assert_eq!(
            messages(&two("i16", "-5", "300", "xs[result] > 0")),
            ["Tier 1 proves `result` is at most -5 or at least 300 here, outside the indexes of an array of 4 (0 to 3), so this index always traps; `unreachable` in its place would change how another expression is typed, so change `result`"]
        );
        // A run evaluates the clauses in order, so a clause past one that traps at a return is not
        // reached there: `1 / p` runs where `p` is not 0 alone.
        assert_eq!(
            codes(
                "@checked
pub fn f(p: u8) -> u8
  ensures p / p <= 1
  ensures p != 0 or 1 / p > 0
{
  guard p != 0 else {
    return 0
  }
  p
}"
            ),
            Vec::<&str>::new()
        );
        // A refinement's error after a division the last return lets through is told once, with
        // its fix, where a withdrawn refusal once moved it from under the index its retry held.
        let d = diagnostics("@checked\npub fn f(a: u8, b: u8, x: u8) -> u8\n  ensures a / b <= 255\n{\n  if b == 0 {\n    return 0\n  }\n  val r: u8[0..=3] = x\n  r\n}");
        assert_eq!(d.iter().map(|d| d.code).collect::<Vec<_>>(), ["E0502"]);
        assert!(!d[0].fixes.is_empty(), "{:?}", d[0]);
        // A refusal notes the head of each loop a trapping return stood in, once for each loop:
        // two returns in the first loop and one in the second give two notes.
        let d = diagnostics("fn g(x: u8) -> bool = true\n@checked\npub fn f(n: u8) -> u16\n  ensures g(result)\n{\n  var i: u8 = 0\n  while i < n {\n    if i == 3 {\n      return 300\n    }\n    if i == 4 {\n      return 301\n    }\n    i += 1\n  }\n  var j: u8 = 0\n  while j < n {\n    if j == 2 {\n      return 302\n    }\n    j += 1\n  }\n  256\n}");
        assert_eq!(d.len(), 1, "{:?}", d);
        assert!(
            d[0].message.contains("is at least 256 here"),
            "{}",
            d[0].message
        );
        let notes: Vec<u32> = d[0].related.iter().map(|l| l.span.line).collect();
        assert_eq!(notes, [8, 18], "{:?}", d[0].related);
        assert!(d[0].related.iter().all(|l| l
            .message
            .starts_with("at the head of this loop Tier 1 holds")));
    }

    /// Tier 1 walks the order a run evaluates (`core-calculus.md`, items 4 and 10), on which the
    /// refusals past a narrowing that traps stand: a check a run reaches past it there must not
    /// be refused past it, nor the trap named where a run traps first elsewhere. An array literal is built by its own rule and lands in a place of another type
    /// only once its last element is evaluated; an array literal argument is built before the
    /// next argument is evaluated; and an element assignment checks its index after its value
    /// has landed. The final pass's re-verification of 229 found an index and a divisor erased
    /// past an element Tier 1 narrowed early.
    #[test]
    fn test_tier1_walks_the_order_a_run_evaluates() {
        // The check of a place at `at` in `src` is kept, recorded where a state reaches it.
        let kept = |src: &str, at: &str| {
            let start = module(src).find(at).unwrap();
            let r = report(src);
            let mine: Vec<&Obligation> = r
                .obligations
                .iter()
                .filter(|o| o.span.start == start)
                .collect();
            assert!(!mine.is_empty(), "no check at `{}` in {}", at, src);
            mine.iter().any(|o| !o.proven)
        };
        let routed = |params: &str, clause: &str| {
            format!(
                "pub struct Q {{\n  xs: [2]u8\n}}\npub fn holdq(q: Q) -> bool = true\npub fn takes(xs: [2]u8) -> bool = true\n@checked\npub fn f(b: u8[0..=1]{}) -> u16\n  ensures {}\n{{\n  if b == 0 {{\n    return 10\n  }}\n  300\n}}",
                params, clause
            )
        };
        // A literal of another type than its place, or of no one type, lands after its last
        // element: at the second return the index and the divisor are reached before `result`,
        // 300, traps landing in a `u8`.
        for (src, at) in [
            (routed(", xs: [4]u8", "holdq(Q(xs: [result, xs[result - 10]]))"), "result - 10]"),
            (
                routed(", xs: [4]u8", "(if b <= 1 {\n    val t: [2]u8 = [result, xs[result - 10]]\n    takes(t)\n  } else { true })"),
                "result - 10]",
            ),
            (
                routed(", ys: [4]u16", "(if b <= 1 {\n    val t: [2]u8 = [result, ys[result - 10]]\n    takes(t)\n  } else { true })"),
                "result - 10]",
            ),
            (
                routed("", "(if b <= 1 {\n    val t: [2]u8 = [result, 1 / (result - 300)]\n    takes(t)\n  } else { true })"),
                "result - 300",
            ),
        ] {
            assert_eq!(codes(&src), Vec::<&str>::new(), "{}", src);
            assert!(kept(&src, at), "{}", src);
        }
        // A place of no elements narrows nothing, as no run narrows anything into it: the index
        // after it is reached at the return of 300 and keeps its check, and a value that fits no
        // element type there is no error (the verification of 7154a40 found the index erased).
        let empty = |clause: &str| {
            format!(
                "pub fn takes0(xs: [0]u8) -> bool = true
@checked
pub fn f(b: u8[0..=1], xs: [4]u8) -> u16
  ensures {}
{{
  if b == 0 {{
    return 10
  }}
  300
}}",
                clause
            )
        };
        for src in [
            empty("takes0([result; 0]) and xs[result - 10] >= 0"),
            empty(
                "(if b <= 1 {
    val t: [0]u8 = [result; 0]
    takes0(t) and xs[result - 10] >= 0
  } else { true })",
            ),
        ] {
            assert_eq!(codes(&src), Vec::<&str>::new(), "{}", src);
            assert!(kept(&src, "result - 10]"), "{}", src);
        }
        assert_eq!(
            codes(
                "pub fn takes0(xs: [0]u8) -> bool = true
pub fn h(a: u16[300..=400]) -> bool = takes0([a; 0])
pub fn h2(zs: [0]u16[300..=400]) -> bool = takes0(zs)
pub fn hn(a: u16[300..=400]) -> [2][0]u8 = [[a; 0], [a; 0]]
pub fn hr(a: u16[300..=400]) -> [0][2]u8 = [[a, 1]; 0]"
            ),
            Vec::<&str>::new()
        );
        // A literal of the place's one type narrows each element as it is built, as a run does.
        let built = routed(
            ", xs: [4]u8",
            "(if b <= 1 {\n    val t: [2]u8 = [(result - 10) * 0 + 200 + b * 100, xs[result - 10]]\n    takes(t)\n  } else { true })",
        );
        assert!(!codes(&built).contains(&"E0508"), "{}", built);
        // An array literal argument is built, each element narrowed into its own type, before
        // the next argument is evaluated: the narrowing that traps is named, not the index past
        // it, and where it passes at one return the division after it is.
        let call = |clause: &str| {
            format!(
                "pub fn g3(xs: [2]u8, y: u8) -> bool = true\n@checked\npub fn f(b: u8[0..=1], xs: [4]u8) -> u8\n  ensures {}\n{{\n  if b == 0 {{\n    return 10\n  }}\n  100\n}}",
                clause
            )
        };
        assert_eq!(
            messages(&call("b == 0 or g3([result + 200; 2], xs[result + 4])")),
            ["Tier 1 proves `result + 200` is at least 300 here, outside `u8` (0 to 255), so this narrowing always traps"]
        );
        assert_eq!(
            messages(&call("g3([result + 200; 2], 1 / (result - 10))")),
            ["Tier 1 proves `result - 10` is 0 here, which no divisor may be, so this division always traps"]
        );
        // An element assignment evaluates its index, then its value, narrowed into the place,
        // then checks its index: the division by 0 traps first.
        assert_eq!(
            messages("pub fn f(x: u8) -> u8 {\n  var xs: [4]u8 = [0, 0, 0, 0]\n  xs[4] = x / 0\n  xs[0]\n}"),
            ["Tier 1 proves `0` is 0 here, which no divisor may be, so this division always traps"]
        );
        // A repeat lands after its value too: built in its own type, `u8`, where it always traps,
        // though `u16`, its place's, would hold it.
        assert_eq!(
            messages("pub fn f(a: u8[100..=200]) -> [2]u16 = [a + 200; 2]"),
            ["Tier 1 proves `a + 200` is at least 300 here, outside `u8` (0 to 255), so this narrowing always traps"]
        );
        // A compound assignment reads its place first, so its index is checked before its value.
        assert_eq!(
            messages("pub fn f(x: u8) -> u8 {\n  var xs: [4]u8 = [0, 0, 0, 0]\n  xs[4] += x / 0\n  xs[0]\n}"),
            ["Tier 1 proves `4` is at least 4 here, outside the indexes of an array of 4 (0 to 3), so this index always traps"]
        );
        // The index keeps the value it had before the value ran.
        assert_eq!(
            messages("fn bump(mut i: usize) -> u8 {\n  i = 0\n  1\n}\npub fn f() -> u8 {\n  var xs: [4]u8 = [0, 0, 0, 0]\n  var i: usize = 9\n  xs[i] = bump(mut i)\n  xs[0]\n}"),
            ["Tier 1 proves `i` is at least 9 here, outside the indexes of an array of 4 (0 to 3), so this index always traps"]
        );
    }

    /// The guard of the class: a trap Tier 1 predicts decides refusals alone and ends no proof
    /// (`refusal::mark`), so a false one, planted at each state of each check of each program in
    /// turn, one return of two among them, erases no check the unplanted run keeps. A plant at
    /// every state of a check at once leaves no other state to prove what the plant skipped
    /// (the verification of 4918b1e, G). A check is erased only where exactly one obligation has
    /// its identity and it is proven (`Lower::proven`); with a trap planted, the checks so
    /// erased are among those the run without it erases. Before the separation of proof from
    /// refusal, a planted trap ended the state and proved what followed (the verifications of
    /// 229 found three such erasures from traps no run has).
    #[test]
    fn test_a_false_trap_prediction_erases_no_check() {
        type Key = CheckId;
        // Each check of a report, with whether it is erased: its one obligation proven.
        let erased = |r: &Report| -> Vec<(Key, bool)> {
            let mut all: Vec<(Key, usize, bool)> = Vec::new();
            for o in &r.obligations {
                match all.iter_mut().find(|(k, _, _)| *k == o.id) {
                    Some((_, n, e)) => {
                        *n += 1;
                        *e = *e && o.proven;
                    }
                    None => all.push((o.id, 1, o.proven)),
                }
            }
            all.into_iter().map(|(k, n, e)| (k, n == 1 && e)).collect()
        };
        // Code of one path, no check of which traps without the plant: a planted trap there is
        // refused at its own place and nowhere else, since nothing before it traps and nothing
        // after it is refused, the state past it being trapped.
        const STRAIGHT: &str = "pub fn f(x: u8, d: u8, i: usize, k: u8) -> u8 {\n  var xs: [4]u8 = [0, 0, 0, 0]\n  val q: u8 = x / d\n  xs[i] = q << k\n  val r: u8 = xs[i] + q\n  r\n}";
        let programs = [
            "pub fn takes0(xs: [0]u8) -> bool = true\n@checked\npub fn f(b: u8[0..=1], xs: [4]u8) -> u16\n  ensures takes0([result; 0]) and xs[result - 10] >= 0\n{\n  if b == 0 {\n    return 10\n  }\n  300\n}",
            "pub fn takes(xs: [2]u8) -> bool = true\n@checked\npub fn f(b: u8[0..=1], xs: [4]u8) -> u16\n  ensures takes([result, xs[result - 10]])\n{\n  if b == 0 {\n    return 10\n  }\n  300\n}",
            "pub fn g(x: u8, y: u8) -> bool = true\n@checked\npub fn f(b: u8[0..=1], xs: [4]u8, d: u8) -> u8\n  ensures g(result + 200, xs[result - 10]) and d / (b + 1) < 255\n{\n  if b == 0 {\n    return 10\n  }\n  100\n}",
            STRAIGHT,
            "pub fn f(n: u8, xs: [4]u8) -> u8 {\n  var i: u8 = 0\n  var s: u8 = 0\n  while i < n and i < 4 {\n    s = xs[i] / (i + 1)\n    i += 1\n  }\n  s\n}",
            "pub fn f(p: u8, xs: [4]u8) -> u8 {\n  val v: u8 = match p - 1 {\n    0 => xs[p]\n    _ => xs[0]\n  }\n  v\n}",
            // A quotient past a divisor predicted 0 lies outside both operands' types: a literal
            // dividend, mixed signedness, and the least value of a signed type by -1 (the
            // verification of 4918b1e, F).
            "pub fn f(d: u8, ys: [256]u8) -> u8 = ys[1000 / d]",
            "pub fn f(x: u8, d: i8, ys: [256]u8) -> u8 = ys[x / d]",
            "pub fn f(x: i8, d: i8, ys: [256]u8) -> u8 = ys[x / d + 128]",
            "pub fn f(x: u8, d: u8, ys: [256]u8) -> u8 {\n  val q: u16 = 1000 / d\n  ys[q]\n}",
            // A refinement past a narrowing predicted to trap at one return of two, whose
            // obligation the other return proves (the verification of 4918b1e, G).
            "@checked\npub fn f(b: u8[0..=1]) -> u16\n  ensures (if b <= 1 {\n    val t: u8[0..=20] = result\n    t >= 0\n  } else { true })\n{\n  if b == 0 {\n    return 10\n  }\n  30\n}",
            "pub struct P {\n  x: u8[0..=20]\n}\npub fn holdp(p: P) -> bool = true\n@checked\npub fn f(b: u8[0..=1]) -> u16\n  ensures (if b <= 1 { holdp(P(x: result)) } else { true })\n{\n  if b == 0 {\n    return 10\n  }\n  30\n}",
            // A refinement and a check past an integer argument's narrowing, the argument path of
            // a call, which no program above follows with anything a plant could erase (the
            // verification of 4bb847e, J).
            "pub fn takes(x: u8[0..=20]) -> bool = true\n@checked\npub fn f(b: u8[0..=1]) -> u16\n  ensures (if b <= 1 { takes(result) } else { true })\n{\n  if b == 0 {\n    return 10\n  }\n  30\n}",
            "pub fn g(x: u8) -> u8 = x\npub fn f(p: u16, i: usize, xs: [4]u8) -> u8 = g(p) + xs[i]",
        ];
        // Where a report refuses with `E0508`.
        let refused = |r: &Report| -> Vec<(usize, usize)> {
            r.diagnostics
                .iter()
                .filter(|d| d.code == "E0508")
                .map(|d| (d.primary.start, d.primary.end))
                .collect()
        };
        for src in programs {
            let whole = report(src);
            let (base, base_refused) = (erased(&whole), refused(&whole));

            let mut landed = 0;
            // Each site once, whatever return evaluates it (`CheckId::site`), where it reports;
            // an operation's result, which Tier 1 leaves to run time and never refuses, aside.
            let mut sites: Vec<(ObligationKind, Key, (usize, usize))> = Vec::new();
            for o in &whole.obligations {
                let refusable = matches!(
                    o.kind,
                    ObligationKind::Range
                        | ObligationKind::Index
                        | ObligationKind::Divisor
                        | ObligationKind::Shift
                ) && o.id.role != Role::Result;
                if refusable && sites.iter().all(|s| s.1 != o.id.site()) {
                    sites.push((o.kind, o.id.site(), (o.span.start, o.span.end)));
                }
            }
            assert!(sites.len() >= 2, "{}", src);
            for (kind, check, at) in sites {
                for n in 0..4 {
                    let plant = Some((check, n));
                    let planted = each_function(src, |_, f, callees, text| {
                        let mut steps = Steps::default();
                        walk(f, callees, text, (Ask::default(), plant), &mut steps).0
                    });
                    let planted = planted.last().cloned().unwrap_or_default();
                    // The plant traps at its own place. A false prediction may add a refusal past a
                    // join, one that a state the plant marks no longer lets through, but on code of
                    // one path, where one state reaches each check, it adds the planted check's alone,
                    // and a plant at a second state is none.
                    let planted_refused = refused(&planted);
                    if src == STRAIGHT {
                        assert!(base_refused.is_empty(), "{:?}", base_refused);
                        let want = if n == 0 { vec![at] } else { Vec::new() };
                        assert_eq!(
                            planted_refused, want,
                            "a trap planted at {:?} {:?}, state {}",
                            kind, check, n
                        );
                    }
                    landed += usize::from(planted_refused.contains(&at));
                    let planted = erased(&planted);
                    for (key, gone) in &planted {
                        assert!(
                        !gone || base.iter().any(|(k, e)| k == key && *e),
                        "a trap planted at {:?} {:?}, state {}, erases {:?}, which the run without it keeps, in {}",
                        kind,
                        at,
                        n,
                        key,
                        src
                    );
                    }
                }
            }
            assert!(
                landed > 0,
                "no planted trap is refused at its own place in {}",
                src
            );
        }
    }

    /// A value past a narrowing or an operation that Tier 1 predicts always traps is the whole of
    /// its type (`whole`): the join of its path with a live one is no wider than the
    /// type, so that a `match` past the join, which narrows its scrutinee into its own type,
    /// is proven there. Each program is a shape the generator wrote that Tier 1 refused with
    /// `E0502` while such a value kept its bounds outside the type: a shift's result, a
    /// quotient and a remainder by 0, and a value held in a variable, in a field and by a compound
    /// assignment.
    #[test]
    fn test_a_value_past_a_predicted_trap_lies_in_its_type() {
        let arms = "{\n    0 => 1\n    _ => 2\n  }\n}";
        let programs: [(String, &[&str]); 6] = [
            (format!("pub fn f(c: bool) -> u8 {{\n  match (if c {{ 1_u8 }} else {{ 11_u8 << 5 }}) {}", arms), &[]),
            (format!("pub fn f(c: bool, p: u8) -> u8 {{\n  val z: u8 = 0\n  match (if c {{ p / z }} else {{ 69_u8 }}) {}", arms), &["E0508"]),
            (format!("pub fn f(c: bool, p: u8) -> u8 {{\n  val z: u8 = 0\n  match (if c {{ 5_u8 }} else {{ p % z }}) {}", arms), &["E0508"]),
            (format!("pub fn f(c: bool, p: u16) -> u8 {{\n  var x: u8 = 1\n  if c {{\n    x = p + 300\n  }}\n  match (if c {{ x }} else {{ 1_u8 }}) {}", arms), &["E0508"]),
            (format!("pub struct S {{\n  a: u8\n}}\npub fn f(c: bool, p: u16) -> u8 {{\n  var s = S(a: 1)\n  if c {{\n    s = S(a: p + 300)\n  }}\n  match (if c {{ s.a }} else {{ 1_u8 }}) {}", arms), &["E0508"]),
            (format!("pub fn f(c: bool) -> u8 {{\n  var x: u8 = 100\n  if c {{\n    x += 200\n  }}\n  match (if c {{ x }} else {{ 1_u8 }}) {}", arms), &["E0508"]),
        ];
        let wrong: Vec<String> = programs
            .iter()
            .filter(|(src, want)| codes(src) != *want)
            .map(|(src, want)| format!("{:?}, not {:?}, in\n{}", codes(src), want, src))
            .collect();
        assert!(wrong.is_empty(), "{}", wrong.join("\n\n"));
        // Nor is it a value of no integer, which would prove a divisor past it vacuously: the
        // shift's result may be 0 to Tier 1, so the division keeps its run-time check.
        let past = "pub fn f(p: u8[11..=11], q: u8) -> u8 = q / (p << 5)";
        assert!(
            obligations(past).contains(&(ObligationKind::Divisor, false, false)),
            "{:?}",
            obligations(past)
        );
    }

    /// A `return` inside a routed `ensures`, which Tier 1 walks at each return, would walk the
    /// `ensures` again at it without end (the final pass of pull request 229 found `mn check`
    /// overflowing its stack). Such a clause is refused (`E0237`) before Tier 1 walks it, so the
    /// check ends with that one error, and Tier 1 has no arm of its own for it.
    #[test]
    fn test_a_return_inside_a_routed_ensures_is_refused_before_tier1() {
        for early in ["7", "2"] {
            let src = format!(
                "@checked\npub fn f(a: u8) -> u8\n  ensures (if result > 3 {{\n    return {}\n  }} else {{ result <= 3 }})\n{{\n  a\n}}",
                early
            );
            assert_eq!(codes(&src), ["E0237"], "{}", src);
        }
    }

    /// A routed `ensures`, walked at each return, proves what its calls need, a parameter's
    /// refinement and a `requires`, as a routed `requires` does on entry (`core-calculus.md`, item
    /// 8). Its error offers no `guard`, which would go before the return and read `result`, no
    /// binding of the body (the final pass of pull request 229).
    #[test]
    fn test_a_routed_ensures_proves_what_its_calls_need() {
        let routed = |clause: &str, early: u8| {
            format!(
                "pub fn small(x: u8[0..=3]) -> bool = true\npub fn ok(x: u8) -> bool\n  requires x > 3\n= true\n@checked\npub fn f(a: u8) -> u8\n  ensures {}\n{{\n  if a > 3 {{\n    return {}\n  }}\n  a\n}}",
                clause, early
            )
        };
        for (src, code) in [
            (routed("small(result)", 9), "E0502"),
            (routed("ok(result)", 9), "E0504"),
        ] {
            let d = diagnostics(&src);
            assert_eq!(
                d.iter().map(|d| d.code).collect::<Vec<_>>(),
                [code],
                "{}",
                src
            );
            assert_eq!(d[0].fixes, Vec::new(), "{}", src);
        }
        for src in [routed("small(result)", 2), routed("ok(result + 4)", 9)] {
            assert_eq!(codes(&src), Vec::<&str>::new(), "{}", src);
        }
    }

    /// Only an `ensures` is walked at a return: a routed `requires` holds on entry, where it is
    /// walked, so an assignment the body makes after it breaks nothing (the final pass of pull
    /// request 229 found every test passing with every clause walked at each return).
    #[test]
    fn test_only_an_ensures_is_walked_at_a_return() {
        assert_eq!(
            codes("pub fn ok(x: u8) -> bool\n  requires x > 3\n= true\n@checked\npub fn f(x: u8, mut d: u8) -> u8\n  requires d > 3\n  requires ok(d)\n{\n  d = 0\n  x\n}"),
            Vec::<&str>::new()
        );
    }

    /// A call whose callee's routed `ensures` divides by an argument the call makes 0 traps at
    /// that clause on every run, a trap Tier 1 predicts: it refuses nothing after the call, and
    /// proves nothing on the prediction, so the narrowing of its result keeps its run-time check,
    /// which no run reaches (`refusal::mark`). It is no refusal of the call, since the division
    /// stands in the callee, which traps there only for these arguments.
    #[test]
    fn test_a_call_whose_callee_clause_divides_by_zero_reaches_nothing_after_it() {
        let callee = "@checked
pub fn g(a: u8, b: u8) -> u8
  ensures a / b <= 255
= a
";
        let program = |arg: u8| {
            format!(
                "{}pub fn f(x: u8) -> u8 {{
  val r: u8 = g(x, {})
  r + 255
}}",
                callee, arg
            )
        };
        // The last narrowing of the module, `r + 255` into `f`'s result.
        let narrowing = |src: &str| -> Option<bool> {
            obligations(src)
                .into_iter()
                .filter(|(kind, _, _)| *kind == ObligationKind::Range)
                .map(|(_, _, proven)| proven)
                .next_back()
        };
        assert_eq!(narrowing(&program(0)), Some(false));
        assert_eq!(narrowing(&program(1)), Some(false));
        for arg in [0, 1] {
            assert!(!codes(&program(arg)).contains(&"E0508"), "{}", arg);
        }
    }

    #[test]
    fn test_a_narrowing_that_always_traps_is_an_error() {
        let d = diagnostics("pub fn f(x: u8) -> u8 {\n  val y: u8 = x + 300\n  y\n}");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].code, "E0508");
        assert_eq!(
            d[0].message,
            "Tier 1 proves `x + 300` is at least 300 here, outside `u8` (0 to 255), so this narrowing always traps"
        );
        assert!(d[0].fixes.is_empty());
        assert_eq!(
            messages("pub fn f(x: u8) -> i8 = x - 400"),
            ["Tier 1 proves `x - 400` is at most -145 here, outside `i8` (-128 to 127), so this narrowing always traps"]
        );
        // A constant near the domain's bound, whose bounds' sums once overflowed the octagon.
        assert_eq!(
            messages("pub fn f() -> usize = 5_i128 - 14761039043817650164173161250659845712_i128"),
            ["Tier 1 proves `5_i128 - 14761039043817650164173161250659845712_i128` is at most -14761039043817650164173161250659845707 here, outside `usize` (0 to 18446744073709551615), so this narrowing always traps"]
        );
        for src in [
            "pub fn f(x: u8) {\n  var y: u8 = 0\n  y = x + 256\n  _ = y\n}",
            "pub fn f(x: u8) -> [2]u8 {\n  var xs: [2]u8 = [0, 0]\n  xs[0] = x + 256\n  xs\n}",
            "pub fn g(a: u8) -> u8 = a\npub fn f(x: u8) -> u8 = g(x + 256)",
            "pub fn f(x: u8) -> u8 {\n  return x + 256\n}",
            "pub fn f(x: u8) -> [2]u8 = [x + 256, 0]",
            "pub fn f() -> u8[0..10] = 300",
            "pub fn f(xs: [2]u16[300..400]) -> [2]u8 = [xs[0], 0]",
            // A compound assignment's narrowing, reported at its right side, where the divisor's
            // check, another check at the same place, passes; and its plain form.
            "pub fn f(x: i8[-128..=-128]) -> i8 {\n  var v: i8 = x\n  v /= -1\n  v\n}",
            "pub fn f(x: i8[-128..=-128]) -> i8 {\n  var v: i8 = x\n  v = v / -1\n  v\n}",
            // A routed `ensures` whose narrowing traps at every return, once.
            "@checked\npub fn f(a: u8) -> u8\n  ensures (match result + 200 {\n    0 => true\n    _ => false\n  })\n{\n  if a > 3 {\n    return 100\n  }\n  60\n}",
        ] {
            assert_eq!(codes(src), ["E0508"], "{}", src);
        }
        // A value that may fit, at either end, and a place no path reaches, are not errors.
        for src in [
            "pub fn f(x: u8) -> u8 = x + 255 - 255",
            "pub fn f(x: u8) -> u8 {\n  val y: u8 = x - 255\n  y\n}",
            "pub fn f(x: u8) -> i16 {\n  val y: u8 = x + 255 - 255\n  y\n}",
            "pub fn f(x: u8) -> u8 {\n  if x > 255 {\n    val y: u8 = x + 300\n    return y\n  }\n  0\n}",
            "pub fn f(x: u128) -> u128 = x + 1",
            // Within the width, a shift whose value may fit: one by 8 always traps (`E0508` of
            // the shift, `test_an_operation_that_always_traps_is_an_error`).
            "pub fn f(x: u8[1..3]) -> u8 = x << 7 >> 7",
            "pub fn f(x: u8[1..3]) -> u8 = x << 7",
            "pub fn g(a: u8) -> bool = true\npub fn f(x: u8) -> bool = x > 255 and g(x + 300)",
            // A routed `ensures` whose narrowing traps at one return and not at another, whichever
            // comes first and however the other lets it through: a `match`'s scrutinee that fits
            // there, or that Tier 1 proves within its type, and a call's argument.
            "@checked\npub fn f(a: u8) -> u8\n  ensures (match result + 200 {\n    0 => true\n    _ => false\n  })\n{\n  if a > 3 {\n    return 100\n  }\n  0\n}",
            "@checked\npub fn f(a: u8) -> u8\n  ensures (match result + 200 {\n    0 => true\n    _ => false\n  })\n{\n  if a > 3 {\n    return 0\n  }\n  100\n}",
            "@checked\npub fn f(a: u8) -> u8\n  ensures (match result + 200 {\n    0 => true\n    _ => false\n  })\n{\n  if a > 3 {\n    return 100\n  }\n  a\n}",
            "pub fn g(x: u8) -> bool = true\n@checked\npub fn f(a: u8) -> u8\n  ensures g(result + 200)\n{\n  if a > 3 {\n    return 100\n  }\n  0\n}",
        ] {
            assert!(!codes(src).contains(&"E0508"), "{}", src);
        }
        assert_eq!(codes("pub fn f(x: u8) -> u8 = x + 255"), NONE);
        assert_eq!(
            messages("pub fn f(xs: [2]u16[300..400]) -> [2]u8 = xs"),
            ["Tier 1 proves the value is at least 300 here, outside `u8` (0 to 255), so this narrowing always traps"]
        );
    }

    #[test]
    fn test_run_time_checks_say_what_they_check() {
        let details = |src: &str| -> Vec<(ObligationKind, String)> {
            report(src)
                .obligations
                .into_iter()
                .map(|o| (o.kind, o.detail))
                .collect()
        };
        assert_eq!(
            details("pub fn f(xs: [4]u8, i: usize, d: u8, k: u8) -> u8 = xs[i] / d << k"),
            [
                (Index, "into an array of 4".to_string()),
                (Divisor, String::new()),
                (Shift, "below 8".to_string()),
                (Range, "into `u8`".to_string()),
                (Range, "into `u8`".to_string()),
            ]
        );
        assert_eq!(
            details("pub fn f(k: u8[0..8]) -> i64 = 1 << k"),
            [
                (Shift, "below 64".to_string()),
                (Range, "into `i64`".to_string()),
                (Range, "into `i64`".to_string()),
            ]
        );
        assert_eq!(
            details("pub fn f(x: u8) -> u8[0..10]\n  ensures result < 9\n= x")
                .into_iter()
                .filter(|d| d.0 != Range)
                .collect::<Vec<_>>(),
            [(Refinement, String::new()), (Ensures, String::new())]
        );
    }

    #[test]
    fn test_a_prove_function_trusts_the_clauses_outside_the_fragment() {
        let src = "@prove\npub fn half(x: u8) -> u8\n  requires x % 2 == 0\n  requires x < 200\n  ensures result * 2 == x\n= x / 2\n@prove\npub fn g(n: u8) -> u8 {\n  var i: u8 = 0\n  while i < n invariant i != 300_u16 invariant i <= n {\n    i += 1\n  }\n  i\n}\n@checked\npub fn h(x: u8)\n  requires x != 3\n{\n}";
        let all: Vec<(u32, u32, String)> = reports(src)
            .into_iter()
            .flat_map(|r| r.axioms)
            .map(|(s, t)| (s.line, s.col, t))
            .collect();
        assert_eq!(
            all,
            [
                (4, 12, "requires x % 2 == 0 of half".to_string()),
                (6, 11, "ensures result * 2 == x of half".to_string()),
                (11, 25, "invariant i != 300_u16 in g".to_string()),
            ]
        );
        assert_eq!(codes(src), NONE);
    }

    #[test]
    fn test_the_header_holds_what_callers_read() {
        let text = module("pub fn f(mut x: u8[0..3], ys: [2]bool) -> u8\n  requires x > 0\n  ensures result < 9\n{\n  x\n}");
        let m = mente_syntax::parse_module(&text).unwrap();
        let f = mente_syntax::parse_bodies(&text, &m)
            .remove(0)
            .syntax
            .unwrap();
        assert_eq!(
            header(&f),
            "(mut x: u8[0..3], ys: [2]bool) u8 ((requires (> x 0)) (ensures (< result 9)))"
        );
        // Each part a caller reads changes it, a clause's kind with its text unchanged among them.
        let of = |src: &str| {
            let text = module(src);
            let m = mente_syntax::parse_module(&text).unwrap();
            header(
                &mente_syntax::parse_bodies(&text, &m)
                    .remove(0)
                    .syntax
                    .unwrap(),
            )
        };
        let base = "pub fn f(x: u8, y: u8) -> u8\n  requires x > 0\n= x";
        for edit in [
            base.replace("requires", "ensures"),
            base.replace("requires", "decreases"),
            base.replace("(x: u8", "(mut x: u8"),
            base.replace("y: u8)", "z: u8)"),
            base.replace("y: u8)", "y: u8[0..9])"),
            base.replace("-> u8", "-> u16"),
        ] {
            assert_ne!(of(&edit), of(base), "{}", edit);
        }
        assert_eq!(of(&base.replace("= x", "= y")), of(base));
        let text = module("pub fn g() {\n}");
        let m = mente_syntax::parse_module(&text).unwrap();
        let g = mente_syntax::parse_bodies(&text, &m)
            .remove(0)
            .syntax
            .unwrap();
        assert_eq!(header(&g), "()  ()");
        assert_eq!(Routing::of(&[]), Routing::default());
    }

    /// What Tier 1 reads of a callee holds its header's nodes alone, the first ones the parser
    /// builds, and none of its body's: the review of pull request 190 found its tree the whole
    /// function's, so that a read of the body compiled. The header renders from them as from
    /// the whole tree, refinements and clauses included.
    #[test]
    fn test_a_callee_holds_its_headers_nodes_alone() {
        let text = module("pub fn f(x: u8[0..10], ys: [2]u8) -> u8[0..=9]\n  requires x < 9\n  ensures result <= x\n{\n  var s: u8 = x\n  while s < 9 {\n    s += ys[0] % 2 + 1\n  }\n  s % 10\n}");
        let m = mente_syntax::parse_module(&text).unwrap();
        let f = mente_syntax::parse_bodies(&text, &m)
            .remove(0)
            .syntax
            .unwrap();
        let h = Header::of(&f);
        let c = Callee::of(&h);
        let t = c.tree();
        assert_eq!(t.counts(), f.header);
        assert!(t.stmts.is_empty() && t.blocks.is_empty(), "{:?}", t);
        assert!(t.exprs.len() < f.tree.exprs.len() && t.types.len() < f.tree.types.len());
        let rendered = |tree: &Tree| {
            let mut parts: Vec<String> =
                c.params().iter().map(|p| tree.render_type(p.ty)).collect();
            parts.extend(c.result().map(|r| tree.render_type(r)));
            parts.extend(c.contracts().iter().map(|k| tree.render_expr(k.expr)));
            parts
        };
        assert_eq!(rendered(t), rendered(&f.tree));
        assert_eq!(
            rendered(t),
            [
                "u8[0..10]",
                "[2]u8",
                "u8[0..=9]",
                "(< x 9)",
                "(<= result x)"
            ]
        );
    }

    /// The messages of the fixes of the only diagnostic of `src`, which must be an `E0502`.
    fn fix_messages(src: &str) -> Vec<String> {
        let d = diagnostics(src);
        assert_eq!(codes(src), ["E0502"], "{}", src);
        d[0].fixes.iter().map(|f| f.message.clone()).collect()
    }

    #[test]
    fn test_a_refined_var_is_offered_before_the_guard() {
        let src = "pub fn index_of_max(a: [8]i32) -> usize[0..8] {\n  var best: usize = 0\n  var i: usize = 1\n  while i < 8 {\n    if a[i] > a[best] {\n      best = i\n    }\n    i += 1\n  }\n  best\n}";
        let d = diagnostics(src);
        assert_eq!(codes(src), ["E0502"]);
        assert_eq!(d[0].fixes.len(), 2);
        let fix = &d[0].fixes[0];
        assert_eq!(fix.message, "declare `best` as `usize[0..8]`");
        assert_eq!(fix.applicability, Applicability::MachineApplicable);
        assert!(d[0].fixes[1].message.starts_with("insert `guard best < 8"));
        let text = module(src);
        let applied = apply_fix(&text, fix).unwrap();
        assert!(applied.contains("var best: usize[0..8] = 0"), "{}", applied);
        assert!(check_source(&applied).is_ok(), "{}", applied);
    }

    #[test]
    fn test_the_refined_var_may_be_one_the_value_does_not_read() {
        // `lo`, which the result reads, is tried first and fails at `lo = mid + 1`; `hi`, named
        // with it in the loop's condition, directly or through arithmetic, a negation included,
        // bounds it.
        let search = |cond: &str| {
            format!("pub fn lower_bound(a: [16]i32, x: i32) -> usize[0..=16] {{\n  var lo: usize = 0\n  var hi: usize = 16\n  while {} {{\n    val mid = lo + (hi - lo) / 2\n    if a[mid] < x {{\n      lo = mid + 1\n    }} else {{\n      hi = mid\n    }}\n  }}\n  lo\n}}", cond)
        };
        // A parameter is bounded by a `var` a `guard` compares it with.
        let param = "pub fn f(a: [16]i32, n: usize) -> usize[0..=16] {\n  var hi: usize = 16\n  while hi > 0 and a[hi - 1] > 0 {\n    hi -= 1\n  }\n  guard n <= hi else {\n    return 0\n  }\n  n\n}";
        for src in [
            search("lo < hi"),
            search("hi - lo > 0"),
            search("-hi < -lo"),
            param.to_string(),
        ] {
            assert_eq!(
                fix_messages(&src)[0],
                "declare `hi` as `usize[0..=16]`",
                "{}",
                src
            );
            let applied = apply_fix(&module(&src), &diagnostics(&src)[0].fixes[0]).unwrap();
            assert!(check_source(&applied).is_ok(), "{}", applied);
        }
    }

    #[test]
    fn test_no_refined_var_is_offered_unless_tier1_then_proves_the_function() {
        // Declared `usize[0..8]`, `x` would fail at its own declaration instead.
        let moved = "pub fn f(n: usize) -> usize[0..8] {\n  var x: usize = n\n  x = x / 2\n  x\n}";
        // `n`, a parameter, is never offered: refined, it would only move the obligation to every
        // caller. Declared `usize[0..8]`, `k`, which the loop compares with `n`, fits, but the
        // result still fails.
        let unrelated = "pub fn f(n: usize) -> usize[0..8] {\n  var k: usize = 0\n  while k < n and k < 3 {\n    k += 1\n  }\n  n\n}";
        // With only a `val`, nothing is offered, and a `var` of another integer type is not.
        let val = "pub fn f(n: usize) -> usize[0..8] {\n  val x: usize = n % 9\n  x\n}";
        let other_type = "pub fn f(a: [8]i32) -> usize[0..8] {\n  var best: u32 = 0\n  var i: u32 = 1\n  while i < 8 {\n    if a[i] > a[best] {\n      best = i\n    }\n    i += 1\n  }\n  best\n}";
        // A bound that names a parameter is not offered.
        let named = "pub fn f(a: [8]i32, n: usize[1..=8]) -> usize[0..n] {\n  var best: usize = 0\n  var i: usize = 1\n  while i < n {\n    if a[i] > a[best] {\n      best = i\n    }\n    i += 1\n  }\n  best\n}";
        for src in [moved, unrelated, val, other_type, named] {
            let messages = fix_messages(src);
            assert!(
                messages.iter().all(|m| !m.starts_with("declare")),
                "{}: {:?}",
                src,
                messages
            );
        }
    }
    /// A divisor whose value is empty, after a shift whose narrowing always traps, is no
    /// division by zero in Tier 1 itself: the shift stays a run-time check, and the rest is
    /// checked.
    #[test]
    fn test_a_divisor_after_a_narrowing_that_always_traps_is_checked_without_a_crash() {
        for src in [
            "pub fn f() -> i8 = 7_i8 / (0_u8 - 1 >> 5)",
            "pub fn f() -> i8 = 7_i8 % (0_u8 - 1 >> 5)",
            "pub fn f(x: i8) -> i8 = x / (0_u8 - 1 >> 5)",
        ] {
            assert_eq!(codes(src), NONE, "{}", src);
            assert!(!report(src).obligations.is_empty(), "{}", src);
        }
    }

    /// Every argument of a call is evaluated before any enters its parameter's type, as the
    /// reference interpreter has it: a narrowing inside a later argument comes first, and knows
    /// nothing that an earlier argument's narrowing would establish.
    #[test]
    fn test_arguments_are_narrowed_once_all_are_evaluated() {
        let src = "fn g(a: u16) -> u8 = 0
fn f(a: u8, b: u8) -> u8 = a
pub fn h(x: i8) -> u8 = f(x, g(x))";
        let r = report(src);
        let at = |col: u32| {
            r.obligations
                .iter()
                .filter(|o| o.kind == Range && o.span.line == 4 && o.span.col == col)
                .map(|o| o.proven)
                .collect::<Vec<_>>()
        };
        // `x` into `g`'s `u16` first, which may trap; then `x` into `f`'s `u8`, which
        // the check before makes safe.
        assert_eq!(at(32), [false]);
        assert_eq!(at(27), [true]);
        let structs = "pub struct P {
  a: u128
}
fn take(a: u8, p: P) -> u8 = a
pub fn k(x: i8) -> u8 = take(x, P(a: x))";
        let r = report(structs);
        let field: Vec<bool> = r
            .obligations
            .iter()
            .filter(|o| o.kind == Range && o.span.line == 6 && o.span.col == 38)
            .map(|o| o.proven)
            .collect();
        assert_eq!(field, [false]);
    }

    /// Tier 1 follows a scalar field path of a local binding or a parameter, nested ones
    /// included, as it follows a local: a store and a struct literal set it, a copy of the
    /// struct copies it, a whole-struct assignment resets it, all of a literal's values read as
    /// they were before any lands, and a call that takes the struct `mut` leaves it its type
    /// and refinement alone. An element of an array of structs stays unfollowed.
    #[test]
    fn test_field_paths_are_followed_as_locals() {
        let decls = "pub struct P {\n  a: u8\n  b: u8\n}\npub struct O {\n  p: P\n  w: u8\n}\nfn touch(mut p: P) {\n  p.a = 7\n}\n";
        let with = |f: &str| format!("{}{}", decls, f);
        for f in [
            // A store, then a read.
            "pub fn f(mut p: P) -> u8[0..1] {\n  p.a = 0\n  p.a\n}",
            // A struct literal sets each path, from a refined value.
            "pub fn f(x: u8[0..5]) -> u8[0..5] {\n  val p = P(a: x, b: 2)\n  p.a\n}",
            // A nested path.
            "pub fn f(mut o: O) -> u8[3..4] {\n  o.p.b = 3\n  o.p.b\n}",
            "pub fn f(x: u8[1..2]) -> u8[1..2] {\n  val o = O(p: P(a: x, b: 0), w: 0)\n  o.p.a\n}",
            // A copy of the struct copies its paths, as a relation.
            "pub fn f(mut p: P) -> u8[3..4] {\n  p.a = 3\n  val q = p\n  q.a\n}",
            // A struct field stored whole.
            "pub fn f(mut o: O) -> u8[4..5] {\n  o.p = P(a: 4, b: 4)\n  o.p.a\n}",
            // A swap reads each value as it was.
            "pub fn f(mut p: P) -> u8[2..3] {\n  p.a = 1\n  p.b = 2\n  p = P(a: p.b, b: p.a)\n  p.a\n}",
            "pub fn f(mut p: P) -> u8[1..2] {\n  p.a = 1\n  p.b = 2\n  p = P(a: p.b, b: p.a)\n  p.b\n}",
            // A compound store.
            "pub fn f(mut p: P) -> u8[6..7] {\n  p.a = 5\n  p.a += 1\n  p.a\n}",
            // A quotient that reads a path another lands in first reads it as it was.
            "pub fn f(mut p: P) -> u8[2..3] {\n  p.a = 4\n  p.b = 8\n  p = P(a: p.b, b: p.a / 2)\n  p.b\n}",
            // A value that reads its own path keeps its relation to it.
            "pub fn f(mut p: P, x: u8[0..100]) -> u8[1..2] {\n  p.a = x\n  p = P(a: p.a + 1, b: 0)\n  p.a - x\n}",
            // A `requires` over a `mut` parameter's field reads the argument's at the call, and
            // an `ensures` over a read-only one's reads it after.
            "fn need(mut q: P)\n  requires q.a > 2\n{\n  q.a = 0\n}\npub fn f(x: u8[3..9]) {\n  var q = P(a: x, b: 0)\n  need(mut q)\n}",
            "fn get(q: P) -> u8\n  ensures result == q.a\n= q.a\npub fn f(x: u8[3..4]) -> u8[3..4] = get(P(a: x, b: 0))",
            // A clause over a nested path reads the argument's.
            "fn deep(o: O) -> u8\n  requires o.p.a > 2\n= o.p.a\npub fn f(x: u8[3..9]) -> u8 = deep(O(p: P(a: x, b: 0), w: 0))",
            // An array field's `.len` is a constant in a clause.
            "pub struct B {\n  xs: [3]u8\n}\npub fn f(b: B) -> u8\n  requires b.xs.len == 3\n= b.xs[2]",
            // A literal's earlier value that a later one changes reads as it was.
            "pub fn f(mut p: P) -> u8[0..1] {\n  p.a = 0\n  val q = P(a: p.a, b: bump(mut p))\n  q.a\n}\nfn bump(mut p: P) -> u8 {\n  p.a = 9\n  0\n}",
        ] {
            assert_eq!(codes(&with(f)), NONE, "{}", f);
        }
        for f in [
            // A whole-struct assignment resets it.
            "pub fn f(mut p: P, q: P) -> u8[0..1] {\n  p.a = 0\n  p = q\n  p.a\n}",
            // A call that takes the struct `mut` leaves its type alone.
            "pub fn f(mut p: P) -> u8[0..1] {\n  p.a = 0\n  touch(mut p)\n  p.a\n}",
            "pub fn f(mut o: O) -> u8[0..1] {\n  o.p.a = 0\n  touch(mut o.p)\n  o.p.a\n}",
            // A loop that changes it leaves it its type at the loop's head, a call inside a struct
            // literal included.
            "pub fn f(mut p: P) -> u8[0..1] {\n  p.a = 0\n  var i: u8 = 0\n  while i < 3 {\n    p.a = 5\n    i += 1\n  }\n  p.a\n}",
            "pub fn f(mut p: P) -> u8[0..1] {\n  p.a = 0\n  var i: u8 = 0\n  while i < 3 {\n    _ = O(p: P(a: 0, b: bump(mut p)), w: 0)\n    i += 1\n  }\n  p.a\n}\nfn bump(mut p: P) -> u8 {\n  p.a = 9\n  0\n}",
            // An element of an array of structs is not followed.
            "pub fn f(mut ps: [2]P) -> u8[0..1] {\n  ps[0].a = 0\n  ps[0].a\n}",
        ] {
            assert_eq!(codes(&with(f)), ["E0502"], "{}", f);
        }
        assert_eq!(
            messages(&with("pub fn f(mut p: P) -> u8[0..1] {\n  p.a = 0\n  touch(mut p)\n  p.a\n}")),
            ["Tier 1 cannot rule out `p.a = 1, p.b = 0`, outside `u8[0..1]`, the type of the result of `f`"]
        );
        // A value of paths in scope that is not one names them; one Tier 1 reads afresh, an
        // array element's field, is named alone though a struct is in scope.
        assert_eq!(
            messages(&with("pub fn f(mut p: P) -> u8[0..1] {\n  p.a = 0\n  touch(mut p)\n  p.a + 0\n}")),
            ["Tier 1 cannot rule out `p.a = 1, p.b = 0`, where `p.a + 0` is 1, outside `u8[0..1]`, the type of the result of `f`"]
        );
        assert_eq!(
            messages(&with("pub fn f(mut ps: [2]P, q: P) -> u8[0..1] {\n  ps[0].a = 0\n  ps[0].a\n}")),
            ["Tier 1 cannot rule out that `ps[0].a` is 1, outside `u8[0..1]`, the type of the result of `f`; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that"]
        );
        // A binding's paths are followed only where, with them, the function stays within the
        // cap: here the result, `x`, `y`, the two field reads, the temporaries, the scratch and
        // the probe take 9 variables, so 119 fields fit, the function staying relational, and
        // 120 do not, and a binding past it is not followed, as an element is.
        let wide = |n: usize| {
            let fields: String = (0..n)
                .map(|k| {
                    format!(
                        "  f{}: u8
",
                        k
                    )
                })
                .collect();
            format!(
                "pub struct W {{
{}}}
",
                fields
            )
        };
        let edge = "pub fn f(mut w: W, x: u8, y: u8) -> u8[1..=255] {
  w.f0 = 0
  guard x < y else {
    return 1
  }
  y - x + w.f0
}";
        assert_eq!(codes(&format!("{}{}", wide(119), edge)), NONE);
        assert_eq!(codes(&format!("{}{}", wide(120), edge)), ["E0502"]);
        // Bindings share what is left, 120 here: after a struct of 2 fields, one of 119 does not
        // fit, though it would alone.
        let two = "pub struct V {
  a: u8
  b: u8
}
pub fn f(mut p: V, mut q: W) -> u8[0..1] {
  p.a = 0
  q.f0 = 0
  q.f0
}";
        assert_eq!(codes(&format!("{}{}", wide(119), two)), ["E0502"]);
    }

    /// A struct that contains itself, which no value has (`E0225`), has no paths to follow,
    /// directly or through another struct, and Tier 1 ends on a binding of it.
    #[test]
    fn test_a_struct_that_contains_itself_has_no_paths_to_follow() {
        // A cycle with no integer field on it, directly or through another struct: its paths
        // would go on without end, using none of the room.
        for (decls, name) in [
            ("struct P {\n  a: P\n}\n", "P"),
            (
                "struct A {\n  b: B\n}\nstruct B {\n  a: A\n  n: u8\n}\n",
                "A",
            ),
            (
                "struct Q {\n  n: u8\n  p: P\n}\nstruct P {\n  a: P\n}\n",
                "Q",
            ),
        ] {
            let src = module(decls);
            let m = mente_syntax::parse_module(&src).unwrap();
            let parsed = mente_syntax::parse_structs(&src, &m);
            let (structs, declared) = crate::structs::declare(&m, &parsed, &[]);
            assert!(declared.iter().any(|d| d.code == "E0225"), "{}", decls);
            let mut room = RELATIONAL_LIMIT;
            assert!(
                scalar_paths(&structs, name, &mut room).is_none(),
                "{}",
                decls
            );
            // A binding of it is not followed, and Tier 1 ends.
            let r = report(&format!("{}pub fn e(p: {}) -> u8 = 0", decls, name));
            assert!(r.diagnostics.is_empty(), "{:?}", r.diagnostics);
        }
        // Two fields of one struct that is no cycle are each followed.
        let src = module("struct L {\n  n: u8\n}\nstruct T {\n  a: L\n  b: L\n}\n");
        let m = mente_syntax::parse_module(&src).unwrap();
        let parsed = mente_syntax::parse_structs(&src, &m);
        let (structs, _) = crate::structs::declare(&m, &parsed, &[]);
        let mut room = RELATIONAL_LIMIT;
        let paths = scalar_paths(&structs, "T", &mut room).unwrap();
        assert_eq!(
            paths.iter().map(|p| p.0.join(".")).collect::<Vec<_>>(),
            ["a.n", "b.n"]
        );
    }

    /// The field paths of a struct are listed no further than the room they may take: structs
    /// nested level by level, whose paths double with each level, are given up on when their
    /// count, which takes a step per struct and per field, passes the room, and the walk that
    /// lists them takes a step per level of nesting for each path it lists
    /// ([`test_counting_a_structs_paths_takes_a_step_per_struct`]).
    #[test]
    fn test_field_paths_are_listed_no_further_than_the_cap() {
        let mut src = String::from("module t\npub struct S0 {\n  a: u8\n  b: u8\n}\n");
        for k in 1..=40 {
            src.push_str(&format!(
                "pub struct S{} {{\n  l: S{}\n  r: S{}\n}}\n",
                k,
                k - 1,
                k - 1
            ));
        }
        let m = mente_syntax::parse_module(&src).unwrap();
        let parsed = mente_syntax::parse_structs(&src, &m);
        let (structs, _) = crate::structs::declare(&m, &parsed, &[]);
        let mut room = RELATIONAL_LIMIT;
        let paths = scalar_paths(&structs, "S5", &mut room).unwrap();
        assert_eq!((paths.len(), room), (64, RELATIONAL_LIMIT - 64));
        assert_eq!(paths[1].0, ["l", "l", "l", "l", "l", "b"]);
        // Paths past the room take none of it.
        let mut room = RELATIONAL_LIMIT;
        assert!(scalar_paths(&structs, "S40", &mut room).is_none());
        assert_eq!(room, RELATIONAL_LIMIT);
        // A function of such bindings, of 2^21 paths each within the size a value may have,
        // follows none of them, and checks.
        let upto = src.find("pub struct S21").unwrap();
        let path = format!("u{}.a", ".l".repeat(20));
        let deep = format!(
            "{}pub fn f(s: S20, t: S20) -> u8[0..1] {{\n  var u = s\n  u = t\n  {}\n}}\n",
            &src["module t\n".len()..upto],
            path
        );
        assert_eq!(
            messages(&deep),
            [format!(
                "Tier 1 cannot rule out that `{}` is 1, outside `u8[0..1]`, the type of the result of `f`{}",
                path,
                crate::asked::BIND_IT
            )]
        );
    }

    /// Counting a struct's scalar paths takes a step per struct, however many paths its nesting
    /// doubles to, and listing them a step per level for each path listed: the review of pull
    /// request 184 found structs nested forty levels deep whose leaves are no integers, an empty
    /// array or a `bool`, which the walk that charged the room for integers alone visited
    /// 2^41 times and never ended on. Steps are counted, not timed.
    #[test]
    fn test_counting_a_structs_paths_takes_a_step_per_struct() {
        let nested = |leaf: &str, levels: usize| {
            let mut src = format!(
                "module t
pub struct S0 {{
  a: {}
}}
",
                leaf
            );
            for k in 1..=levels {
                src.push_str(&format!(
                    "pub struct S{} {{
  l: S{}
  r: S{}
}}
",
                    k,
                    k - 1,
                    k - 1
                ));
            }
            src
        };
        let count = |src: &str, name: &str| {
            let m = mente_syntax::parse_module(src).unwrap();
            let parsed = mente_syntax::parse_structs(src, &m);
            let (structs, declared) = crate::structs::declare(&m, &parsed, &[]);
            assert!(declared.is_empty(), "{:?}", declared);
            let (mut room, mut visits) = (RELATIONAL_LIMIT, 0);
            let paths = scalar_paths_counted(&structs, name, &mut room, &mut visits);
            (paths.map(|p| p.len()), visits)
        };
        // Leaves of no integer: no path, a step per struct to count, and one into the outermost
        // to list none. Thirty levels of `bool` keep within the size a value may have (`E0223`).
        let empty = [("[0]u8", 40), ("bool", 30)];
        for (leaf, levels) in empty {
            let outermost = format!("S{}", levels);
            assert_eq!(
                count(&nested(leaf, levels), &outermost),
                (Some(0), levels + 2),
                "{}",
                leaf
            );
        }
        // Integer leaves past the room: given up on after the count, which listed nothing.
        assert_eq!(count(&nested("u8", 30), "S30"), (None, 31));
        // Within the room: the 64 paths of six levels, each listed in a step per level.
        let (paths, visits) = count(&nested("u8", 6), "S6");
        assert_eq!(paths, Some(64));
        assert!(visits <= 7 + 64 * 7, "{}", visits);
        // A function of such a binding checks, of either leaf.
        for (leaf, levels) in empty {
            let src = format!(
                "{}pub fn f(s: S{}) -> u8 = 0
",
                nested(leaf, levels),
                levels
            );
            assert_eq!(
                codes(
                    &src["module t
"
                    .len()..]
                ),
                NONE,
                "{}",
                leaf
            );
        }
    }

    /// A measure over a field path proves where it gets smaller: a loop's `decreases k.n` with
    /// `k.n -= 1` each round, and a recursion's over a `u32` field. One that fails names a
    /// valuation, and offers a `guard` only where Tier 1 follows what it reads: at a call
    /// whose argument is a struct literal, the field's value, not the literal's field.
    #[test]
    fn test_measures_over_field_paths() {
        let decls = "pub struct C {\n  n: u32\n  s: i32\n}\nfn next(c: C) -> C = c\n";
        let with = |f: &str| format!("{}{}", decls, f);
        for f in [
            "pub fn f(c: C) -> u32 {\n  var k = c\n  while k.n > 0\n    decreases k.n\n  {\n    k.n -= 1\n  }\n  k.n\n}",
            "pub fn f(c: C) -> u32\n  decreases c.n\n{\n  if c.n == 0 {\n    return 0\n  }\n  f(C(n: c.n - 1, s: c.s))\n}",
        ] {
            assert_eq!(codes(&with(f)), NONE, "{}", f);
        }
        let negative = with("pub fn f(c: C) -> u32\n  decreases c.s\n{\n  if c.s == 0 {\n    return 0\n  }\n  f(C(n: c.n, s: c.s - 1))\n}");
        let d = diagnostics(&negative);
        assert_eq!(d.len(), 1, "{:?}", d);
        assert_eq!(
            d[0].message,
            "Tier 1 cannot rule out `c.n = 0, c.s = 0`, where the measure `c.s` of `f` is negative at this call: a `decreases` measure is never negative"
        );
        assert!(
            d[0].fixes[0].edits[0]
                .replacement
                .contains("guard c.s - 1 >= 0 else"),
            "{}",
            d[0].fixes[0].edits[0].replacement
        );
        // Applied, the guard proves it.
        let src = module(&negative);
        let fixed = crate::gate::apply_fix(&src, &d[0].fixes[0]).unwrap();
        assert!(crate::check_source(&fixed).is_ok(), "{}", fixed);
        // Of a call's result, which Tier 1 does not follow: no guard, and the message says so.
        let opaque = with("pub fn f(c: C) -> u32\n  decreases c.s\n{\n  if c.s == 0 {\n    return 0\n  }\n  f(next(c))\n}");
        let d = diagnostics(&opaque);
        assert_eq!(
            d.iter().map(|d| d.code).collect::<Vec<_>>(),
            ["E0507", "E0507"]
        );
        assert!(d[0].fixes.is_empty(), "{:?}", d[0].fixes);
        assert!(
            d[0].message.ends_with("at this call it is `next(c).s`, which reads a value Tier 1 does not follow, so no `guard` it can use states it"),
            "{}",
            d[0].message
        );
        // A loop's measure over an element's field: no guard either.
        let element = with("pub fn f(mut cs: [1]C) -> u32 {\n  while cs[0].s > 0\n    decreases cs[0].s\n  {\n    cs[0].s -= 1\n  }\n  0\n}");
        let d = diagnostics(&element);
        assert!(d.iter().all(|d| d.code == "E0507"), "{:?}", d);
        assert!(d.iter().all(|d| d.fixes.is_empty()), "{:?}", d);
    }

    /// A failed `requires` or `ensures` offers a `guard` in the terms of the call or the return
    /// only where Tier 1 follows every value it reads there, a struct literal's field value, a
    /// followed path or an array's `.len`, and that guard, applied, proves it; otherwise the
    /// message says what the clause reads there.
    #[test]
    fn test_clauses_offer_only_guards_tier1_can_use() {
        let decls = "pub struct O {\n  w: u8\n}\nfn mk(x: u8) -> O = O(w: x)\nfn needs(i: O) -> u8\n  requires i.w > 2\n= i.w\nfn below(i: O) -> u8\n  requires -i.w < -2_i8\n= i.w\nfn lens(xs: [3]u8) -> u8\n  requires xs.len > 3\n= 0\n";
        let with = |f: &str| format!("{}{}", decls, f);
        // What Tier 1 follows proves the clause where it holds.
        assert_eq!(
            codes(&with("pub fn f(x: u8[3..9]) -> u8 = below(O(w: x))")),
            NONE
        );
        for (f, guard) in [
            (
                "pub fn f(x: u8, y: u8) -> O\n  ensures result.w == x\n= O(w: y)",
                "y == x",
            ),
            (
                "pub fn f(i: O) -> O\n  ensures result.w > 2\n= i",
                "i.w > 2",
            ),
            ("pub fn f(x: u8) -> u8 = needs(O(w: x))", "x > 2"),
            (
                "pub fn f(x: u8[0..9]) -> u8 = needs(O(w: x + 1))",
                "x + 1 > 2",
            ),
            ("pub fn f(i: O) -> u8 = needs(i)", "i.w > 2"),
            ("pub fn f(x: u8) -> u8 = below(O(w: x))", "-x < -2_i8"),
            ("pub fn f(ys: [3]u8) -> u8 = lens(ys)", "ys.len > 3"),
            (
                "pub fn f(xs: [3]u8) -> u8\n  ensures result == xs.len\n= 0",
                "0 == xs.len",
            ),
        ] {
            let src = with(f);
            let d = diagnostics(&src);
            assert_eq!(d.len(), 1, "{}: {:?}", f, d);
            assert!(
                d[0].fixes[0]
                    .message
                    .contains(&format!("guard {} else", guard)),
                "{}: {}",
                f,
                d[0].fixes[0].message
            );
            let fixed = crate::gate::apply_fix(&module(&src), &d[0].fixes[0]).unwrap();
            assert!(crate::check_source(&fixed).is_ok(), "{}", fixed);
        }
        for (f, there) in [
            (
                "pub fn f(x: u8) -> u8 = needs(mk(x))",
                "at this call the clause is `mk(x).w > 2`",
            ),
            (
                "pub fn f(xs: [2]O) -> u8 = needs(xs[0])",
                "at this call the clause is `xs[0].w > 2`",
            ),
            (
                "pub fn f(x: u8) -> u8 = needs(O(w: x * 2))",
                "at this call the clause is `x * 2 > 2`",
            ),
            (
                "pub fn f(x: u8) -> O\n  ensures result.w == x\n= mk(x)",
                "at its end the clause is `mk(x).w == x`",
            ),
            (
                "pub fn f(x: u8) -> u8\n  ensures result == x\n= mk(x).w",
                "at its end the clause is `mk(x).w == x`",
            ),
            (
                "pub fn f(x: u8[0..9]) -> u8 = needs(O(w: x + mk(x).w))",
                "at this call the clause is `x + mk(x).w > 2`",
            ),
            (
                "pub struct L {\n  len: u8\n}\npub fn f(ls: [1]L) -> u8 = needs(O(w: ls[0].len))",
                "at this call the clause is `ls[0].len > 2`",
            ),
        ] {
            let d = diagnostics(&with(f));
            assert_eq!(d.len(), 1, "{}: {:?}", f, d);
            assert!(d[0].fixes.is_empty(), "{}: {:?}", f, d[0].fixes);
            assert!(
                d[0].message.ends_with(&format!(
                    "; {}, which reads a value Tier 1 does not follow, so no `guard` it can use states it",
                    there
                )),
                "{}: {}",
                f,
                d[0].message
            );
        }
    }

    /// A value entering a refined field is proven where the struct is built and where the field
    /// is stored, a `mut` field argument's on its way back too; a refined field's range is a
    /// fact wherever it is read, of a field of a field and of an element's field too.
    #[test]
    fn test_refined_fields_are_proven_where_they_enter_and_known_where_read() {
        let d = "pub struct D {
  d: u8[0..10]
}
";
        let with = |f: &str| format!("{}{}", d, f);
        assert_eq!(codes(&with("pub fn f(x: u8) -> D = D(d: x)")), ["E0502"]);
        assert!(messages(&with("pub fn f(x: u8) -> D = D(d: x)"))[0]
            .ends_with("outside `u8[0..10]`, the type of field `d` of `D`"));
        assert_eq!(codes(&with("pub fn f(x: u8[0..10]) -> D = D(d: x)")), NONE);
        assert_eq!(
            codes(&with(
                "pub fn f(x: u8) -> D {
  guard x < 10 else {
    return D(d: 0)
  }
  D(d: x)
}"
            )),
            NONE
        );
        assert_eq!(
            codes(&with(
                "pub fn f(mut g: D, x: u8) {
  g.d = x
}"
            )),
            ["E0502"]
        );
        assert_eq!(
            codes(&with(
                "pub fn f(mut g: D) {
  g.d = 9
}"
            )),
            NONE
        );
        // A refined field of a struct inside another, and of a struct in an array inside
        // another, is proven where it is stored through the outer one.
        let nested = "pub struct O {
  inner: D
  ds: [2]D
}
";
        let with_o = |f: &str| format!("{}{}{}", d, nested, f);
        for store in ["o.inner.d = x", "o.ds[1].d = x"] {
            let f = format!("pub fn f(mut o: O, x: u8) {{\n  {}\n}}", store);
            assert_eq!(codes(&with_o(&f)), ["E0502"], "{}", store);
            let f = format!(
                "pub fn f(mut o: O, x: u8) {{\n  guard x < 10 else {{\n    return\n  }}\n  {}\n}}",
                store
            );
            assert_eq!(codes(&with_o(&f)), NONE, "{}", store);
        }
        assert_eq!(
            codes(&with("pub fn f(g: D) -> u8[0..19] = g.d + g.d")),
            NONE
        );
        assert_eq!(codes(&with("pub fn f(g: D) -> u8[0..9] = g.d")), ["E0502"]);
        let e = format!(
            "{}pub struct E {{
  inner: D
  xs: [2]D
}}
",
            d
        );
        assert_eq!(
            codes(&format!("{}pub fn f(e: E) -> u8[0..10] = e.inner.d", e)),
            NONE
        );
        assert_eq!(
            codes(&format!(
                "{}pub fn f(e: E, i: usize) -> u8[0..10] = e.xs[i].d",
                e
            )),
            NONE
        );
        // A `mut` field argument is proven on its way back into the field's refinement.
        assert_eq!(
            codes(&with(
                "fn bump(mut n: u8) {
  n += 1
}
pub fn f(mut g: D) {
  bump(mut g.d)
}"
            )),
            ["E0502"]
        );
        assert_eq!(
            codes(&with(
                "fn zero(mut n: u8[0..10]) {
  n = 0
}
pub fn f(mut g: D) {
  zero(mut g.d)
}"
            )),
            NONE
        );
        // A narrowing into a field that always traps, and a field path Tier 1 follows from a
        // store to a read.
        assert_eq!(
            codes(
                "pub struct B {
  b: u8
}
pub fn f() -> B = B(b: 300)"
            ),
            ["E0508"]
        );
        assert_eq!(
            codes(&with(
                "pub fn f(mut g: D) -> u8[0..1] {
  g.d = 0
  g.d
}"
            )),
            NONE
        );
        // A clause over an integer field path lies in the Tier-1 fragment, a field named `len`
        // too, which is no array's length; one through an array's element does not.
        for (field, decl) in [("d", ""), ("len", "pub struct L {\n  len: u8\n}\n")] {
            let src = format!(
                "{}pub fn f(g: {}) -> u8\n  requires g.{} > 2\n= g.{}",
                decl,
                if decl.is_empty() { "D" } else { "L" },
                field,
                field
            );
            assert_eq!(codes(&with(&src)), NONE, "{}", src);
        }
        let src = with("pub fn f(gs: [2]D) -> u8\n  requires gs[0].d > 2\n= gs[0].d");
        assert_eq!(codes(&src), ["E0503"]);
        assert!(
            messages(&src)[0].contains("a field of a value that is not a binding"),
            "{}",
            messages(&src)[0]
        );
    }

    /// A meter starts at zero only where a function's check does: in every file of the crate,
    /// read whole, its tests included, which start theirs by `Default`, `Steps::of_a_check` is
    /// named once, in `checked`, which hands the meter to every pass. A pass, an operation or a
    /// call site that started its own would count on a meter nothing reads. A meter cannot be
    /// copied, defaulted outside the tests or built from its count outside its own module, which
    /// the compiler holds, and that module builds one once, in the start, which this test holds,
    /// so the start is the only way to have one.
    #[test]
    fn test_a_meter_starts_only_where_a_check_does() {
        // The start's name, spelled so that this test does not name it.
        let start = ["of_a", "_check"].concat();
        // The function a use stands in, for the report: the last line before it that declares one.
        let within = |before: &str| {
            let declared = before.lines().rev().find_map(|line| {
                let line = line.trim_start();
                let line = ["pub(crate) ", "pub(super) ", "pub "]
                    .iter()
                    .find_map(|vis| line.strip_prefix(vis))
                    .unwrap_or(line);
                line.strip_prefix("fn ")
            });
            let name = declared.and_then(|f| f.split(['(', '<']).next());
            format!("fn {}", name.unwrap_or("?"))
        };
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let (mut starts, mut builds) = (Vec::new(), Vec::new());
        let mut dirs = vec![src];
        while let Some(d) = dirs.pop() {
            for entry in std::fs::read_dir(&d).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    dirs.push(path);
                    continue;
                }
                // Every line of the file but a comment.
                let code: String = std::fs::read_to_string(&path)
                    .unwrap()
                    .lines()
                    .filter(|line| !line.trim_start().starts_with("//"))
                    .flat_map(|line| [line, "\n"])
                    .collect();
                // Every use of the start's name but its definition: a call, a path to it however
                // its type is named, or the function taken as a value.
                for (at, _) in code
                    .match_indices(&start)
                    .filter(|(at, _)| !code[..*at].ends_with("fn "))
                {
                    starts.push(format!("{}: {}", path.display(), within(&code[..at])));
                }
                if !path.ends_with("octagon/steps.rs") {
                    continue;
                }
                // Every meter the module builds: a literal of its type, by either name, as a
                // tuple or in braces, but the type's declaration and a function's return type.
                for pattern in ["Steps(", "Steps {", "Self(", "Self {"] {
                    for (at, _) in code.match_indices(pattern) {
                        let before = &code[..at];
                        if ["struct ", "impl ", "for ", "-> "]
                            .iter()
                            .any(|named| before.ends_with(named))
                        {
                            continue;
                        }
                        builds.push(within(before));
                    }
                }
            }
        }
        assert_eq!(starts.len(), 1, "{starts:?}");
        assert!(starts[0].ends_with("tier1.rs: fn checked"), "{starts:?}");
        assert_eq!(builds, ["fn of_a_check"]);
    }

    /// The passes an `E0502`'s retry runs, with a `var` declared refined, are work of the
    /// function's check and count in its steps beside the first pass, exactly: the check counts
    /// the first pass, metered alone, and the retry passes, metered apart, and nothing else. A
    /// function with no retry counts its first pass alone.
    #[test]
    fn test_tier1_counts_the_passes_of_a_retry() {
        let steps = |src: &str| {
            each_function(src, |_, f, callees, text| {
                let mut first = Steps::default();
                let (report, retries, _) = run(f, callees, text, Ask::default(), &mut first);
                let mut retried = Steps::default();
                for r in &retries {
                    refined_var_fix(f, callees, text, &report.diagnostics, r, &mut retried);
                }
                (
                    first.count(),
                    retried.count(),
                    check(f, callees, text).steps,
                )
            })[0]
        };
        let retried = "pub fn index_of_max(a: [8]i32) -> usize[0..8] {\n  var best: usize = 0\n  var i: usize = 1\n  while i < 8 {\n    if a[i] > a[best] {\n      best = i\n    }\n    i += 1\n  }\n  best\n}";
        let (first, again, whole) = steps(retried);
        assert!(first > 0 && again > 0, "{first} {again}");
        assert_eq!(whole, first + again, "{first} and {again} make {whole}");
        let plain = "pub fn f(x: u8) -> u8 {\n  val y: u8 = x\n  y\n}";
        let (first, again, whole) = steps(plain);
        assert_eq!((again, whole), (0, first));
    }

    /// Tier 1 counts the work it does on its states, the octagon's entries its closures, joins
    /// and copies visit: the same count on every run of the same function, and a larger one for
    /// a function that makes it copy and join more.
    #[test]
    fn test_tier1_counts_the_work_it_does_on_its_states() {
        let steps = |src: &str| reports(src).iter().map(|r| r.steps).sum::<u64>();
        let plain = "pub fn f(x: u8, y: u8) -> u8 {\n  var a: u8 = x\n  a = y\n  a\n}";
        let branching =
            "pub fn f(x: u8, y: u8) -> u8 {\n  var a: u8 = x\n  if y > 3 {\n    a = y\n  }\n  a\n}";
        assert_eq!(steps(branching), steps(branching));
        assert!(steps(plain) > 0);
        assert!(
            steps(plain) < steps(branching),
            "{} {}",
            steps(plain),
            steps(branching)
        );
    }
}

#[cfg(test)]
mod timing {
    use std::time::Instant;

    use super::*;
    use crate::check::Signature;

    /// Prints how long Tier 1 takes on one function of the Tier-1 spike's shape: two loops
    /// over an array, with indexing and loop bounds, then a call whose `requires` it proves.
    #[test]
    #[ignore]
    fn tier1_cost_sketch() {
        let text = "module m\npub fn prev(a: [64]i32, lo: usize[0..64], hi: usize[0..=64]) -> i64\n  requires lo < hi\n{\n  0\n}\npub fn f(a: [64]i32, lo: usize[0..64], hi: usize[0..=64]) -> i64\n  requires lo < hi\n{\n  var i: usize = lo\n  var s: i64 = 0\n  while i < hi invariant lo <= i {\n    s += a[i]\n    i += 1\n  }\n  var j: usize = lo\n  while j < hi {\n    guard a[j] >= 0 else {\n      break\n    }\n    s += a[j] / 2\n    j += 1\n  }\n  s + prev(a, lo, hi)\n}\n";
        let m = mente_syntax::parse_module(text).unwrap();
        let parsed = mente_syntax::parse_bodies(text, &m);
        let names: Vec<String> = parsed.iter().map(|p| p.name.clone()).collect();
        let signatures: Vec<Option<Signature>> = parsed
            .iter()
            .map(|p| p.syntax.as_ref().map(Signature::of))
            .collect();
        let headers: Vec<Option<Header>> = parsed
            .iter()
            .map(|p| p.syntax.as_ref().map(Header::of))
            .collect();
        let callees: Vec<Option<Callee>> =
            headers.iter().map(|h| h.as_ref().map(Callee::of)).collect();
        let syntax = parsed[1].syntax.as_ref().unwrap();
        let structs = crate::structs::Structs::default();
        let (resolution, _, _) = crate::names::resolve(syntax, &names, &signatures, &structs);
        let (typing, ..) = crate::check::check(syntax, &resolution, &signatures, &structs, text);
        let f = Function {
            syntax,
            resolution: &resolution,
            typing: &typing,
            routing: Routing::default(),
            structs: &structs,
        };
        let first = check(&f, &callees, text);
        assert!(first.diagnostics.is_empty(), "{:?}", first.diagnostics);
        let mut times = Vec::new();
        for _ in 0..500 {
            let t = Instant::now();
            let r = check(&f, &callees, text);
            times.push(t.elapsed().as_micros());
            assert_eq!(r.obligations.len(), first.obligations.len());
        }
        times.sort_unstable();
        println!(
            "Tier 1 on one function of {} obligations: median {} us, p99 {} us",
            first.obligations.len(),
            times[times.len() / 2],
            times[times.len() * 99 / 100]
        );
    }
}
