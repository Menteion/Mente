//! The fixes the checker itself is asked about before they are offered.
//!
//! A literal takes its type from what stands beside it (`core-calculus.md`, item 5), so a fix
//! that takes something away, moves a value beside a new one, or gives a neighbour another type
//! may give another type, and so another value, to an expression it does not edit. No rule here
//! models that: each such fix is a [`Asked`], and [`answer`] applies it to the function's
//! text, reads and types the function again as the first check did, and offers the fix only
//! where every expression that stays keeps what the checker holds of it and no error is new.
//! Anything it cannot match withholds the fix, whose diagnostic then says why, and what to do
//! instead.
//!
//! The question has an answer only where the first check replaced nothing by a guess, and the types
//! do not say where it did. An expression it could not type has [`Ty::Any`], as one that gives no
//! value has, and one it recovers with has a type like any other: the first of two fields of one
//! name, the `u8` of a `var` that a call asks to be a `u16`. So the errors are read, and not the
//! types: nothing is asked unless every error of the function is one of [`GUESSES_NOTHING`] and
//! no declaration of the module is refused ([`Module::of`]).

mod guards;

#[cfg(test)]
pub(crate) use guards::BIND_IT;

use crate::always_traps::NOT_OFFERED;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::mem::{discriminant, Discriminant};
use std::rc::Rc;

use mente_syntax::diagnostics::{Diagnostic, Edit, Proposal};
use mente_syntax::producer::Producer;
use mente_syntax::tree::{BinaryOp, ExprId, ExprKind, FnSyntax, Tree, UnaryOp};
use mente_syntax::Span;

use crate::check::{self, Signature, Typing};
use crate::ends;
use crate::gate::work::List;
use crate::gate::{self, Edited, Got, Left, Read, Reading, Seen, Shown, Stage, MOST};
use crate::literals;
use crate::names::{self, Resolution};
use crate::structs::{self, Structs};
use crate::text::line_start;
use crate::tier1;
use crate::types::Ty;
use crate::wide;

/// The codes of names, types and widths after which the checker still knows every type of the
/// function: an arm no value reaches, a `match` that is no transition, and a compared literal its
/// type does not hold. Any other code, a new one too, withholds the fixes until it is listed here.
const GUESSES_NOTHING: [&str; 3] = ["E0230", "E0232", "E0233"];

/// A fix that may change what an expression it does not edit is worth, with its diagnostic's
/// place in the list it is handed over with. It is no [`Proposal`] and its parts are private, so
/// nothing shows it before [`answer`] has asked: a caller that forgets to ask shows no fix.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asked {
    of: usize,
    fix: Proposal,
    kind: Kind,
    /// What the diagnostic says to do where the fix would change what an expression is worth.
    otherwise: String,
}

/// How a fix may reach an expression it does not edit.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Kind {
    /// It removes an arm no value reaches (`E0230`).
    RemovesArm,
    /// It writes `unreachable` in place of an operation that always traps (`E0508`).
    Traps,
    /// It moves each of `values` from an assignment into an arm's value, and turns `whole`, the
    /// `match`, from a statement into a value (`E0232`).
    Moves { whole: ExprId, values: Vec<ExprId> },
    /// It states the type of a literal of this comparison (`E0233`).
    States(ExprId),
    /// It writes a comparison against its type's own bound (`E0233`), and nothing else.
    MovesBound,
    /// It states the type of the literal that `value`, a `~`, works on (`E0508`). `value` lands in
    /// the type stated as `whole` does, itself or what holds it.
    Lands { value: ExprId, whole: ExprId },
}

impl Kind {
    /// Whether the fix takes something away, so that it is asked with every other that does.
    fn takes_away(&self) -> bool {
        match self {
            Kind::RemovesArm | Kind::Traps => true,
            Kind::Moves { .. } | Kind::States(_) | Kind::MovesBound | Kind::Lands { .. } => false,
        }
    }

    /// What to do where the fix changes no value but leaves something to mend, or to look at: an
    /// arm no value reaches is to go all the same, so `removal` says how. The advice of the others
    /// fits as it stands, since each says how to write the part in another way.
    fn by_hand(&self, removal: &'static str) -> Option<&'static str> {
        match self {
            Kind::RemovesArm => Some(removal),
            Kind::Traps
            | Kind::Moves { .. }
            | Kind::States(_)
            | Kind::MovesBound
            | Kind::Lands { .. } => None,
        }
    }
}

impl Asked {
    /// The fix of `E0230`, which removes an arm no value reaches at `line`.
    pub(crate) fn removes_arm(of: usize, line: Span) -> Asked {
        Asked {
            of,
            fix: Proposal {
                message: "remove the arm".into(),
                producer: Producer::RemoveArm,
                edits: vec![Edit {
                    span: line,
                    replacement: String::new(),
                }],
            },
            kind: Kind::RemovesArm,
            otherwise: "state the type where the value is used, as `5_u8`, and remove the arm then"
                .into(),
        }
    }

    /// The fix of an `E0508` that writes `unreachable` in place of an operation whose operand,
    /// written `operand`, always traps it.
    pub(crate) fn traps(of: usize, fix: Proposal, operand: &str) -> Asked {
        Asked {
            of,
            fix,
            kind: Kind::Traps,
            otherwise: format!("change `{}`", operand),
        }
    }

    /// The fix of `E0232`, which writes the `match` `whole` as a transition, each of `values`
    /// the value of an arm in place of an assignment.
    pub(crate) fn moves(of: usize, fix: Proposal, whole: ExprId, values: Vec<ExprId>) -> Asked {
        Asked {
            of,
            fix,
            kind: Kind::Moves { whole, values },
            otherwise: "bind the value to a `val` before the assignment".into(),
        }
    }

    /// The fix of `E0233` that states the type of a literal of `comparison`.
    pub(crate) fn states(of: usize, fix: Proposal, comparison: ExprId) -> Asked {
        Asked {
            of,
            fix,
            kind: Kind::States(comparison),
            otherwise: "state the type the operand is meant to have, which is `i64` where it is of literals alone"
                .into(),
        }
    }

