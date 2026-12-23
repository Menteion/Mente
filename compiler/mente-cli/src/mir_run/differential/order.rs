//! The checker's one definition of the order of evaluation ([`Tree::evaluated`]) and of what a
//! node does besides giving its value (`mente_sema::effects`), held to what the reference
//! interpreter does. The interpreter reads neither, so an order or an effect stated wrongly
//! shows here as a run that goes another way.
//!
//! A run is watched twice. The traced run shows each value an expression gives and each
//! statement and block it passes, which a stack holds until the node around them completes: what
//! stands on it then must be what the definition says the node evaluates, in that order. The
//! observed run shows each integer given and each narrowed, which places a value's landing
//! between the operands around it. Along the way:
//!
//! - a trap falls in a node marked as one that may trap;
//! - control leaves only at a statement marked as one that may leave;
//! - a statement changes no binding but those it writes, and those declared in it.
//!
//! Nothing here can show that a node marked endless ends, as each call is, or that one marked as
//! trapping never does: the unit tests of `mente_sema::effects` hold those. Neither run shows
//! where an assignment reads or writes its place, so two orders of the definition stand on
//! `test_each_construct_evaluates_its_parts_in_order` of `mente-syntax` alone:
//!
//! - a compound assignment reads its place before its value, and not after it;
//! - a call writes its `mut` places once it has acted, and not before.
//!
//! The programs are checked ones, whose refinements hold, so when a refinement is checked is not
//! watched either: the programs of `mente-interp`'s `kept_values` hold that.

use std::collections::{BTreeMap, BTreeSet};

use mente_interp::{Event, Limits, Shown, Stop, Trap, TrapKind, Value};
use mente_sema::effects;
use mente_sema::types::Ty;
use mente_sema::{CheckedFn, CheckedModule};
use mente_syntax::tree::{
    Body, ContractKind, ExprId, ExprKind, Holder, Holders, Site, Step, StmtId, StmtKind, Tree,
};
use mente_syntax::Span;

use crate::mir_run::CallArgs;

/// What a run has passed and no node around it has taken yet.
#[derive(Clone, Debug, PartialEq)]
enum Passed {
    /// An expression gave its value, or a block ran to its end.
    Done(Body),
    /// A statement began, with the bindings' values then.
    Began(StmtId, Vec<Option<Value>>),
    /// A round of a loop began.
    Round,
}

/// What the runs of one module showed.
#[derive(Debug, Default)]
pub struct Seen {
    /// The kinds of node completed, by the constructor's name, and how a run ended.
    pub kinds: BTreeSet<String>,
    pub landings: usize,
    pub traps: usize,
    pub problems: Vec<String>,
}

/// What the definitions say of one node, read once.
#[derive(Default)]
struct Says {
    /// The parts it evaluates each time it runs, in order.
    each: Vec<Passed>,
    /// The parts it evaluates on a condition, or more than once.
    regions: Vec<Passed>,
    /// The bindings it writes, everything it holds included; read of a statement alone.
    writes: Vec<usize>,
    traps: bool,
    leaves: bool,
}

/// The nodes of one function, with what holds each and what the definitions say of it.
struct Nodes {
    holders: Holders,
    exprs: Vec<Says>,
    stmts: Vec<Says>,
}

/// The functions of a module.
struct Functions<'m> {
    module: &'m CheckedModule,
    nodes: Vec<Option<Nodes>>,
}

