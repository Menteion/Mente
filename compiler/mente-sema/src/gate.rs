//! The gate every fix goes through before a user sees it (`spec/diagnostics.md`, item 4).
//!
//! A check proposes edits. The gate applies them, has the stage that refused the program read the
//! edited item again, and looks at the errors left ([`ruling`]): a fix that leaves the error it is
//! for is not shown, and one that leaves another says so and is a suggestion. How an item is read
//! again is each stage's own; what the answer means is decided here, once.

mod edited;
#[cfg(test)]
mod growth;
mod shown;
pub(crate) mod work;

use std::ops::Range;
use std::rc::Rc;

use mente_syntax::diagnostics::{Applicability, Diagnostic, Edit, Proposal};
use mente_syntax::producer::{Difference, Producer};
use mente_syntax::{
    parse_bodies, parse_enums, parse_module, parse_structs, split_items, ItemDecl, ItemStart,
    ModuleFile, Span,
};

use crate::structs;
use crate::{verify_function_contracts, verify_module_with};

pub(crate) use edited::Edited;
pub use shown::{
    apply_fix, render_json, render_text, FileDiagnostics, Fix, Parts, Shown, JSON_VERSION,
};
pub(crate) use shown::{in_source_order, moved_to};
use work::{whole, List};

/// The most fixes the check of one item reads the item again for: a function, whatever its fixes
/// are for, the declarations of a module together, or the part of a text the parser refused.
pub(crate) const MOST: usize = 16;

/// The stages of the check, in the order they run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Stage {
    Parser,
    Declarations,
    Names,
    Types,
    Wide,
    Proof,
}

/// An error of an edited text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Left {
    pub(crate) code: &'static str,
    /// Where it stands in the edited text.
    pub(crate) at: (usize, usize),
    pub(crate) stage: Stage,
}

impl Left {
    pub(crate) fn of(d: &Diagnostic, stage: Stage) -> Left {
        Left {
            code: d.code,
            at: (d.primary.start, d.primary.end),
            stage,
        }
    }
}

/// An error of an edited text, with what the edits make of it ([`Edited::told`]).
pub(crate) struct Told {
    pub(crate) left: Left,
    /// Whether it was reported before the edits.
    pub(crate) known: bool,
    /// The edits that wrote the place it stands at.
    by: List<Rc<Edit>>,
}

impl Told {
    /// Whether it stands in what the edits of `edits` wrote.
    pub(crate) fn is_of(&self, edits: &[Edit]) -> bool {
        self.by.iter().any(|e| edits.contains(e.as_ref()))
    }
}

/// An item read again with edits applied.
pub(crate) struct Reading {
    pub(crate) edited: Edited,
    pub(crate) left: List<Left>,
    /// Whether the edits change what a call of the function reads of it.
    pub(crate) calls: bool,
}

/// What asking for a reading gives.
pub(crate) enum Read {
    Is(Rc<Reading>),
    /// The edited text does not parse, or is no longer one item.
    Unread,
    /// [`MOST`] others were read before it.
    Over,
}

/// A reading, with what its edits make of each error it leaves, beside the errors the gate was
/// given. Only [`Answers`] makes one, and [`ruling`] takes nothing else, so that the gate works it
/// out once for each reading, however many fixes share it.
struct Answered {
    reading: Rc<Reading>,
    told: List<Told>,
}

/// The readings one run of the gate asked for. They are the gate's alone: what Tier 1 leaves, or
/// what other errors were known, is asked of [`Edited::told`] and never meets these.
struct Answers<'a> {
    known: &'a List<(&'static str, Span)>,
    read: &'a mut dyn FnMut(&[Edit], bool) -> Read,
    given: Vec<Answered>,
}

impl Answers<'_> {
    /// The reading with `edits` applied, as [`gated`] says of `read`, or what the gate says of a
    /// fix without one.
    fn of(&mut self, edits: &[Edit], together: bool) -> Result<&Answered, Ruling> {
        let reading = match (self.read)(edits, together) {
            Read::Is(r) => r,
            Read::Unread => return Err(Ruling::Fails(Why::Unread)),
            Read::Over => return Err(Ruling::Over),
        };
        let mut given = self.given.iter();
        let k = match given.position(|a| Rc::ptr_eq(&a.reading, &reading)) {
            Some(k) => k,
            None => {
                let told = reading.edited.told(&reading.left, self.known);
                self.given.push(Answered { reading, told });
                self.given.len() - 1
            }
        };
        Ok(&self.given[k])
    }
}

/// What the gate says of one proposal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Ruling {
    Holds,
    /// It leaves this error, which was not reported before.
    Leaves(&'static str),
    /// It is not shown, and its diagnostic says why.
    Fails(Why),
    /// Nothing read it.
    Over,
}