    /// The fix of `E0233` that writes a comparison against the bound of its type, `ty`.
    pub(crate) fn moves_bound(of: usize, fix: Proposal, ty: &str) -> Asked {
        Asked {
            of,
            fix,
            kind: Kind::MovesBound,
            otherwise: format!("compare with a value of `{}`", ty),
        }
    }

    /// The fix of an `E0508` that states the type of the literal `value` complements, which
    /// makes it `computed`. `whole` is the value that lands, `value` or what holds it.
    pub(crate) fn lands(
        of: usize,
        fix: Proposal,
        (value, whole): (ExprId, ExprId),
        computed: u128,
    ) -> Asked {
        Asked {
            of,
            fix,
            kind: Kind::Lands { value, whole },
            otherwise: format!("write `{}` where that is the value meant", computed),
        }
    }

    /// The proposal for a diagnostic that `at` maps from one list to another.
    pub(crate) fn moved_to(self, at: impl FnOnce(usize) -> usize) -> Asked {
        Asked {
            of: at(self.of),
            ..self
        }
    }

    /// Writes what `answer` says of the fix into its diagnostic.
    fn tell(self, answer: Answer, d: &mut Diagnostic) {
        let (why, instead): (String, Option<&str>) = match answer {
            Answer::Keeps => {
                if self.kind == Kind::RemovesArm {
                    d.message.push_str("; remove it");
                }
                d.proposals.push(self.fix);
                return;
            }
            Answer::Retypes => ("would change how another expression is typed".into(), None),
            Answer::Brings(code) => (
                format!("would bring another error, `{}`", code),
                self.kind.by_hand("remove the arm and mend that with it"),
            ),
            Answer::Unread => (
                "gives a function this check cannot compare".into(),
                self.kind
                    .by_hand("remove the arm by hand and check what that leaves"),
            ),
            Answer::Unasked => (
                format!(
                    "is not checked, one of more than {} such fixes in this function",
                    MOST
                ),
                Some("mend the others first"),
            ),
            Answer::Beside => (
                "is not checked while another error stands in this function".into(),
                Some("mend that error first"),
            ),
            Answer::Refused => (
                "is not checked while a declaration of this module is refused".into(),
                Some("mend that declaration first"),
            ),
        };
        let otherwise = instead.unwrap_or(&self.otherwise);
        let what = match self.kind {
            Kind::RemovesArm => "; removing it here ",
            Kind::Traps => NOT_OFFERED,
            Kind::Moves { .. } => "; that form here ",
            Kind::States(_) => "; a suffix on it ",
            Kind::MovesBound => "; writing it against the type's own bound ",
            Kind::Lands { .. } => "; a suffix on its literal ",
        };
        d.message
            .push_str(&format!("{}{}, so {}", what, why, otherwise));
    }
}

/// What the checker says of a function a fix has edited.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Answer {
    /// Every expression that stays is what it was, and no error is new.
    Keeps,
    /// An expression that stays has another type, or lands in another.
    Retypes,
    /// An error the first check did not report.
    Brings(&'static str),
    /// The text does not parse, or an expression that stays is not found in it once.
    Unread,
    /// More fixes than [`MOST`] stand before it.
    Unasked,
    /// Another error stands in the function, after which a type may be a guess.
    Beside,
    /// A declaration of the module is refused, so that a type read from it may be a guess.
    Refused,
}

/// What the check of a function reads of its module: the names and signatures of its functions,
/// in order, and its structs and enums.
#[derive(Clone, Copy)]
pub(crate) struct Module<'a> {
    names: &'a [String],
    signatures: &'a [Option<Signature>],
    structs: &'a Structs,
    /// Whether a declaration of the module is refused, so that a type read from it is a guess.
    refused: bool,
}

/// Tier 1, as a function's check runs it once nothing else is reported in the function.
#[derive(Clone, Copy)]
pub(crate) struct Prover<'a> {
    pub(crate) callees: &'a [Option<tier1::Callee<'a>>],
    pub(crate) routing: tier1::Routing,
    pub(crate) ask: tier1::Ask,
}

/// What the check of a function gives. Every fix in `found` went through the gate; those of the
/// report did not, and nothing shows them.
pub(crate) struct Checked {
    pub(crate) resolution: Resolution,
    pub(crate) typing: Typing,
    /// Every diagnostic, Tier 1's last.
    pub(crate) found: Vec<Shown>,
    pub(crate) proven: Option<(tier1::Report, tier1::Extras)>,
}