/// What the definitions say of the node `at` of `function`.
fn says(function: &CheckedFn, at: Site) -> Says {
    let tree = &function.syntax.tree;
    let node = effects::of_node(tree, at);
    let mut out = Says {
        traps: node.traps,
        leaves: node.leaves,
        ..Says::default()
    };
    let mut parts = Vec::new();
    for step in tree.evaluated(at) {
        match step {
            Step::Operand(e) => {
                out.each.push(Passed::Done(Body::Expr(e)));
                parts.push(Body::Expr(e));
            }
            Step::Indexes(p) => {
                for i in tree.place(p).1 {
                    out.each.push(Passed::Done(Body::Expr(i)));
                    parts.push(Body::Expr(i));
                }
            }
            Step::Region(part) => {
                out.regions.push(Passed::Done(part));
                parts.push(part);
            }
            Step::Reads(_) | Step::Lands(_) | Step::Acts | Step::Writes(_) => {}
        }
    }
    if let Site::Stmt(_) = at {
        out.writes = parts
            .into_iter()
            .flat_map(|part| effects::writes(tree, part))
            .chain(node.writes)
            .filter_map(|p| function.resolution.names[tree.place(p).0 .0 as usize])
            .map(|b| b.0 as usize)
            .collect();
    }
    out
}

impl<'m> Functions<'m> {
    fn of(module: &'m CheckedModule) -> Functions<'m> {
        let nodes = module
            .functions
            .iter()
            .map(|f| {
                let f = f.as_ref()?;
                let tree = &f.syntax.tree;
                let exprs = (0..tree.exprs.len()).map(|i| Site::Expr(ExprId(i as u32)));
                let stmts = (0..tree.stmts.len()).map(|i| Site::Stmt(StmtId(i as u32)));
                Some(Nodes {
                    holders: tree.holders(),
                    exprs: exprs.map(|at| says(f, at)).collect(),
                    stmts: stmts.map(|at| says(f, at)).collect(),
                })
            })
            .collect();
        Functions { module, nodes }
    }

    fn function(&self, f: usize) -> &'m CheckedFn {
        self.module.functions[f].as_ref().unwrap()
    }

    fn tree(&self, f: usize) -> &'m Tree {
        &self.function(f).syntax.tree
    }

    fn nodes(&self, f: usize) -> &Nodes {
        self.nodes[f].as_ref().unwrap()
    }

    fn says(&self, f: usize, at: Site) -> &Says {
        match at {
            Site::Expr(e) => &self.nodes(f).exprs[e.0 as usize],
            Site::Stmt(s) => &self.nodes(f).stmts[s.0 as usize],
        }
    }

    /// The node that holds `part` in function `f`, none for its body and its clauses.
    fn holder(&self, f: usize, part: Body) -> Option<Site> {
        let held = &self.nodes(f).holders;
        let holder = match part {
            Body::Expr(e) => held.exprs[e.0 as usize],
            Body::Block(b) => held.blocks[b.0 as usize],
        };
        holder.map(|h| match h {
            Holder::Expr(e) => Site::Expr(e),
            Holder::Stmt(s) => Site::Stmt(s),
        })
    }

    /// The expression at `span`, with its function.
    fn at(&self, span: Span) -> Option<(usize, ExprId)> {
        (0..self.module.functions.len()).find_map(|f| {
            let tree = &self.module.functions[f].as_ref()?.syntax.tree;
            let e = tree.exprs.iter().position(|e| e.span == span)?;
            Some((f, ExprId(e as u32)))
        })
    }
}

/// A node's kind: its constructor's name.
fn kind(tree: &Tree, at: Site) -> String {
    let text = match at {
        Site::Expr(e) => format!("{:?}", tree.expr(e).kind),
        Site::Stmt(s) => format!("{:?}", tree.stmt(s).kind),
    };
    text.split(|c: char| !c.is_alphanumeric())
        .next()
        .unwrap_or("")
        .to_string()
}

/// One traced run.
struct Traced<'m, 's> {
    functions: &'s Functions<'m>,
    passed: Vec<(usize, Passed)>,
    seen: &'s mut Seen,
}

impl Traced<'_, '_> {
    fn problem(&mut self, f: usize, at: Site, what: &str) {
        let span = self.functions.tree(f).site_span(at);
        self.seen
            .problems
            .push(format!("{}:{}: {}", span.line, span.col, what));
    }