/// Why a fix is not shown. A message that still advises the step says it, so that nobody looks
/// for a fix that is not there, and a right fix lost by a mistake of the gate is seen to be lost.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Why {
    /// It leaves the error it is for, or writes another.
    Refused,
    /// It leaves a text that does not read as the item it edits.
    Unread,
    /// What Tier 1 says of a guard, as the message says it.
    Guard(&'static str),
}

impl Why {
    /// What the message says of a fix not shown, `beside` one that is.
    fn text(self, beside: bool) -> String {
        let fix = if beside { "another fix" } else { "its fix" };
        let why = match self {
            Why::Refused => "the program would still be refused there",
            Why::Unread => "it leaves a text this check cannot read",
            Why::Guard(said) => return said.into(),
        };
        format!("; {fix} is not shown, since {why}")
    }
}

/// The error a proposal is for.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Own {
    pub(crate) code: &'static str,
    pub(crate) at: Span,
    pub(crate) stage: Stage,
}

/// What the errors `answered` leaves, the item with the edits of `p` applied and maybe others', say
/// of `p`, a proposal for `own`.
fn ruling(p: &Proposal, own: Own, answered: &Answered) -> Ruling {
    let Answered { reading, told } = answered;
    let edited = &reading.edited;
    let stood = edited.standing(own.at);
    let stays = |t: &Told| t.left.code == own.code && (stood.holds(t.left.at) || t.is_of(&p.edits));
    if told.iter().any(stays) {
        return Ruling::Fails(Why::Refused);
    }
    let mut brought = told.iter().filter(|t| !t.known);
    let left = if own.stage == Stage::Parser {
        // The parser goes on past an error only so far, so mending one shows the next. One in
        // what the fix wrote is its own doing. One beside that may have been there before, so
        // the fix names it. One on another line was there before.
        if brought.clone().any(|t| t.is_of(&p.edits)) {
            return Ruling::Fails(Why::Refused);
        }
        let lines = edited.lines_of(&p.edits, edited.place(own.at));
        brought.find(|t| lines.contains(&t.left.at.0))
    } else {
        let same = p.producer.difference() == Difference::Same;
        brought.find(|t| !(same && t.left.stage > own.stage))
    };
    left.map_or(Ruling::Holds, |t| Ruling::Leaves(t.left.code))
}

/// A diagnostic without its proposals, and the fixes it keeps, with the applicability of each.
struct Kept {
    own: Own,
    of: Diagnostic,
    fixes: Vec<(Proposal, Applicability)>,
}