impl<'a> Module<'a> {
    /// The module of these functions, structs and enums. One of its declarations is refused where
    /// [`structs::declare`] reported anything, where two functions share a name, of which a call
    /// reads one and may mean the other, and where a signature states a type that is none. A
    /// function without a signature gives no type, and each call of it is an error (`E0224`). The
    /// whole module's check and the session's (`incremental.rs`) both read this one answer.
    pub(crate) fn of(
        names: &'a [String],
        signatures: &'a [Option<Signature>],
        structs: &'a Structs,
    ) -> Module<'a> {
        let mut once = HashSet::new();
        let states_types = |s: &Signature| {
            let mut stated = s.params.iter().map(|p| &p.ty).chain(&s.result);
            stated.all(|ty| structs.has(ty))
        };
        let refused = structs.refused
            || !names.iter().all(|name| once.insert(name))
            || !signatures.iter().flatten().all(states_types);
        Module {
            names,
            signatures,
            structs,
            refused,
        }
    }

    /// The names, the types and the widths of `f`, which `src` holds: what the first check and
    /// each edited function are read by.
    fn types(&self, f: &FnSyntax, src: &str) -> Typed {
        let (resolution, mut found, unread) =
            names::resolve(f, self.names, self.signatures, self.structs);
        let mut stages = vec![Stage::Names; found.len()];
        let (typing, typed, proposals) =
            check::check(f, &resolution, self.signatures, self.structs, src);
        // What a value nobody reads was checked for is known once it is typed.
        for u in unread {
            let loses = wide::may_miss(f, &resolution, &typing, u.binding)
                .then(|| check::landing(&f.tree, &resolution, &typing, u.binding));
            u.propose(loses.as_deref(), &mut found);
        }
        let before = found.len();
        found.extend(typed);
        stages.resize(found.len(), Stage::Types);
        found.extend(wide::check(f, &resolution, &typing, src));
        stages.resize(found.len(), Stage::Wide);
        let proposals = proposals
            .into_iter()
            .map(|p| p.moved_to(|k| k + before))
            .collect();
        Typed {
            resolution,
            typing,
            found,
            stages,
            proposals,
        }
    }

    /// The whole check of `f`, which `src` holds and whose body parsed: its names and its types,
    /// then Tier 1 by `prover` where those report nothing, then each [`Asked`] of either, then
    /// the gate for every fix.
    pub(crate) fn check(&self, f: &FnSyntax, src: &str, prover: Option<Prover>) -> Checked {
        let Typed {
            resolution,
            typing,
            mut found,
            stages,
            proposals,
        } = self.types(f, src);
        let mut again = Again {
            module: self,
            f,
            src,
            seen: Seen::default(),
        };
        let guessed = if found.iter().any(|d| !GUESSES_NOTHING.contains(&d.code)) {
            Some(Answer::Beside)
        } else {
            self.refused()
        };
        let clean = found.is_empty();
        let away = answer(&mut again, &typing, guessed, &mut found, proposals);
        let found = stages.into_iter().zip(found).collect();
        let mut found = gate::gated(found, |_, _| None, &mut |edits, together| {
            again.with(&away, edits, together)
        });
        let proven = prover
            .filter(|_| clean && tier1::proves(self.names, &f.name))
            .map(|p| {
                let function = tier1::Function {
                    syntax: f,
                    resolution: &resolution,
                    typing: &typing,
                    routing: p.routing,
                    structs: self.structs,
                };
                let (mut report, extras) = tier1::check_with(&function, p.callees, src, p.ask);
                let proposals = std::mem::take(&mut report.proposals);
                let refused = self.refused();
                let away = answer(
                    &mut again,
                    &typing,
                    refused,
                    &mut report.diagnostics,
                    proposals,
                );
                let mut told = report.diagnostics.clone();
                let guards = guards::prove(&mut again, p, &report, &mut told);
                let told = told.into_iter().map(|d| (Stage::Proof, d)).collect();
                found.extend(gate::gated(
                    told,
                    |k, n| guards.get(&(k, n)).copied(),
                    &mut |edits, together| again.with(&away, edits, together),
                ));
                (report, extras)
            });
        Checked {
            resolution,
            typing,
            found,
            proven,
        }
    }

    /// Why no fix of the module is asked about, where one of its declarations is refused.
    fn refused(&self) -> Option<Answer> {
        self.refused.then_some(Answer::Refused)
    }
}

/// What the names, the types and the widths of a function say.
struct Typed {
    resolution: Resolution,
    typing: Typing,
    found: Vec<Diagnostic>,
    /// The stage that reported each of `found`.
    stages: Vec<Stage>,
    proposals: Vec<Asked>,
}

/// A function read again with edits applied, for every question about it: the ones this module
/// asks and the gate's, which read one text once between them, up to the limit of [`Seen`].
struct Again<'a> {
    module: &'a Module<'a>,
    f: &'a FnSyntax,
    src: &'a str,
    seen: Seen<Edition>,
}

/// The function with edits applied.
struct Edition {
    reading: Rc<Reading>,
    syntax: FnSyntax,
    resolution: Resolution,
    typing: Typing,
}

impl Again<'_> {
    fn read(&mut self, edits: &[Edit], together: bool) -> Got<Edition> {
        let (module, f, src) = (self.module, self.f, self.src);
        self.seen
            .read(edits, together, || edition(module, f, src, edits))
    }

    /// What the gate reads of the function with `edits` applied. Those of a fix that takes
    /// something away are all in `away`, with every other such fix's, and were read together:
    /// taking less away leaves no error that taking more does not.
    fn with(&mut self, away: &[Edit], edits: &[Edit], together: bool) -> Read {
        let edits = if edits.iter().all(|e| away.contains(e)) {
            away
        } else {
            edits
        };
        match self.read(edits, together).0 {
            Some(Some(e)) => Read::Is(e.reading.clone()),
            Some(None) => Read::Unread,
            None => Read::Over,
        }
    }
}

/// `f`, which `src` holds, with `edits` applied, read as the first check read it; none where it
/// does not parse, or is no longer one function.
fn edition(module: &Module, f: &FnSyntax, src: &str, edits: &[Edit]) -> Option<Edition> {
    let first = edits.iter().map(|e| e.span.start).min();
    // An attribute stands on a line above the function, which may start where that line does.
    let above = match first {
        Some(at) if at <= f.span.start => Some(line_start(src, at)),
        Some(_) | None => None,
    };
    let window = above.unwrap_or(f.span.start)..f.span.end;
    let edited = Edited::of(src, window, edits)?;
    let mut syntax = if above.is_none() {
        mente_syntax::parse_text(&edited.text)?
    } else {
        let read = mente_syntax::parse_module(&edited.text).ok()?;
        let mut functions = mente_syntax::parse_bodies(&edited.text, &read).into_iter();
        let one = functions.next().filter(|p| p.errors.is_empty())?;
        if functions.next().is_some() {
            return None;
        }
        one.syntax?
    };
    let enums: HashSet<String> = module
        .structs
        .enums
        .iter()
        .map(|e| e.name.clone())
        .collect();
    structs::qualify(&mut syntax.tree, &enums);
    // A call of the function in its own body reads the header the edits leave.
    let (signature, was) = (Signature::of(&syntax), Signature::of(f));
    let calls = !signature.takes_the_calls_of(&was);
    let mut signatures = Vec::new();
    let changed = signature != was;
    if changed {
        signatures = module.signatures.to_vec();
        let own = module.names.iter().position(|n| *n == f.name);
        if let Some(own) = own.and_then(|k| signatures.get_mut(k)) {
            *own = Some(signature);
        }
    }
    let around = Module {
        signatures: if changed {
            &signatures
        } else {
            module.signatures
        },
        ..*module
    };
    // What its own check proposes is not asked: this function asks no question of its own.
    let typed = around.types(&syntax, &edited.text);
    let left = typed
        .found
        .iter()
        .zip(&typed.stages)
        .map(|(d, stage)| Left::of(d, *stage))
        .collect();
    Some(Edition {
        reading: Rc::new(Reading {
            edited,
            left,
            calls,
        }),
        syntax,
        resolution: typed.resolution,
        typing: typed.typing,
    })
}