    /// Whether what `f` passed last is a statement marked as one that may leave, with what it
    /// evaluates.
    fn left(&mut self, f: usize, passed: &[(usize, Passed)]) -> bool {
        let last = passed.iter().enumerate().rev();
        let began = last.into_iter().find_map(|(k, (_, p))| match p {
            Passed::Began(s, _) => Some((k, Site::Stmt(*s))),
            Passed::Done(_) | Passed::Round => None,
        });
        let Some((k, at)) = began else {
            return false;
        };
        let says = self.functions.says(f, at);
        let ran = &passed[k..];
        let left = says.leaves
            && ran.iter().all(|(g, _)| *g == f)
            && ran[1..].iter().map(|(_, p)| p).eq(says.each.iter());
        if left {
            let kind = kind(self.functions.tree(f), at);
            self.seen.kinds.insert(kind);
        }
        left
    }

    /// `e` gave its value: the top of the stack is what it evaluated.
    fn given(&mut self, f: usize, e: ExprId) {
        let tree = self.functions.tree(f);
        let at = Site::Expr(e);
        let says = self.functions.says(f, at);
        let mut want = says.each.clone();
        let mut end = self.passed.len();
        if let ExprKind::Call { callee, .. } = &tree.expr(e).kind {
            let g = self.functions.module.index(callee).unwrap();
            // What the callee passed lies above the arguments.
            let from = (0..=end).rev().filter(|&k| k >= want.len()).find(|&k| {
                let args = &self.passed[k - want.len()..k];
                let given = args.iter().zip(&want).all(|(p, w)| p.0 == f && p.1 == *w);
                let below = k.checked_sub(1).map(|i| self.passed[i].0);
                given && (!want.is_empty() || g == f || below != Some(g))
            });
            let Some(from) = from else {
                self.problem(f, at, "the call's arguments are not what ran before it");
                return;
            };
            let callee = self.passed.split_off(from);
            self.returned(g, &callee);
            end = from;
        } else if let Some((_, last)) = self.passed.last() {
            if says.regions.contains(last) {
                want.push(last.clone());
            }
        }
        let start = end.saturating_sub(want.len());
        let ran: Vec<&Passed> = self.passed[start..].iter().map(|(_, p)| p).collect();
        if ran != want.iter().collect::<Vec<_>>() || self.passed[start..].iter().any(|p| p.0 != f) {
            let what = format!("evaluated {:?}, not {:?}", ran, want);
            self.problem(f, at, &what);
        }
        self.passed.truncate(start);
        self.passed.push((f, Passed::Done(Body::Expr(e))));
        self.seen.kinds.insert(kind(tree, at));
    }

    /// Function `g` returned, having passed `all`: its clauses around its body, which ran to its
    /// end or was left.
    fn returned(&mut self, g: usize, all: &[(usize, Passed)]) {
        let syntax = &self.functions.function(g).syntax;
        let clauses = |kind: ContractKind| -> Vec<(usize, Passed)> {
            syntax
                .contracts
                .iter()
                .filter(|c| c.kind == kind)
                .map(|c| (g, Passed::Done(Body::Expr(c.expr))))
                .collect()
        };
        let mut before = clauses(ContractKind::Requires);
        before.extend(clauses(ContractKind::Decreases));
        let after = clauses(ContractKind::Ensures);
        let Some(body) = syntax.body else {
            return;
        };
        let inner = all
            .strip_prefix(before.as_slice())
            .and_then(|rest| rest.strip_suffix(after.as_slice()));
        let ended =
            inner.is_some_and(|inner| *inner == [(g, Passed::Done(body))] || self.left(g, inner));
        if !ended {
            self.seen.problems.push(format!(
                "`{}` returned from where nothing leaves: {:?}",
                syntax.name, all
            ));
        }
    }

    /// Where the statement `s` stands on the stack.
    fn began(&self, f: usize, s: StmtId) -> usize {
        self.passed
            .iter()
            .rposition(|(g, p)| *g == f && matches!(p, Passed::Began(t, _) if *t == s))
            .unwrap()
    }