/// Every diagnostic of `found`, each with the stage that reported it, as a user sees it: with
/// each fix the gate lets through. `read` reads the item again with a set of edits applied, or,
/// told so, with those of every machine-applicable fix, which it does whatever it read before.
/// `ruled` says what it can of a proposal, by the places of its diagnostic and of it, without
/// this reading: Tier 1 answers for its guards itself.
pub(crate) fn gated(
    found: Vec<(Stage, Diagnostic)>,
    ruled: impl FnMut(usize, usize) -> Option<Ruling>,
    read: &mut dyn FnMut(&[Edit], bool) -> Read,
) -> Vec<Shown> {
    let known: List<(&'static str, Span)> =
        found.iter().map(|(_, d)| (d.code, d.primary)).collect();
    let mut answers = Answers {
        known: &known,
        read,
        given: Vec::new(),
    };
    gated_by(found, ruled, &mut answers)
}

/// The same, by `answers`.
fn gated_by(
    found: Vec<(Stage, Diagnostic)>,
    mut ruled: impl FnMut(usize, usize) -> Option<Ruling>,
    answers: &mut Answers,
) -> Vec<Shown> {
    let mut shown: Vec<Kept> = Vec::new();
    for (k, (stage, mut d)) in found.into_iter().enumerate() {
        let own = Own {
            code: d.code,
            at: d.primary,
            stage,
        };
        let mut fixes = Vec::new();
        let mut over = false;
        let mut whys: Vec<Why> = Vec::new();
        for (n, mut p) in std::mem::take(&mut d.proposals).into_iter().enumerate() {
            let (ruling, calls) = match ruled(k, n) {
                Some(r) => (r, false),
                None => match answers.of(&p.edits, false) {
                    Ok(a) => (ruling(&p, own, a), a.reading.calls),
                    Err(r) => (r, false),
                },
            };
            let mut applicability = p.producer.applicability();
            match ruling {
                Ruling::Holds => {}
                Ruling::Leaves(code) => {
                    applicability = Applicability::Suggestion;
                    p.message.push_str(&format!("; it leaves `{code}` to mend"));
                }
                Ruling::Fails(why) => {
                    if !whys.contains(&why) {
                        whys.push(why);
                    }
                    continue;
                }
                Ruling::Over => {
                    over = true;
                    continue;
                }
            }
            if calls {
                p.message.push_str("; its calls change with it");
            }
            fixes.push((p, applicability));
        }
        for why in whys {
            d.message.push_str(&why.text(!fixes.is_empty()));
        }
        if over {
            d.message.push_str(&format!(
                "; its fix is not checked, one of more than {MOST} here, so mend the others first"
            ));
        }
        shown.push(Kept { own, of: d, fixes });
    }
    if !hold_together(&shown, answers) {
        for (_, a) in shown.iter_mut().flat_map(|d| &mut d.fixes) {
            *a = Applicability::Suggestion;
        }
    }
    shown
        .into_iter()
        .map(|d| {
            let fixes = d
                .fixes
                .into_iter()
                .map(|(p, applicability)| Fix {
                    message: p.message,
                    applicability,
                    producer: p.producer,
                    edits: p.edits,
                })
                .collect();
            Shown::of(d.of, fixes)
        })
        .collect()
}

/// Whether the machine-applicable fixes of `shown` that can be applied together bring, all at
/// once, no error that none of them brings alone. A fix that overlaps one before it is left out,
/// as a tool that applies them must leave it.
fn hold_together(shown: &[Kept], answers: &mut Answers) -> bool {
    let mut together: Vec<Edit> = Vec::new();
    let mut members: Vec<(Own, &Proposal)> = Vec::new();
    let mut sets = 0;
    for Kept { own, fixes, .. } in shown {
        for (p, a) in fixes {
            if *a != Applicability::MachineApplicable {
                continue;
            }
            if p.edits.iter().all(|e| together.contains(e)) {
                members.push((*own, p));
            } else if fits(&together, &p.edits) {
                together.extend(p.edits.iter().cloned());
                members.push((*own, p));
                sets += 1;
            }
        }
    }
    if sets < 2 {
        return true;
    }
    answers.of(&together, true).is_ok_and(|a| {
        members
            .iter()
            .all(|(own, p)| ruling(p, *own, a) == Ruling::Holds)
    })
}

/// Whether `more` can be applied with `edits`: no two replace a byte twice, or write at one
/// point, where nothing says which comes first.
pub(crate) fn fits(edits: &[Edit], more: &[Edit]) -> bool {
    edits.iter().all(|a| {
        more.iter().all(|b| {
            let (a, b) = (a.span, b.span);
            let apart = a.end <= b.start || b.end <= a.start;
            apart && (a.start, a.end) != (b.start, b.end)
        })
    })
}

/// The module `src` holds, or the first error its parser finds, as a user sees it.
pub fn parsed(src: &str) -> Result<ModuleFile, Box<Shown>> {
    parse_module(src).map_err(|d| Box::new(refused(src, [vec![d]], false).remove(0)))
}

/// The errors `found` that the parser reported in the bodies, structs or enums of `src`, a module
/// it otherwise reads, as a user sees them: `found` holds those of each function apart, and
/// those of the structs and enums together.
pub(crate) fn unparsed(src: &str, found: impl IntoIterator<Item = Vec<Diagnostic>>) -> Vec<Shown> {
    refused(src, found, true)
}

/// The parser's errors `found` in `src`; `reads` tells whether [`parse_module`] takes it.
fn refused(src: &str, found: impl IntoIterator<Item = Vec<Diagnostic>>, reads: bool) -> Vec<Shown> {
    by_item(src, found, Stage::Parser, |text| match parse_module(text) {
        Ok(module) => Some(
            parse_bodies(text, &module)
                .into_iter()
                .flat_map(|p| p.errors)
                .chain(
                    parse_structs(text, &module)
                        .into_iter()
                        .flat_map(|p| p.errors),
                )
                .chain(
                    parse_enums(text, &module)
                        .into_iter()
                        .flat_map(|p| p.errors),
                )
                .collect(),
        ),
        Err(_) if reads => None,
        Err(d) => Some(vec![d]),
    })
}

/// The errors `found` that [`verify_function_contracts`] reports of the functions of `src`, as a
/// user sees them.
pub(crate) fn contracts(src: &str, found: Vec<Diagnostic>) -> Vec<Shown> {
    by_item(src, [found], Stage::Declarations, |text| {
        let module = parse_module(text).ok()?;
        let functions = module.items.iter().filter_map(|i| match i {
            ItemDecl::Fn(f) => Some(f),
            ItemDecl::Unit(_)
            | ItemDecl::Struct(_)
            | ItemDecl::BitStruct(_)
            | ItemDecl::Enum(_)
            | ItemDecl::Trait(_)
            | ItemDecl::Example(_) => None,
        });
        Some(
            functions
                .filter_map(|f| verify_function_contracts(f).err())
                .collect(),
        )
    })
}

/// The errors of each list of `found`, as a user sees them: `again` gives those of the text of
/// the items they stand in, or nothing where it cannot be read. The module is split once, and only
/// where there is an error; all else is of one list alone, its readings (`MOST`) and the errors
/// known before a fix, since functions on one line or behind an open bracket share an item.
fn by_item(
    src: &str,
    found: impl IntoIterator<Item = Vec<Diagnostic>>,
    stage: Stage,
    again: impl Fn(&str) -> Option<Vec<Diagnostic>>,
) -> Vec<Shown> {
    let mut found = found.into_iter().filter(|of| !of.is_empty()).peekable();
    if found.peek().is_none() {
        return Vec::new();
    }
    let items = split_items(whole(src));
    found
        .flat_map(|of| in_items(src, &items, of, stage, &again))
        .collect()
}

/// The errors `found`, each of which is of one of `items`, or of some that stand together. An
/// item is read alone, so that a session, which holds each alone, says the same.
fn in_items(
    src: &str,
    items: &[ItemStart],
    found: Vec<Diagnostic>,
    stage: Stage,
    again: impl Fn(&str) -> Option<Vec<Diagnostic>>,
) -> Vec<Shown> {
    let mut parts: Vec<(Range<usize>, Vec<usize>)> = Vec::new();
    for (k, d) in found.iter().enumerate() {
        let part = items_of(items, src.len(), d);
        match parts.iter_mut().find(|(p, _)| *p == part) {
            Some((_, of)) => of.push(k),
            None => parts.push((part, vec![k])),
        }
    }
    let mut found: Vec<Option<Diagnostic>> = found.into_iter().map(Some).collect();
    let mut shown: Vec<(usize, Shown)> = Vec::new();
    for (part, of) in parts {
        let here: Vec<(Stage, Diagnostic)> = of
            .iter()
            .filter_map(|k| Some((stage, found[*k].take()?)))
            .collect();
        let mut seen: Seen<Reading> = Seen::default();
        let mut read = |edits: &[Edit], together: bool| {
            seen.read(edits, together, || {
                let edited = Edited::of(src, part.clone(), edits)?;
                let left = again(&edited.text)?;
                Some(Reading {
                    left: left.iter().map(|d| Left::of(d, stage)).collect(),
                    calls: false,
                    edited,
                })
            })
            .into()
        };
        shown.extend(of.into_iter().zip(gated(here, |_, _| None, &mut read)));
    }
    shown.sort_by_key(|(k, _)| *k);
    shown.into_iter().map(|(_, d)| d).collect()
}

/// The bytes of the items `d` and its fixes stand in, of a text of `len` bytes split at `items`.
/// What is written at the end of the item `d` stands in belongs to that item, and not to the next.
fn items_of(items: &[ItemStart], len: usize, d: &Diagnostic) -> Range<usize> {
    let holding = |at: usize| {
        let next = items.partition_point(|i| i.offset <= at);
        let end = items.get(next).map_or(len, |i| i.offset);
        // What stands before the first item is a part of its own.
        let start = next.checked_sub(1).map_or(0, |k| items[k].offset);
        start..end
    };
    let mut part = holding(d.primary.start);
    for e in d.proposals.iter().flat_map(|p| &p.edits) {
        for at in [e.span.start, e.span.end] {
            if !(part.start..=part.end).contains(&at) {
                let more = holding(at);
                part = part.start.min(more.start)..part.end.max(more.end);
            }
        }
    }
    part
}

/// The errors of the declarations of `module`, which `src` holds, as a user sees them:
/// `declared`, which [`structs::declare`] reported, and `verified`, which [`verify_module_with`]
/// did. The declarations are read together, since a struct's layout may be another's.
pub(crate) fn declarations(
    src: &str,
    module: &ModuleFile,
    declared: Vec<Diagnostic>,
    verified: Vec<Diagnostic>,
) -> (Vec<Shown>, Vec<Shown>) {
    let first = declared.len();
    let of_a_function = |d: &Diagnostic| {
        let borrows = |p: &Proposal| p.producer == Producer::BorrowFromOnly;
        d.proposals.iter().any(borrows)
    };
    // What the parser refuses in the structs and enums, which stays as it is.
    let unparsed = |text: &str, module: &ModuleFile| -> usize {
        let structs = parse_structs(text, module)
            .into_iter()
            .map(|p| p.errors.len());
        let enums = parse_enums(text, module)
            .into_iter()
            .map(|p| p.errors.len());
        structs.chain(enums).sum()
    };
    let mut before: Option<usize> = None;
    let mut seen: Seen<Reading> = Seen::default();
    let mut read = |edits: &[Edit], together: bool| {
        seen.read(edits, together, || {
            let edited = Edited::of(src, 0..src.len(), edits)?;
            let text = &edited.text;
            let read = parse_module(text).ok()?;
            if unparsed(text, &read) > *before.get_or_insert_with(|| unparsed(src, module)) {
                return None;
            }
            let (structs, mut left) = structs::declare(
                &read,
                &parse_structs(text, &read),
                &parse_enums(text, &read),
            );
            left.extend(
                verify_module_with(&read, &structs)
                    .err()
                    .unwrap_or_default(),
            );
            Some(Reading {
                left: left
                    .iter()
                    .map(|d| Left::of(d, Stage::Declarations))
                    .collect(),
                calls: false,
                edited,
            })
        })
        .into()
    };
    // A function's header is read alone, by the one entry a session has for it.
    let mut headers: Vec<Option<Shown>> = Vec::new();
    let mut found: Vec<(Stage, Diagnostic)> = Vec::new();
    for mut d in declared.into_iter().chain(verified) {
        let header = of_a_function(&d)
            .then(|| contracts(src, vec![d.clone()]).pop())
            .flatten();
        if header.is_some() {
            d.proposals.clear();
        }
        headers.push(header);
        found.push((Stage::Declarations, d));
    }
    let mut shown: Vec<Shown> = gated(found, |_, _| None, &mut read)
        .into_iter()
        .zip(headers)
        .map(|(d, header)| header.unwrap_or(d))
        .collect();
    let verified = shown.split_off(first);
    (shown, verified)
}

/// The readings of one item, one for each different set of edits: at most [`MOST`], and that of
/// every machine-applicable fix together.
pub(crate) struct Seen<R>(Vec<(Vec<Edit>, Option<Rc<R>>)>);

impl<R> Default for Seen<R> {
    fn default() -> Self {
        Seen(Vec::new())
    }
}

/// A reading [`Seen`] holds; none past the limit, and none inside where the text cannot be read.
pub(crate) struct Got<R>(pub(crate) Option<Option<Rc<R>>>);

impl<R> Seen<R> {
    /// The reading of the item with `edits` applied, which `read` gives where none was read yet;
    /// that of every fix together is read past the limit too.
    pub(crate) fn read(
        &mut self,
        edits: &[Edit],
        together: bool,
        read: impl FnOnce() -> Option<R>,
    ) -> Got<R> {
        if let Some((_, r)) = self.0.iter().find(|(e, _)| e == edits) {
            return Got(Some(r.clone()));
        }
        if self.0.len() >= MOST && !together {
            return Got(None);
        }
        let r = read().map(Rc::new);
        self.0.push((edits.to_vec(), r.clone()));
        Got(Some(r))
    }
}

impl From<Got<Reading>> for Read {
    fn from(got: Got<Reading>) -> Read {
        match got.0 {
            Some(Some(r)) => Read::Is(r),
            Some(None) => Read::Unread,
            None => Read::Over,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::incremental::Session;
    use crate::{check_program, check_program_without_proofs, check_source, check_source_listed};

    /// The error `code` at the first `place` of `src`, with a proposal of `producer` that
    /// writes `new` over the first `old`.
    fn by_hand(
        src: &str,
        (code, place): (&'static str, &str),
        producer: Producer,
        (old, new): (&str, &str),
    ) -> Diagnostic {
        let span = |text: &str| {
            let start = src.find(text).expect("the text");
            let end = start + text.len();
            Span {
                start,
                end,
                line: 1,
                col: 1,
            }
        };
        Diagnostic::error(code, span(place), "by hand").proposing(producer, "fix", span(old), new)
    }

    /// What is left of the one fix of the one diagnostic `shown`.
    fn left(mut shown: Vec<Shown>) -> Option<(Applicability, String)> {
        assert_eq!(shown.len(), 1);
        let fixes = shown.remove(0).fixes.clone();
        assert!(fixes.len() < 2);
        fixes
            .into_iter()
            .next()
            .map(|f| (f.applicability, f.message))
    }

    /// The parser stops at the first error of a module's declarations, so a fix of it may leave
    /// the next one, which it names.
    #[test]
    fn test_a_fix_of_a_declaration_leaves_the_next_error_of_it() {
        for (item, code, fix) in [
            (
                "pub async fn f<'a>(x: u8) -> u8 = x",
                "E0120",
                "remove the lifetime list; it leaves `E0121` to mend",
            ),
            (
                "pub async fn f(x: u8) -> u8 from 3",
                "E0121",
                "remove `async`; it leaves `E0104` to mend",
            ),
            ("pub async fn f(x: u8) -> u8 = x", "E0121", "remove `async`"),
        ] {
            let d = parsed(&format!("module m\n{item}\n")).expect_err(item);
            let fixes: Vec<&str> = d.fixes.iter().map(|f| f.message.as_str()).collect();
            assert_eq!((d.code, fixes), (code, vec![fix]), "{item}");
        }
    }

    /// The parser reports one error for some programs that hold more, so an error it leaves is
    /// the fix's own only where the fix wrote. One beside that is named.
    #[test]
    fn test_a_fix_of_the_parser_leaves_nothing_where_it_wrote() {
        let shown = Some((Applicability::MachineApplicable, "fix".into()));
        let leaves = |code: &str| {
            let message = format!("fix; it leaves `{code}` to mend");
            Some((Applicability::Suggestion, message))
        };
        for (body, own, edit, expected) in [
            // The parenthesis stays behind, which a mistake that was there before may do too.
            (
                "!(a and b)",
                ("E0124", "!"),
                ("!(", "not "),
                &leaves("E0111"),
            ),
            (
                "!(a and b))",
                ("E0124", "!"),
                ("!", "not "),
                &leaves("E0111"),
            ),
            ("!(a and b)", ("E0124", "!"), ("!", "not "), &shown),
            // Its own error stays: the middle is not split.
            (
                "x > (y + z) < x",
                ("E0113", "<"),
                ("(y + z)", "(y + z and y + z)"),
                &None,
            ),
            // An error it wrote, of another code.
            ("!(a and b)", ("E0124", "!"), ("!", "a or +"), &None),
            // An error it wrote that the parser would stop at.
            (
                "!(a and b)",
                ("E0124", "!"),
                ("!", "x < y < z and not "),
                &None,
            ),
            // What the parser stopped before, whatever it is, and the same on a line the fix did
            // not write on.
            (
                "x < if a { y } else { z } < x",
                ("E0115", "if"),
                ("if a { y } else { z }", "(if a { y } else { z })"),
                &leaves("E0113"),
            ),
            (
                "!(a and (+))",
                ("E0124", "!"),
                ("!", "not "),
                &leaves("E0110"),
            ),
            ("!(a and\n  x < (+))", ("E0124", "!"), ("!", "not "), &shown),
        ] {
            let src = format!(
                "module m\npub fn f(a: bool, b: bool, x: i64, y: i64, z: i64) -> bool = {body}\n"
            );
            let d = by_hand(&src, own, Producer::WriteWordOperator, edit);
            assert_eq!(
                left(unparsed(&src, [vec![d]])),
                *expected,
                "{edit:?} in {body}"
            );
        }
    }

    /// Two fixes of one error that fail for one reason: the message says it once, and each
    /// reason where they differ.
    #[test]
    fn test_a_reason_two_fixes_share_is_said_once() {
        let src = "module m\npub fn f(a: bool, b: bool) -> bool = !(a and b)\n";
        let said = |second: &str| {
            let writes =
                |new: &str| by_hand(src, ("E0124", "!"), Producer::WriteWordOperator, ("!", new));
            let mut d = writes("a or +");
            d.proposals.append(&mut writes(second).proposals);
            let shown = unparsed(src, [vec![d]]);
            assert_eq!((shown.len(), shown[0].fixes.len()), (1, 0));
            shown[0].message.clone()
        };
        let refused = "; its fix is not shown, since the program would still be refused there";
        let unread = "; its fix is not shown, since it leaves a text this check cannot read";
        assert_eq!(said("b or +"), format!("by hand{refused}"));
        assert_eq!(said("a\nfoo "), format!("by hand{refused}{unread}"));
    }

    /// Fixes that share a reading share what it makes of its errors: worked out again for each, a
    /// long line of errors would cost the cube of its length.
    #[test]
    fn test_what_a_reading_leaves_is_worked_out_once() {
        let src = "aaaaaaaa b";
        let errors = |n: usize| {
            let one = |k: usize| {
                let span = Span {
                    start: k,
                    end: k + 1,
                    line: 1,
                    col: 1,
                };
                let d = Diagnostic::error("E0230", span, "by hand");
                let d = d.proposing(Producer::RemoveArm, "fix", span, "");
                (Stage::Types, d)
            };
            (0..n).map(one).collect::<Vec<_>>()
        };
        // The first `shared` letters are read as one, as fixes that take something away are.
        for (n, shared, worked_out) in [(8, 8, 1), (8, 7, 3), (2, 0, 3), (1, 1, 1)] {
            let found = errors(n);
            let known: List<_> = found.iter().map(|(_, d)| (d.code, d.primary)).collect();
            let mut seen: Seen<Reading> = Seen::default();
            let away = found[..shared].iter().flat_map(|(_, d)| &d.proposals);
            let away: Vec<Edit> = away.flat_map(|p| p.edits.iter().cloned()).collect();
            let mut read = |edits: &[Edit], together: bool| {
                let all = edits.iter().all(|e| away.contains(e));
                let edits = if all { &away } else { edits };
                seen.read(edits, together, || {
                    let edited = Edited::of(src, 0..src.len(), edits)?;
                    let (left, calls) = (List::new(), false);
                    Some(Reading {
                        edited,
                        left,
                        calls,
                    })
                })
                .into()
            };
            let mut answers = Answers {
                known: &known,
                read: &mut read,
                given: Vec::new(),
            };
            let shown = gated_by(found, |_, _| None, &mut answers);
            assert_eq!(
                answers.given.len(),
                worked_out,
                "{n} errors, {shared} read as one"
            );
            assert!(shown.iter().all(|d| d.fixes.len() == 1));
        }
    }

    /// An item is read alone: an error of another says nothing of it, and an edit that reaches
    /// into another has both read.
    #[test]
    fn test_a_fix_is_read_in_its_own_items() {
        let src = "module m\npub fn f(a: bool) -> bool = !a\npub fn g(a: u8) -> u8 = a +\npub fn h() -> u8 = 1\n";
        let shown = Some((Applicability::MachineApplicable, "fix".into()));
        let word = Producer::WriteWordOperator;
        let alone = by_hand(src, ("E0124", "!"), word, ("!", "not "));
        assert_eq!(left(unparsed(src, [vec![alone]])), shown);
        let both = by_hand(
            src,
            ("E0124", "!"),
            word,
            ("!a\npub fn g(a: u8)", "a\npub fn g(a: )"),
        );
        assert_eq!(left(unparsed(src, [vec![both]])), None);
        let src = "module m\npub fn f(a: bool) -> bool = !a\npub fn g(a: u8) -> u8 = a\n";
        let both = by_hand(
            src,
            ("E0124", "!"),
            word,
            ("!a\npub fn g(a: u8)", "a\npub fn g(a: i8)"),
        );
        assert_eq!(left(unparsed(src, [vec![both]])), shown);
        // The text after the edit is no module.
        let broken = by_hand(src, ("E0124", "!"), word, ("!a\n", "a\n}\n"));
        assert_eq!(left(unparsed(src, [vec![broken]])), None);
    }

    /// The errors of one function are asked by themselves, whatever stands in its item: functions
    /// that share one, behind an open bracket, indented or on one line, share neither the limit
    /// of its readings nor the errors known before a fix.
    #[test]
    fn test_the_fixes_of_a_function_are_asked_without_those_of_another() {
        let function = |k: usize, body: &str| format!("pub fn f{k}(a: bool) -> bool {body}");
        let not = |k: usize| function(k, "{\n!a\n}\n");
        // Past the readings of one item.
        let many = |line: &dyn Fn(usize) -> String| (1..=MOST + 4).map(line).collect::<String>();
        let open = |bracket: &str| function(0, &format!("{{\n{bracket}a\n}}\n"));
        for (what, body, fixes, own) in [
            (
                "open parenthesis",
                open("(") + &many(&not),
                MOST + 4,
                "write `not`",
            ),
            (
                "open bracket",
                open("[") + &many(&not),
                MOST + 4,
                "write `not`",
            ),
            (
                "indented",
                many(&|k| format!("  {}", not(k))),
                MOST + 4,
                "write `not`",
            ),
            (
                "one line",
                function(0, "{ !a } ") + &function(1, "{ !a }\n"),
                2,
                "write `not`; it leaves `E0124` to mend",
            ),
        ] {
            let src = format!("module m\n{body}");
            let found = check_program(&src).err().unwrap_or_default();
            let shown: Vec<&str> = (found.iter().flat_map(|d| &d.fixes))
                .map(|f| f.message.as_str())
                .collect();
            assert_eq!(shown, vec![own; fixes], "{what}");
        }
    }

    #[test]
    fn test_a_fix_of_a_declaration_is_read_with_every_declaration() {
        let src = "module m\npub struct P {\n  a: Q\n}\npub struct R {\n  a: Lihgt\n}\n";
        let module = parse_module(src).expect("a module");
        let fix = |new: &str| {
            let d = by_hand(
                src,
                ("E0116", "Lihgt"),
                Producer::BindFieldToNothing,
                ("Lihgt", new),
            );
            let other = by_hand(
                src,
                ("E0116", "Q"),
                Producer::BindFieldToNothing,
                ("Q", "u8"),
            );
            let (mut declared, verified) = declarations(src, &module, vec![other, d], Vec::new());
            assert!(verified.is_empty());
            left(declared.split_off(1))
        };
        assert_eq!(
            fix("u8"),
            Some((Applicability::MachineApplicable, "fix".into()))
        );
        assert_eq!(fix("Lihg"), None);
        assert_eq!(fix("u8 u8"), None);
        assert_eq!(fix("u8\n}\n}"), None);
        let own = "fix; it leaves `E0225` to mend".into();
        assert_eq!(fix("R"), Some((Applicability::Suggestion, own)));
    }

    #[test]
    fn test_a_fix_of_a_header_is_read_in_its_function() {
        let src = "module m\npub fn f(a: []u8, own b: []u8) -> []u8 from c\n";
        let fix = |new: &str| {
            let own = ("E0311", "from c");
            let d = by_hand(src, own, Producer::BorrowFromOnly, ("from c", new));
            left(contracts(src, vec![d]))
        };
        assert_eq!(
            fix("from a"),
            Some((Applicability::Suggestion, "fix".into()))
        );
        assert_eq!(fix("from b"), None);
        assert_eq!(fix("from"), None);
    }

    /// A loop's `invariant` holds at every pass, and a `guard` before the loop says nothing of a
    /// variable the loop changes, so none is offered, and the diagnostic says why.
    #[test]
    fn test_no_guard_is_offered_for_an_invariant_of_what_a_loop_changes() {
        let src = "module m\npub fn g(i: u8) -> bool\n  requires i < 5\n= i < 9\npub fn f(n: u8) -> u8 {\n  var i: u8 = n\n  while i > 0\n    invariant g(i)\n  {\n    i -= 1\n  }\n  i\n}\n";
        let found = check_program(src).err().unwrap_or_default();
        let call = found.iter().find(|d| d.code == "E0504").expect("the call");
        let why = "; a `guard` that states it leaves this error, so none is offered";
        assert!(call.message.ends_with(why), "{}", call.message);
        assert!(call.fixes.is_empty());
    }

    /// Every way to a module's diagnostics gives the ones the gate let through: a proposal the
    /// checks make today that is wrong, or that leaves an error, for each reading of the gate.
    #[test]
    fn test_every_entry_point_asks_the_gate() {
        type Entry = fn(&str) -> Vec<Shown>;
        let entries: [(&str, Entry); 6] = [
            ("check_source", |s| {
                check_source(s).err().unwrap_or_default()
            }),
            ("check_source_listed", |s| {
                check_source_listed(s).verdict.err().unwrap_or_default()
            }),
            ("check_program", |s| {
                check_program(s).err().unwrap_or_default()
            }),
            ("Session::new", |s| Session::new(s).diagnostics().to_vec()),
            ("Session::update", |s| {
                let mut session = Session::new("module m\npub fn f(a: u8) -> u8 = a\n");
                session.update(s);
                session.diagnostics().to_vec()
            }),
            ("check_program_without_proofs", |s| {
                check_program_without_proofs(s).err().unwrap_or_default()
            }),
        ];
        for (src, code, told, fix) in [
            (
                "pub fn f(flags: bool) -> u8 = flasg\n",
                "E0201",
                "",
                Some("write `flags`; it leaves `E0203` to mend"),
            ),
            (
                "pub struct Light {\n  a: Lihgt\n}\n",
                "E0116",
                "",
                Some("write `Light`; it leaves `E0225` to mend"),
            ),
            (
                "pub fn f(a: u8, b: u8) -> u8[0..10] = a & b\n",
                "E0502",
                crate::asked::BIND_IT,
                None,
            ),
        ] {
            let src = format!("module m\n{src}");
            for (name, entry) in &entries {
                if code == "E0502" && *name == "check_program_without_proofs" {
                    continue;
                }
                let found = entry(&src);
                assert_eq!(found.len(), 1, "{name}: {src}");
                assert_eq!(found[0].code, code, "{name}: {src}");
                assert!(
                    found[0].message.ends_with(told),
                    "{name}: {}",
                    found[0].message
                );
                let message = found[0].fixes.first().map(|f| f.message.as_str());
                assert_eq!(message, fix, "{name}: {src}");
            }
        }
    }
}