/// Asks the checker about each of `proposals`, and adds its fix, or why it is not offered, to its
/// diagnostic in `found`, every one the first check, which gave the types `typing`, reported in
/// the function. The fixes that take something away are asked once, with every one of them
/// applied: taking less away never leaves fewer types beside a literal, so the answer holds for
/// any part of them. Nothing is asked where the check `guessed` a type, for the reason it gives.
/// Tier 1 runs only where nothing else is reported in the function, and its own errors guess none.
/// Gives the edits of every fix that takes something away.
fn answer(
    again: &mut Again,
    typing: &Typing,
    guessed: Option<Answer>,
    found: &mut [Diagnostic],
    proposals: Vec<Asked>,
) -> Vec<Edit> {
    let mut away: Vec<Edit> = proposals
        .iter()
        .filter(|p| p.kind.takes_away())
        .flat_map(|p| p.fix.edits.iter().cloned())
        .collect();
    outermost(&mut away);
    let errors: List<(&'static str, Span)> = found.iter().map(|d| (d.code, d.primary)).collect();
    // What was said of every fix that takes something away, which one answer holds for.
    let mut taken: Option<Answer> = None;
    for p in proposals {
        let answer = match (guessed, p.kind.takes_away()) {
            (Some(a), _) => a,
            (None, true) => {
                *taken.get_or_insert_with(|| again.ask(typing, &errors, &away, &p.kind))
            }
            (None, false) => again.ask(typing, &errors, &p.fix.edits, &p.kind),
        };
        if let Some(d) = found.get_mut(p.of) {
            p.tell(answer, d);
        }
    }
    away
}

impl Again<'_> {
    /// What the checker says of the function with `edits` applied, those of a fix of `kind`.
    fn ask(
        &mut self,
        typing: &Typing,
        errors: &List<(&'static str, Span)>,
        edits: &[Edit],
        kind: &Kind,
    ) -> Answer {
        let again = match self.read(edits, false).0 {
            Some(Some(e)) => e,
            Some(None) => return Answer::Unread,
            None => return Answer::Unasked,
        };
        let (edited, tree) = (&again.reading.edited, &again.syntax.tree);
        let told = edited.told(&again.reading.left, errors);
        let brought = told.iter().find(|t| !t.known);
        // A type that changed is what the author is to know; an error it brings is its trace.
        let unlanded = if kind.takes_away() {
            ends::never_a_result(tree, again.syntax.body)
        } else {
            None
        };
        let (old, new) = ((&self.f.tree, typing), (tree, &again.typing));
        match edited.kept(old, new, kind, unlanded) {
            Answer::Keeps => brought.map_or(Answer::Keeps, |t| Answer::Brings(t.left.code)),
            no @ (Answer::Retypes
            | Answer::Brings(_)
            | Answer::Unread
            | Answer::Unasked
            | Answer::Beside
            | Answer::Refused) => no,
        }
    }
}

/// Sorts `edits` by place, and drops each that lies inside another, or is the same.
fn outermost(edits: &mut Vec<Edit>) {
    edits.sort_by_key(|e| (e.span.start, std::cmp::Reverse(e.span.end)));
    let mut end = 0;
    edits.retain(|e| {
        let outer = e.span.end > end;
        if outer {
            end = e.span.end;
        }
        outer
    });
}

impl Edited {
    /// Whether each expression of `old` that stays is in `new`, once and of the same kind, with
    /// all the checker holds of it: its type, the type its literals take and whether any holds
    /// them, the operator's type of the `p op= e` it is the value of, and the type it is
    /// narrowed into.
    ///
    /// `unlanded` is the one expression that may lose its narrowing: the last of the function's
    /// own body, where a fix takes away and leaves no way to that body's end. The checker does
    /// not narrow it there, no run gives it as the result, and a later edit that opens the way
    /// again has the checker narrow it again, its type being the same. A new place that narrows,
    /// or one that skips it, has no part in this, so the fix is then not offered.
    fn kept(
        &self,
        old: (&Tree, &Typing),
        new: (&Tree, &Typing),
        kind: &Kind,
        unlanded: Option<ExprId>,
    ) -> Answer {
        type Place = (usize, usize, Discriminant<ExprKind>);
        let mut found: HashMap<Place, Vec<usize>> = HashMap::new();
        for (i, e) in new.0.exprs.iter().enumerate() {
            let place = (e.span.start, e.span.end, discriminant(&e.kind));
            found.entry(place).or_default().push(i);
        }
        let free = Free::of(old.0, kind);
        for (i, e) in old.0.exprs.iter().enumerate() {
            // The `match` a transition turns from a statement into a value is the edit itself,
            // as a literal that gets a suffix is, which its edit replaces.
            if self.gone(e.span) || free.whole == Some(i) {
                continue;
            }
            let (start, end) = self.place(e.span);
            let counterparts = found.get(&(start, end, discriminant(&e.kind)));
            let Some(&[k]) = counterparts.map(Vec::as_slice) else {
                return Answer::Unread;
            };
            let (mut was, mut is) = (Held::of(old.1, i), Held::of(new.1, k));
            // The transition moves the narrowing of each of its values to the `match`.
            if free.values.contains(&i) {
                was.place = None;
                is.place = None;
            }
            if unlanded.is_some_and(|e| e.0 as usize == k) && is.place.is_none() {
                was.place = None;
            }
            let may_differ = free.inside.contains(&i)
                && was.literals.is_some()
                && (exact(&e.kind) || free.stated == Some(i));
            if was != is && !may_differ {
                return Answer::Retypes;
            }
        }
        Answer::Keeps
    }
}

/// What the checker holds of an expression.
#[derive(PartialEq, Eq)]
struct Held<'a> {
    ty: &'a Ty,
    /// The type its literals take, where it is of literals alone or an array of them; none
    /// inside where no type holds them.
    literals: Option<Option<&'static str>>,
    compound: Option<&'a Ty>,
    place: Option<&'a Ty>,
}