    /// The statement `s` ran to its end, where the bindings hold `slots`.
    fn completed(&mut self, f: usize, s: StmtId, slots: &[Option<Value>]) {
        let tree = self.functions.tree(f);
        let at = Site::Stmt(s);
        let from = self.began(f, s);
        let ran = self.passed.split_off(from);
        let Some(((_, Passed::Began(_, before)), ran)) = ran.split_first() else {
            unreachable!()
        };
        let says = self.functions.says(f, at);
        let done = match tree.stmt(s).kind {
            StmtKind::While { cond, .. } => {
                let ended = [(f, Passed::Round), (f, Passed::Done(Body::Expr(cond)))];
                *ran == ended || self.left(f, ran)
            }
            StmtKind::Binding { .. }
            | StmtKind::Assign { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Return(_)
            | StmtKind::Break
            | StmtKind::Continue
            | StmtKind::Discard(_)
            | StmtKind::Expr(_) => {
                ran.iter().all(|(g, _)| *g == f) && ran.iter().map(|(_, p)| p).eq(says.each.iter())
            }
        };
        if !done {
            let what = format!("passed {:?}, not {:?}", ran, says.each);
            self.problem(f, at, &what);
        }
        self.changed(f, s, before, slots);
        self.seen.kinds.insert(kind(tree, at));
    }

    /// Every binding whose value `s` changed is one it writes, or one declared in it.
    fn changed(&mut self, f: usize, s: StmtId, before: &[Option<Value>], after: &[Option<Value>]) {
        let function = self.functions.function(f);
        let tree = &function.syntax.tree;
        let written = &self.functions.says(f, Site::Stmt(s)).writes;
        let inside = tree.stmt(s).span;
        for (i, b) in function.resolution.bindings.iter().enumerate() {
            let own = inside.start <= b.span.start && b.span.end <= inside.end;
            if before[i] != after[i] && !own && !written.contains(&i) {
                let what = format!("`{}` changed, which nothing here writes", b.name);
                self.problem(f, Site::Stmt(s), &what);
            }
        }
    }

    fn event(&mut self, e: Event<'_>) {
        match e {
            Event::Before {
                function,
                stmt,
                slots,
            } => {
                let tree = self.functions.tree(function);
                let block = self.functions.nodes(function).holders.stmts[stmt.0 as usize].unwrap();
                let stmts = &tree.block(block).stmts;
                let i = stmts.iter().position(|s| *s == stmt).unwrap();
                if i > 0 {
                    self.completed(function, stmts[i - 1], slots);
                }
                self.passed
                    .push((function, Passed::Began(stmt, slots.to_vec())));
            }
            Event::End {
                function,
                block,
                slots,
            } => {
                if let Some(&last) = self.functions.tree(function).block(block).stmts.last() {
                    self.completed(function, last, slots);
                }
                self.passed
                    .push((function, Passed::Done(Body::Block(block))));
            }
            Event::Head { function, stmt, .. } => self.round(function, stmt),
            Event::Given { function, expr, .. } => self.given(function, expr),
        }
    }

    /// A round of the loop `w` begins: its invariants were evaluated last, after the round
    /// before, which passed its other parts in order or was left on the way.
    fn round(&mut self, f: usize, w: StmtId) {
        let tree = self.functions.tree(f);
        let StmtKind::While { cond, .. } = tree.stmt(w).kind else {
            unreachable!()
        };
        let regions = &self.functions.says(f, Site::Stmt(w)).regions;
        let every: Vec<(usize, Passed)> = regions.iter().map(|p| (f, p.clone())).collect();
        let head = every
            .iter()
            .position(|p| p.1 == Passed::Done(Body::Expr(cond)))
            .unwrap();
        let (invariants, rest) = every.split_at(head);
        let from = self.began(f, w) + 1;
        let ran = self.passed.split_off(from);
        let whole = ran
            .strip_suffix(invariants)
            .is_some_and(|last| match last.split_first() {
                None => true,
                Some(((_, first), last)) => {
                    *first == Passed::Round && (last == rest || self.left(f, last))
                }
            });
        if !whole {
            let what = format!("a round passed {:?}, not {:?}", ran, every);
            self.problem(f, Site::Stmt(w), &what);
        }
        self.passed.push((f, Passed::Round));
    }

    /// The run ended with `trap`: where it stood, or where the trap says it fell, a node is
    /// marked as one that may trap.
    fn trapped(&mut self, trap: &Trap) {
        let functions = self.functions;
        let traps = |(f, at): (usize, Site)| functions.says(f, at).traps;
        let around = match self.passed.last() {
            Some((f, Passed::Done(part))) => functions.holder(*f, *part).map(|at| (*f, at)),
            Some((f, Passed::Began(s, _))) => Some((*f, Site::Stmt(*s))),
            Some((_, Passed::Round)) | None => None,
        };
        let at = functions.at(trap.span).map(|(f, e)| (f, Site::Expr(e)));
        // A leaf's trap falls in the leaf itself, whatever stands around it.
        let marked = match trap.kind {
            TrapKind::Todo(_) | TrapKind::Unreachable(_) | TrapKind::StackOverflow => {
                at.is_none_or(traps)
            }
            TrapKind::Narrowing { .. }
            | TrapKind::Refinement { .. }
            | TrapKind::DivisionByZero
            | TrapKind::IndexOutOfBounds { .. }
            | TrapKind::ShiftAmount { .. }
            | TrapKind::Requires(_)
            | TrapKind::Ensures(_)
            | TrapKind::Invariant(_)
            | TrapKind::Decreases(_)
            | TrapKind::IntermediateOverflow => around.is_none_or(traps) || at.is_some_and(traps),
        };
        if !marked {
            self.seen.problems.push(format!(
                "{}:{}: `{}` falls where nothing may trap",
                trap.span.line,
                trap.span.col,
                trap.kind.name()
            ));
        }
        self.seen.kinds.insert(trap.kind.name().to_string());
        self.seen.traps += 1;
    }
}

/// Where each value of a node's operands lands, against the last integer the run gave before it.
struct Landings<'m, 's> {
    functions: &'s Functions<'m>,
    /// The expression at each span, with its function.
    exprs: BTreeMap<(usize, usize), (usize, ExprId)>,
    given: Option<Span>,
    seen: &'s mut Seen,
}

impl Landings<'_, '_> {
    fn shown(&mut self, span: Span, shown: Shown) {
        match shown {
            Shown::Given => self.given = Some(span),
            Shown::Narrowed(_) => self.lands(span),
        }
    }

    fn lands(&mut self, span: Span) {
        let (Some(&(f, e)), Some(last)) = (self.exprs.get(&(span.start, span.end)), self.given)
        else {
            return;
        };
        let tree = self.functions.tree(f);
        // An array's elements land in the literal's own type at the literal's span, before the
        // literal is given.
        let landing = if last == span {
            self.functions.holder(f, Body::Expr(e)).map(|at| (at, e))
        } else {
            let items = tree.evaluated(Site::Expr(e)).into_iter();
            items
                .filter_map(|step| match step {
                    Step::Lands(i) => Some(i),
                    Step::Operand(_)
                    | Step::Indexes(_)
                    | Step::Reads(_)
                    | Step::Acts
                    | Step::Writes(_)
                    | Step::Region(_) => None,
                })
                .find(|i| tree.expr(*i).span == last)
                .filter(|_| {
                    matches!(
                        tree.expr(e).kind,
                        ExprKind::Array(_) | ExprKind::Repeat { .. }
                    )
                })
                .map(|i| (Site::Expr(e), i))
                .or_else(|| self.functions.holder(f, Body::Expr(e)).map(|at| (at, e)))
        };
        let Some((at, value)) = landing else {
            return;
        };
        // What the node did last before this landing, other than landing another value.
        let steps = tree.evaluated(at);
        let Some(k) = steps.iter().position(|s| *s == Step::Lands(value)) else {
            // The value of a block or a region lands with what holds that; an operand of a
            // `return` or a `match` lands there.
            let operand = steps.contains(&Step::Operand(value));
            if operand && ["Return", "Match"].contains(&kind(tree, at).as_str()) {
                self.seen.problems.push(format!(
                    "{}:{}: a value lands where nothing says so",
                    span.line, span.col
                ));
            }
            return;
        };
        let before = steps[..k]
            .iter()
            .rev()
            .find(|s| !matches!(s, Step::Lands(_)));
        let want = match before {
            Some(Step::Operand(x)) => {
                match &self.functions.function(f).typing.exprs[x.0 as usize] {
                    Ty::Int(_) => tree.expr(*x).span,
                    // What gives no integer is not shown.
                    Ty::Bool | Ty::Unit | Ty::Any | Ty::Array(..) | Ty::Struct(_) | Ty::Enum(_) => {
                        return
                    }
                }
            }
            // A compound assignment's operator gives a value no expression does.
            Some(Step::Acts) => tree.site_span(at),
            Some(
                Step::Indexes(_)
                | Step::Reads(_)
                | Step::Lands(_)
                | Step::Writes(_)
                | Step::Region(_),
            )
            | None => return,
        };
        self.seen.landings += 1;
        if want != last {
            self.seen.problems.push(format!(
                "{}:{}: a value lands after {}:{} is given, not after {}:{}",
                span.line, span.col, last.line, last.col, want.line, want.col
            ));
        }
    }
}

/// Runs each call of `calls` twice, traced and observed, and holds both to the definitions, and
/// the two to one outcome: a run the interpreter fails in shows less than the call does, whichever
/// of the two it is.
pub fn check(module: &CheckedModule, calls: &[CallArgs], limits: Limits) -> Seen {
    let functions = Functions::of(module);
    let mut exprs = BTreeMap::new();
    for (f, function) in module.functions.iter().enumerate() {
        for (e, x) in function
            .iter()
            .flat_map(|c| c.syntax.tree.exprs.iter().enumerate())
        {
            exprs.insert((x.span.start, x.span.end), (f, ExprId(e as u32)));
        }
    }
    let mut seen = Seen::default();
    mente_interp::with_calls(module, limits, |interp| {
        for (name, args) in calls {
            let values = || args.iter().map(|(_, v)| v.clone()).collect::<Vec<Value>>();
            let mut run = Traced {
                functions: &functions,
                passed: Vec::new(),
                seen: &mut seen,
            };
            let traced = interp.traced(name, values(), &mut |e| run.event(e));
            match &traced {
                Ok(Ok(_)) => {
                    let all = std::mem::take(&mut run.passed);
                    run.returned(module.index(name).unwrap(), &all);
                }
                Ok(Err(Stop::Trap(trap))) => run.trapped(trap),
                Ok(Err(
                    Stop::OutOfSteps
                    | Stop::TooLarge(_)
                    | Stop::NoFunction(_)
                    | Stop::BadArguments(_),
                )) => {}
                Err(failure) => run.seen.problems.push(format!("{}: {}", name, failure)),
            }
            let mut landings = Landings {
                functions: &functions,
                exprs: std::mem::take(&mut exprs),
                given: None,
                seen: &mut seen,
            };
            let observed = interp.observed(name, values(), &mut |span, _, shown| {
                landings.shown(span, shown)
            });
            exprs = landings.exprs;
            if observed != traced {
                seen.problems.push(format!(
                    "{}: the observed run ends in {:?}, and the traced one in {:?}",
                    name, observed, traced
                ));
            }
        }
    })
    .unwrap();
    seen
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mir_run::{differential, generate};

    /// Every construct a run can complete, with traps between and after the operands of each.
    const EVERY: &str = "module m
struct P {
  a: u8
  b: u8
}
enum E {
  None
  Two(a: u8, b: u8)
}
fn add(mut to: u8, by: u8) -> u8
  requires by < 200
  ensures result >= by
{
  to += by
  if to > 100 { return to }
  to
}
fn down(n: u8) -> u8
  decreases n
{
  if n == 0 { 0 } else { down(n - 1) }
}
@checked
pub fn f(x: u8, y: u8) -> u16 {
  var a: [3]u8 = [x / 2, y / 2, 1]
  var t: u16 = 0
  var i: u8 = 0
  val p = P(a: x % 7, b: add(mut a[x % 3], y / 3))
  val c: bool = x > y and down(x % 9) == 0 or y == 9
  val e = if c { E.Two(a: x - y, b: a[0]) } else { E.None }
  while i < 5
    invariant i <= 5
    decreases 5 - i
  {
    i += 1
    if i == 2 { continue }
    if t > 300 { break }
    a[i % 3] = ~a[0] & 15
    t += match e {
      E.None => p.b
      E.Two(a: q, b: _) => {
        q
      }
    }
  }
  _ = [down(3); 2]
  _ = true
  guard t < 400 else { return 7 }
  t + a[x % 4] + p.a
}
";

    fn hold(module: &CheckedModule, calls: &[CallArgs], what: &str, all: &mut Seen) {
        let seen = check(module, calls, STEPS);
        assert!(seen.problems.is_empty(), "{}: {:#?}", what, seen.problems);
        all.kinds.extend(seen.kinds);
        all.landings += seen.landings;
        all.traps += seen.traps;
    }

    /// Enough for a run to reach every node, and few enough that a run which never ends does
    /// not take the test's time.
    const STEPS: Limits = Limits {
        max_steps: 2_000,
        max_array: 1 << 10,
    };

    const PLAN: generate::CallPlan = generate::CallPlan {
        random: 6,
        exhaustive: 16,
    };

    /// The order and the effects the checker reads are the reference interpreter's, on a program
    /// that holds every construct.
    #[test]
    fn test_every_construct_runs_in_the_order_the_checker_reads() {
        let mut all = Seen::default();
        let m = mente_sema::check_program(EVERY).unwrap();
        hold(&m, &generate::calls(EVERY, &m, 1, PLAN), EVERY, &mut all);
        let wanted = [
            "Array",
            "Assign",
            "Binary",
            "Binding",
            "Bool",
            "Break",
            "Call",
            "Construct",
            "Continue",
            "Discard",
            "Expr",
            "Field",
            "Guard",
            "If",
            "Index",
            "Int",
            "Match",
            "Name",
            "Repeat",
            "Return",
            "Unary",
            "Variant",
            "While",
        ];
        for w in wanted {
            assert!(all.kinds.contains(w), "no run completed `{}`", w);
        }
        assert!(all.landings > 100, "{:?}", all);
    }

    /// A run the interpreter panics in, or that reaches a state the checks rule out, is a problem
    /// that says so, and no run that ended: here the last function called has lost its bindings
    /// by hand, deep enough that the panic ends the call alone, or its result's type.
    #[test]
    fn test_a_run_the_interpreter_fails_in_is_a_problem() {
        let ends = "} else {\n  last(0)\n}\n".repeat(8);
        let deep = "if n > 0 {\n".repeat(8);
        let text = format!(
            "module m\n\npub fn f(n: u8) -> u8 {{\n  if q(3000) > 1 {{\n    return 1\n  }}\n  n\n}}\n\nfn q(n: u32) -> u32 = {deep}q(n - 1)\n{ends}\nfn last(a: u32) -> u32 = a\n"
        );
        let module = mente_sema::check_program(&text).unwrap();
        let calls = [mente_interp::parse_call_modes("f(1)").unwrap()];
        let limits = Limits::default();
        assert_eq!(
            check(&module, &calls, limits).problems,
            Vec::<String>::new()
        );
        let last = module.functions.len() - 1;
        let mut bare = module.clone();
        bare.functions[last]
            .as_mut()
            .unwrap()
            .resolution
            .bindings
            .clear();
        let problems = check(&bare, &calls, limits).problems;
        assert!(
            matches!(&problems[..], [p] if p.starts_with("f: the interpreter panicked: index out of bounds")),
            "{problems:?}"
        );
        let mut broken = module.clone();
        let f = broken.functions[last].as_mut().unwrap();
        for ty in &mut f.syntax.tree.types {
            ty.kind = mente_syntax::tree::TypeKind::Bool;
        }
        let problems = check(&broken, &calls, limits).problems;
        assert!(
            matches!(&problems[..], [p] if p.starts_with("f: broken interpreter state: ")),
            "{problems:?}"
        );
    }

    /// A run that fails only when it is observed is a problem too: here a function no call runs
    /// stands by hand at the places of the last one called, with no types, so that the look at
    /// where a value lands panics, deep enough that the panic ends the call alone, and the traced
    /// run, which looks at no type, returns.
    #[test]
    fn test_a_run_that_fails_only_observed_is_a_problem() {
        let ends = "} else {\n  last(0)\n}\n".repeat(8);
        let deep = "if n > 0 {\n".repeat(8);
        let text = format!(
            "module m\n\npub fn f(n: u8) -> u8 {{\n  if q(3000) > 1 {{\n    return 1\n  }}\n  n\n}}\n\nfn q(n: u32) -> u32 = {deep}q(n - 1)\n{ends}\nfn last(a: u32) -> u32 {{\n  val b: u32 = a\n  b\n}}\n\nfn idle(a: u32) -> u32 = a\n"
        );
        let mut module = mente_sema::check_program(&text).unwrap();
        let calls = [mente_interp::parse_call_modes("f(1)").unwrap()];
        let limits = Limits::default();
        assert_eq!(
            check(&module, &calls, limits).problems,
            Vec::<String>::new()
        );
        let (last, idle) = (module.index("last").unwrap(), module.index("idle").unwrap());
        let mut untyped = module.functions[last].clone();
        untyped.as_mut().unwrap().typing.exprs.clear();
        module.functions[idle] = untyped;
        let problems = check(&module, &calls, limits).problems;
        assert!(
            matches!(&problems[..], [p] if p.starts_with("f: the observed run ends in Err(Panicked(\"index out of bounds")
                && p.contains("and the traced one in Ok(Ok(")),
            "{problems:?}"
        );
    }

    /// And on the conformance programs, whose runs end in most kinds of trap.
    #[test]
    fn test_the_conformance_programs_run_in_the_order_the_checker_reads() {
        let mut all = Seen::default();
        for (name, src) in differential::conformance_programs() {
            if let Ok(m) = mente_sema::check_program(&src) {
                hold(&m, &generate::calls(&src, &m, 1, PLAN), &name, &mut all);
            }
        }
        // No checked program ends by a `refinement` trap: Tier 1 proves each one it holds.
        for w in [
            "narrowing",
            "division-by-zero",
            "index-out-of-bounds",
            "todo",
            "requires",
        ] {
            assert!(all.kinds.contains(w), "no run ended by `{}`", w);
        }
        assert!(all.landings > 1000 && all.traps > 100, "{:?}", all);
    }

    /// And on generated programs.
    #[test]
    fn test_generated_programs_run_in_the_order_the_checker_reads() {
        let mut all = Seen::default();
        for seed in 0..24 {
            let c = generate::checked(seed);
            if let Some(m) = &c.module {
                let calls = generate::calls(&c.program.text, m, seed, PLAN);
                hold(m, &calls, &format!("seed {}", seed), &mut all);
            }
        }
        assert!(all.landings > 100 && all.traps > 10, "{:?}", all);
    }
}