impl Held<'_> {
    fn of(typing: &Typing, i: usize) -> Held<'_> {
        Held {
            ty: &typing.exprs[i],
            literals: typing.literals[i]
                .or(typing.arrays[i])
                .map(|t| match t.from {
                    literals::From::Operands | literals::From::Alone => Some(t.ty.name),
                    literals::From::Unheld => None,
                }),
            compound: typing.compounds[i].as_ref(),
            place: typing.places[i].as_ref(),
        }
    }
}

/// The expressions a fix may change the types of: they lie inside what it moves or states.
#[derive(Default)]
struct Free {
    /// The `match` a transition turns into a value.
    whole: Option<usize>,
    /// The values a transition moves.
    values: BTreeSet<usize>,
    /// Every expression inside a value it moves, inside the comparison it states a type in, or
    /// inside the value that lands with a type it states, those included.
    inside: BTreeSet<usize>,
    /// The `~` whose literal's type it states, which is to work in that type.
    stated: Option<usize>,
}

impl Free {
    fn of(tree: &Tree, kind: &Kind) -> Free {
        let inside = |roots: &[ExprId]| {
            roots
                .iter()
                .flat_map(|r| tree.subtree(*r).exprs)
                .map(|e| e.0 as usize)
                .collect()
        };
        match kind {
            Kind::RemovesArm | Kind::Traps | Kind::MovesBound => Free::default(),
            Kind::Moves { whole, values } => Free {
                whole: Some(whole.0 as usize),
                values: values.iter().map(|v| v.0 as usize).collect(),
                inside: inside(values),
                ..Free::default()
            },
            Kind::Lands { value, whole } => Free {
                inside: inside(&[*whole]),
                stated: Some(value.0 as usize),
                ..Free::default()
            },
            Kind::States(comparison) => Free {
                inside: inside(&[*comparison]),
                ..Free::default()
            },
        }
    }
}

/// Whether an expression of literals alone gives the same value whatever type its literals
/// take: a literal, arithmetic, which is exact (`core-calculus.md`, item 5), and what chooses
/// among such values or holds them. `~`, a bit operation and a shift read the type.
fn exact(kind: &ExprKind) -> bool {
    match kind {
        ExprKind::Int { .. }
        | ExprKind::If { .. }
        | ExprKind::Match { .. }
        | ExprKind::Array(_)
        | ExprKind::Repeat { .. }
        | ExprKind::Index { .. } => true,
        ExprKind::Unary { op, .. } => match op {
            UnaryOp::Neg => true,
            UnaryOp::BitNot | UnaryOp::Not => false,
        },
        ExprKind::Binary { op, .. } => match op {
            BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Rem => true,
            BinaryOp::BitAnd
            | BinaryOp::BitOr
            | BinaryOp::BitXor
            | BinaryOp::Shl
            | BinaryOp::Shr
            | BinaryOp::And
            | BinaryOp::Or
            | BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge => false,
        },
        ExprKind::Bool(_)
        | ExprKind::Name(_)
        | ExprKind::Todo(_)
        | ExprKind::Unreachable(_)
        | ExprKind::Field { .. }
        | ExprKind::Call { .. }
        | ExprKind::Construct { .. }
        | ExprKind::Variant { .. }
        | ExprKind::Error => false,
    }
}

#[cfg(test)]
mod handmade;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::check_program;

    /// Every diagnostic of a function `f` with the parameters `params` and `body`.
    fn found(params: &str, body: &str) -> Vec<Shown> {
        let src = format!(
            "module m\npub enum L {{\n  A\n  B\n}}\npub fn f({}) -> i64 {{\n{}\n}}\n",
            params, body
        );
        check_program(&src).err().unwrap_or_default()
    }

    fn span(start: usize, end: usize) -> Span {
        Span {
            start,
            end,
            line: 1,
            col: 1,
        }
    }

    fn edit(start: usize, end: usize, replacement: &str) -> Edit {
        Edit {
            span: span(start, end),
            replacement: replacement.into(),
        }
    }

    #[test]
    fn test_an_edit_inside_another_goes_with_it() {
        let mut edits = vec![
            edit(20, 25, "e"),
            edit(4, 6, "b"),
            edit(4, 10, "a"),
            edit(4, 10, "a"),
            edit(8, 10, "c"),
            edit(10, 12, "d"),
        ];
        outermost(&mut edits);
        assert_eq!(
            edits,
            [edit(4, 10, "a"), edit(10, 12, "d"), edit(20, 25, "e")]
        );
    }

    /// The one expression that may lose its narrowing is the one named, it may only lose it, and
    /// its type and its literals' type stay.
    #[test]
    fn test_only_the_named_tail_may_lose_its_narrowing() {
        let src = "fn f(x: u8) -> u8 {\n  val y: u8 = x\n  y\n}\n";
        let f = mente_syntax::parse_text(src).expect("a function");
        let structs = Structs::default();
        let names = ["f".into()];
        let module = Module::of(&names, &[None], &structs);
        let typed = || module.types(&f, src).typing;
        let was = typed();
        let named = |name: &str| {
            let at = |e: &mente_syntax::tree::Expr| src[e.span.start..e.span.end] == *name;
            f.tree.exprs.iter().position(at).expect("an expression")
        };
        let (x, y) = (named("x"), named("y"));
        assert!(was.places[x].is_some() && was.places[y].is_some());
        let edited = Edited::of(src, f.span.start..f.span.end, &[]).expect("no edit");
        let kept = |is: &Typing, unlanded: Option<usize>| {
            let unlanded = unlanded.map(|e| ExprId(e as u32));
            edited.kept((&f.tree, &was), (&f.tree, is), &Kind::Traps, unlanded)
        };
        assert_eq!(kept(&was, Some(y)), Answer::Keeps);
        let mut lost = typed();
        lost.places[y] = None;
        assert_eq!(kept(&lost, Some(y)), Answer::Keeps);
        assert_eq!(kept(&lost, Some(x)), Answer::Retypes);
        assert_eq!(kept(&lost, None), Answer::Retypes);
        let mut other = typed();
        other.places[x] = None;
        assert_eq!(kept(&other, Some(y)), Answer::Retypes);
        let mut changed = typed();
        changed.places[y] = Some(Ty::Bool);
        assert_eq!(kept(&changed, Some(y)), Answer::Retypes);
        let mut retyped = typed();
        retyped.places[y] = None;
        retyped.exprs[y] = Ty::Bool;
        assert_eq!(kept(&retyped, Some(y)), Answer::Retypes);
    }

    #[test]
    fn test_only_exact_kinds_may_take_another_type() {
        for (value, exact_kind) in [
            ("5", true),
            ("-(b)", true),
            ("b + 1", true),
            ("b - 1", true),
            ("b * 1", true),
            ("b / 1", true),
            ("b % 1", true),
            ("if c { 1 } else { 2 }", true),
            ("match b {\n  0 => 1\n  _ => 2\n}", true),
            ("[1, 2]", true),
            ("[1; 2]", true),
            ("[1, 2][0]", true),
            ("~b", false),
            ("not c", false),
            ("b & 1", false),
            ("b | 1", false),
            ("b ^ 1", false),
            ("b << 1", false),
            ("b >> 1", false),
            ("c and d", false),
            ("c or d", false),
            ("b == 1", false),
            ("b != 1", false),
            ("b < 1", false),
            ("b <= 1", false),
            ("b > 1", false),
            ("b >= 1", false),
            ("true", false),
            ("b", false),
            ("todo(\"later\")", false),
            ("unreachable(\"never\")", false),
            ("b.c", false),
            ("g(b)", false),
            ("P(a: 1)", false),
        ] {
            let f = mente_syntax::parse_text(&format!("fn f() = {}", value)).expect(value);
            let whole = f.tree.exprs.last().expect("an expression");
            assert_eq!(exact(&whole.kind), exact_kind, "{}", value);
        }
    }

    #[test]
    fn test_a_fix_that_is_withheld_says_why_and_what_to_do_instead() {
        let mut d = Diagnostic::error("E0230", span(0, 1), "no value reaches this arm");
        let arm = || Asked::removes_arm(0, span(0, 1));
        for (answer, wanted) in [
            (
                Answer::Retypes,
                "would change how another expression is typed, so state the type where the value is used, as `5_u8`, and remove the arm then",
            ),
            (
                Answer::Brings("E0218"),
                "would bring another error, `E0218`, so remove the arm and mend that with it",
            ),
            (
                Answer::Unread,
                "gives a function this check cannot compare, so remove the arm by hand and check what that leaves",
            ),
            (
                Answer::Unasked,
                "is not checked, one of more than 16 such fixes in this function, so mend the others first",
            ),
            (
                Answer::Beside,
                "is not checked while another error stands in this function, so mend that error first",
            ),
            (
                Answer::Refused,
                "is not checked while a declaration of this module is refused, so mend that declaration first",
            ),
        ] {
            d.message = "no value reaches this arm".into();
            arm().tell(answer, &mut d);
            assert_eq!(
                d.message,
                format!("no value reaches this arm; removing it here {}", wanted)
            );
            assert!(d.proposals.is_empty());
        }
        // The others say how to write the part another way, whatever the fix would change.
        for kind in [
            Kind::Traps,
            Kind::States(ExprId(0)),
            Kind::Moves {
                whole: ExprId(0),
                values: Vec::new(),
            },
            Kind::MovesBound,
            Kind::Lands {
                value: ExprId(0),
                whole: ExprId(0),
            },
        ] {
            assert_eq!(kind.by_hand("remove the arm"), None);
        }
        d.message = "no value reaches this arm".into();
        arm().tell(Answer::Keeps, &mut d);
        assert_eq!(d.message, "no value reaches this arm; remove it");
        assert_eq!(d.proposals, [arm().fix]);
    }

    /// The one diagnostic of each program and the text of its fix, or how its message ends where
    /// it has none.
    fn offered(rows: &[(&str, &str, Result<&str, &str>)]) {
        for (code, src, wanted) in rows {
            let d = check_program(&format!("module m\n{}\n", src)).err();
            let d = d.unwrap_or_else(|| panic!("no error: {}", src));
            let d = d.iter().find(|d| d.code == *code).expect(src);
            match wanted {
                Ok(text) => {
                    let fix = d
                        .fixes
                        .first()
                        .unwrap_or_else(|| panic!("{}: {:?}", src, d));
                    let next = crate::gate::apply_fix(&format!("module m\n{}\n", src), fix);
                    let next = next.expect("edits that apply");
                    assert!(!src.contains(text) && next.contains(text), "{}", next);
                }
                Err(end) => {
                    assert!(d.fixes.is_empty(), "{}: {:?}", src, d.fixes);
                    assert!(d.message.ends_with(end), "{}: {}", src, d.message);
                }
            }
        }
    }

    /// What the names and the types of the last function of `src` report, before the gate.
    fn typed(src: &str) -> Vec<Diagnostic> {
        let module = mente_syntax::parse_module(src).expect(src);
        let structs = mente_syntax::parse_structs(src, &module);
        let enums = mente_syntax::parse_enums(src, &module);
        let (structs, errors) = structs::declare(&module, &structs, &enums);
        assert!(errors.is_empty(), "{src}: {errors:?}");
        let mut functions: Vec<FnSyntax> = mente_syntax::parse_bodies(src, &module)
            .into_iter()
            .map(|p| p.syntax.expect(src))
            .collect();
        let enums: HashSet<String> = structs.enums.iter().map(|e| e.name.clone()).collect();
        for f in &mut functions {
            structs::qualify(&mut f.tree, &enums);
        }
        let names: Vec<String> = functions.iter().map(|f| f.name.clone()).collect();
        let signatures: Vec<_> = functions.iter().map(|f| Some(Signature::of(f))).collect();
        let module = Module::of(&names, &signatures, &structs);
        let last = functions.last().expect("a function");
        module.types(last, src).found
    }

    /// A producer proposes only what is right as far as it can know, and leaves none of it to the
    /// gate, which would hide a fix it should never have made.
    #[test]
    fn test_a_producer_makes_no_fix_it_can_know_is_wrong() {
        let declared = "module m
struct Pair {
  i: u64
  j: u64
}
enum Shape {
  Empty
  Box(w: u64, h: u64)
}
fn g(mut a: u64) -> u64 = a
";
        for (code, producer, body, proposed) in [
            ("E0226", Producer::NameFields, "Pair(x, x)", true),
            ("E0226", Producer::NameFields, "Pair(x)", false),
            ("E0226", Producer::NameFields, "Pair(x, x, x)", false),
            ("E0226", Producer::NameFields, "Pair(mut v, x)", false),
            ("E0226", Producer::NameFields, "Shape.Box(x, x)", true),
            ("E0226", Producer::NameFields, "Shape.Box(x)", false),
            ("E0226", Producer::NameFields, "Shape.Box(mut v, x)", false),
            (
                "E0226",
                Producer::NameFields,
                "match s {\n    Shape.Empty => x\n    Shape.Box(a, b) => x\n  }",
                true,
            ),
            (
                "E0226",
                Producer::NameFields,
                "match s {\n    Shape.Empty => x\n    Shape.Box(a) => x\n  }",
                false,
            ),
            (
                "E0226",
                Producer::NameFields,
                "match s {\n    Shape.Empty => x\n    Shape.Box(w: a, b) => x\n  }",
                false,
            ),
            ("E0203", Producer::DeclareType, "g(mut free)", true),
            ("E0203", Producer::DeclareType, "g(mut stated)", false),
            ("E0203", Producer::DeclareType, "g(mut fixed)", false),
        ] {
            let src = format!(
                "{declared}fn f(x: u64, s: Shape) -> u64 {{
  var v = x
  var free = 1_u8
  var stated: u8 = 1
  val fixed = 1_u8
  _ = {body}
  x
}}
"
            );
            let found = typed(&src);
            let of_code: Vec<&Diagnostic> = found.iter().filter(|d| d.code == code).collect();
            assert!(!of_code.is_empty(), "{body}: {found:?}");
            let mut proposals = of_code.iter().flat_map(|d| &d.proposals);
            let made = proposals.any(|p| p.producer == producer);
            assert_eq!(made, proposed, "{body}: {of_code:?}");
        }
    }

    /// A fix that changes a function's header is read with the header it leaves: its call in its
    /// own body is a call of that one, and another function's header stays, wherever it stands.
    #[test]
    fn test_a_call_in_its_own_body_reads_the_header_a_fix_leaves() {
        let other = "pub fn g(a: u64) -> u64 = a\n";
        let more = "; its calls change with it";
        for (body, leaves) in [
            // The call no longer fits.
            (
                "  x = 3\n  if n == 0 { x } else { f(x, 0) }",
                "; it leaves `E0214` to mend",
            ),
            // It fits only then.
            (
                "  var y = g(1)\n  x = 3\n  if n == 0 { x } else { f(mut y, 0) }",
                "",
            ),
        ] {
            let f = format!("pub fn f(x: u64, n: u64) -> u64 {{\n{body}\n}}\n");
            for src in [
                format!("module m\n{other}{f}"),
                format!("module m\n{f}{other}"),
            ] {
                let found = check_program(&src).expect_err(&src);
                let d = found.iter().find(|d| d.code == "E0205").expect(&src);
                let fixes: Vec<&str> = d.fixes.iter().map(|f| f.message.as_str()).collect();
                let wanted = format!("make `x` a `mut` parameter{leaves}{more}");
                assert_eq!(fixes, [wanted], "{src}");
            }
        }
    }

    /// The suffix that `E0508` gives a complemented literal reaches the literals beside it, so it
    /// is offered only where each of them stays the value it was.
    #[test]
    fn test_a_suffix_on_a_literal_that_lands_changes_no_value_beside_it() {
        let retypes = "; a suffix on its literal would change how another expression is typed, so write `252` where that is the value meant";
        offered(&[
            ("E0508", "pub fn f() -> [2]u8 = [~3, 1]", Ok("3_u8")),
            ("E0508", "pub fn f() -> [2]u8 = [~3, 4 * 2 - 1]", Ok("3_u8")),
            // `~9` works in `i64` beside it, and would work in `u8` with the suffix.
            (
                "E0508",
                "pub fn f() -> [2]u8 = [~3, ~9 % 7 + 5]",
                Err(retypes),
            ),
            (
                "E0508",
                "pub fn f() -> [1][2]u8 = [[~3, ~9 % 7 + 5]]",
                Err(retypes),
            ),
            (
                "E0508",
                "pub fn f(c: bool) -> [2]u8 {\n  if c {\n    return [1, 2]\n  }\n  [~3, 1]\n}",
                Ok("3_u8"),
            ),
        ]);
    }

    /// A comparison is written against its type's own bound only where that type is no guess: a
    /// function whose name is another's gives one.
    #[test]
    fn test_a_bound_is_moved_only_where_the_type_is_known() {
        offered(&[
            ("E0233", "pub fn f(n: u8) -> bool = n < 300", Ok("n <= 255")),
            (
                "E0233",
                "pub fn g(b: u8) -> i64 = 280\npub fn g(b: u8) -> u8 = b\npub fn f(n: u8) -> bool = g(n) < 300",
                Err("; writing it against the type's own bound is not checked while a declaration of this module is refused, so mend that declaration first"),
            ),
            (
                "E0233",
                "pub fn f(n: u8) -> bool {\n  val x: bool = 3\n  x and n < 300\n}",
                Err("; writing it against the type's own bound is not checked while another error stands in this function, so mend that error first"),
            ),
        ]);
    }

    #[test]
    fn test_what_takes_away_is_asked_once_and_the_rest_up_to_a_limit() {
        // More dead arms than the limit, one question for all of them.
        let dead =
            "  _ = match l {\n    L.A => b\n    L.B => 5\n    L.B => 7\n  }\n".repeat(MOST + 1);
        let d = found("l: L, b: u8", &format!("{}  5", dead));
        assert_eq!(d.len(), MOST + 1);
        assert!(d.iter().all(|d| d.code == "E0230" && d.fixes.len() == 1));
        // One that would retype a literal withholds the fix of every one of them.
        let d = found(
            "l: L, b: u8",
            "  val r = match l {\n    L.A => b\n    L.A => b\n    L.B => 5\n  }\n  val s = match l {\n    L.A => 3\n    L.B => 5\n    L.B => b\n  }\n  ~r + ~s",
        );
        assert_eq!(d.len(), 2);
        for d in &d {
            assert!(
                d.fixes.is_empty() && d.message.contains("typed, so state"),
                "{}",
                d.message
            );
        }
        // Suffixes, each a question of its own.
        let stated = "  _ = b + 1 < (300)\n".repeat(MOST + 1);
        let d = found("b: u8", &format!("{}  5", stated));
        assert_eq!(d.len(), MOST + 1);
        let (asked, over) = d.split_at(MOST);
        assert!(asked
            .iter()
            .all(|d| d.code == "E0233" && d.fixes.len() == 1));
        assert!(over[0].fixes.is_empty());
        assert!(over[0].message.contains("one of more than 16 such fixes"));
    }

    #[test]
    fn test_a_fix_that_brings_another_error_is_withheld() {
        let d = found(
            "m: u128, a: u128, b: i128",
            "  var x: u128 = m\n  match x {\n    0 => {\n      x = a\n    }\n    _ => {\n      x = b\n    }\n  }\n  5",
        );
        assert_eq!(d.len(), 2);
        for d in &d {
            assert_eq!((d.code, d.fixes.len()), ("E0232", 0));
            assert!(
                d.message.ends_with("; that form here would bring another error, `E0222`, so bind the value to a `val` before the assignment"),
                "{}",
                d.message
            );
        }
        // An error that stands before the fix and after it is none that the fix brings: each of
        // these suffixes is asked of alone, beside the error of the other.
        let d = found("b: u8", "  _ = b + 1 < 300\n  _ = b + 1 < 400\n  5");
        assert_eq!(d.len(), 2);
        assert!(
            d.iter().all(|d| d.code == "E0233" && d.fixes.len() == 1),
            "{:?}",
            d
        );
    }

    #[test]
    fn test_no_fix_is_offered_beside_an_error_of_another_kind() {
        let dead = "  val r = match l {\n    L.A => b\n    L.B => 5\n    L.B => 7\n  }\n";
        for (rest, fixes) in [
            ("  r + 1", 1),
            // An error of the list, which leaves every type known.
            ("  _ = b + 1 < 300\n  r + 1", 1),
            // An unknown name, and an error that hides no type, whose code the list lacks.
            ("  r + missing", 0),
            ("  val unread = r\n  5", 0),
        ] {
            let d = found("l: L, b: u8", &format!("{}{}", dead, rest));
            let arm = d.iter().find(|d| d.code == "E0230").expect("the arm");
            assert_eq!(arm.fixes.len(), fixes, "{:?}", d);
            let waits = "is not checked while another error stands in this function, so mend that error first";
            assert_eq!(arm.message.ends_with(waits), fixes == 0, "{}", arm.message);
        }
    }

    #[test]
    fn test_no_fix_is_offered_beside_a_declaration_that_is_refused() {
        // One fix the checker proposes, and one Tier 1 does, which runs only where every struct
        // and enum checks.
        let arm = "pub fn f(l: L, b: u8) -> i64 {\n  val r = match l {\n    L.A => b\n    L.B => 5\n    L.B => 7\n  }\n  r\n}\n";
        let trap = "pub fn f(l: L, b: u8) -> i64 = if b == 0 { b / b } else { b }\n";
        for (declared, asked, proves) in [
            ("", true, true),
            ("pub struct P {\n  a: u8\n}\npub enum E {\n  X(a: P)\n}\npub fn g(p: P, e: [2]E, c: bool) -> [2]P = todo(\"later\")\npub fn h(p: P) = todo(\"later\")\n", true, true),
            ("pub struct P {\n  a: Missing\n}\n", false, false),
            ("pub enum E {\n  X(a: Missing)\n}\n", false, false),
            ("pub fn g(b: u8) -> u8 = b\npub fn g(b: u8) -> i64 = b\n", false, true),
            ("pub struct g {\n  a: u8\n}\npub fn g(b: u8) -> u8 = b\n", false, true),
            ("pub enum g {\n  X\n}\npub fn g(b: u8) -> u8 = b\n", false, true),
            ("pub struct P {\n  a: u8\n}\npub struct P {\n  a: i64\n}\n", false, true),
            ("pub enum E {\n  X\n}\npub enum E {\n  Y\n}\n", false, true),
            ("pub struct P {\n  a: u8\n  a: i64\n}\n", false, false),
            ("pub enum E {\n  X\n  X\n}\n", false, false),
            ("pub enum E {\n  X(a: u8, a: i64)\n}\n", false, false),
            // A name shared with a type whose values come later.
            ("@layout(size = 1)\npub struct g {\n  a: u8 @bytes(0..1)\n}\npub fn g(b: u8) -> u8 = b\n", false, true),
            ("pub bitstruct g: u8 {\n  a: u8 @bits(0..8)\n}\npub fn g(b: u8) -> u8 = b\n", false, true),
            // A size no value may have.
            ("pub struct P {\n  a: [4294967295]u16\n}\n", false, false),
            ("pub enum E {\n  X(a: [4294967295]u16)\n}\n", false, false),
            // One its own parser reports, and none of the checker's.
            ("pub struct P {\n  a u8\n}\n", false, false),
            ("pub enum E {\n  X(a u8)\n}\n", false, false),
            // A function with no body is no error.
            ("pub fn g(b: u8) -> u8\n", true, true),
            ("pub fn g(b: u8) -> Missing = todo(\"later\")\n", false, true),
            ("pub fn g(b: u8) -> [2]Missing = todo(\"later\")\n", false, true),
            ("pub fn g(b: Missing) -> u8 = todo(\"later\")\n", false, true),
            ("pub fn g(b: u7) -> u8 = todo(\"later\")\n", false, true),
        ] {
            for (code, body) in [("E0230", arm), ("E0508", trap)] {
                let src = format!("module m\npub enum L {{\n  A\n  B\n}}\n{}{}", declared, body);
                let all = check_program(&src).err().unwrap_or_default();
                let of: Vec<&Shown> = all.iter().filter(|d| d.code == code).collect();
                if code == "E0508" && !proves {
                    assert!(of.is_empty(), "{}: {:?}", src, all);
                    continue;
                }
                let [d] = of[..] else {
                    panic!("{}: {:?}", src, all);
                };
                assert_eq!(d.fixes.len(), usize::from(asked), "{}: {}", src, d.message);
                let waits = "is not checked while a declaration of this module is refused, so mend that declaration first";
                assert_eq!(d.message.ends_with(waits), !asked, "{}: {}", src, d.message);
            }
        }
    }
}
