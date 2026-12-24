//! Tier 1 asked about the guards it offers (`spec/diagnostics.md`, item 4).
//!
//! A guard is right where the function is proven behind it, and only Tier 1 can say so. Running
//! it once for each guard would cost a pass for each error, so every guard that can stand beside
//! the others is written at once, and the function is proven once behind them all.

use std::collections::{HashMap, HashSet};

use mente_syntax::diagnostics::{Diagnostic, Edit};
use mente_syntax::producer::Producer;
use mente_syntax::Span;

use super::{Again, Edition, Prover};
use crate::gate::work::List;
use crate::gate::{fits, Edited, Left, Ruling, Stage, Told, Why};
use crate::tier1;

/// The steps a function's guards may always take, however few its first pass took: a millisecond
/// or so.
const FLOOR: u64 = 500_000;

/// A guard: its diagnostic's place among the function's, and its own among the diagnostic's
/// proposals.
type Place = (usize, usize);

/// Guards written at once, each with its edits.
type Group = List<(Place, Vec<Edit>)>;

/// What Tier 1 says of each guard `told` proposes, the diagnostics of `report`, the first pass,
/// with every other fix.
pub(super) fn prove(
    again: &mut Again,
    prover: Prover,
    report: &tier1::Report,
    told: &mut [Diagnostic],
) -> HashMap<Place, Ruling> {
    let mut groups: Vec<Group> = Vec::new();
    for (k, d) in told.iter().enumerate() {
        for (n, p) in d.proposals.iter().enumerate() {
            if p.producer != Producer::InsertGuard {
                continue;
            }
            let guard = ((k, n), p.edits.clone());
            let beside = |g: &Group| g.iter().all(|(_, e)| stand(e, &p.edits));
            match groups.iter_mut().find(|g| beside(g)) {
                Some(group) => group.push(guard),
                None => groups.push(Group::from_iter([guard])),
            }
        }
    }
    let mut ruled: HashMap<Place, Ruling> = HashMap::new();
    let mut spent = 0;
    for mut group in groups {
        // A guard not shown is no part of the function the others leave, so those are proven
        // again without it, until every one of them is shown.
        loop {
            if spends_too_much(spent, report.first) {
                all(&group, Why::Guard(NOT_PROVEN), &mut ruled);
                break;
            }
            let (proven, steps) = behind(again, prover, report, group, &mut ruled);
            spent += steps;
            let before = proven.len();
            group = proven;
            group.retain(|(at, _)| match ruled.get(at) {
                Some(Ruling::Fails(_)) => false,
                Some(Ruling::Holds | Ruling::Leaves(_) | Ruling::Over) | None => true,
            });
            if group.len() == before {
                break;
            }
        }
        for (at, edits) in group.iter() {
            let holds = ruled.get(at) == Some(&Ruling::Holds);
            if holds && group.iter().any(|(_, other)| other != edits) {
                told[at.0].proposals[at.1].message.push_str(TOGETHER);
            }
        }
    }
    ruled
}

/// Whether proofs that took `spent` steps are the last run of a function whose first proof took
/// `first`.
fn spends_too_much(spent: u64, first: u64) -> bool {
    spent > (2 * first).max(FLOOR)
}

/// What a diagnostic says where its guard leaves it standing.
const NOT_ENOUGH: &str = "; a `guard` that states it leaves this error, so none is offered";

/// What it says where the guard computes again a value whose bound fails: Tier 1 may follow the
/// two as two values, and a guard then says nothing of the one that lands.
pub(crate) const BIND_IT: &str = "; a `guard` that repeats it does not prove it, so none is offered: bind its value to a `val`, and `guard` that";

/// Whether `d` is of a value written as more than one word, so of no binding and no literal.
fn repeats(again: &Again, d: &Diagnostic) -> bool {
    let value = again.src.get(d.primary.start..d.primary.end).unwrap_or("");
    d.code == "E0502" && value.contains(|c: char| !c.is_alphanumeric() && c != '_')
}

/// What a diagnostic says where nothing proved its guard.
const NOT_PROVEN: &str = "; the `guard` for it is not checked, one of too many in this function, so mend the others first";

/// What a guard proven beside others says.
const TOGETHER: &str = "; proven with the other guards offered in this function";

/// Writes into `ruled` what Tier 1 says of each guard of `group`, all written at once, and gives
/// those that were in the proof, and the steps it took.
fn behind(
    again: &mut Again,
    prover: Prover,
    report: &tier1::Report,
    group: Group,
    ruled: &mut HashMap<Place, Ruling>,
) -> (Group, u64) {
    // The names and the types first: a guard whose condition has none is no part of a proof.
    let mut edition = match again.read(&union(&group), false).0 {
        Some(Some(e)) => e,
        Some(None) => return all(&group, Why::Unread, ruled),
        None => return all(&group, Why::Guard(NOT_PROVEN), ruled),
    };
    let mut fine = Group::new();
    let told = edition
        .reading
        .edited
        .told(&edition.reading.left, &List::new());
    for (at, edits) in group {
        match told.iter().find(|t| t.is_of(&edits)) {
            Some(t) => {
                ruled.insert(at, Ruling::Leaves(t.left.code));
            }
            None => fine.push((at, edits)),
        }
    }
    if fine.is_empty() {
        return (fine, 0);
    }
    if !edition.reading.left.is_empty() {
        edition = match again.read(&union(&fine), false).0 {
            Some(Some(e)) if e.reading.left.is_empty() => e,
            Some(_) => return all(&fine, Why::Refused, ruled),
            None => return all(&fine, Why::Guard(NOT_PROVEN), ruled),
        };
    }
    let (left, steps) = proof(again, prover, &edition);
    let before = report.diagnostics.iter();
    let known: List<(&'static str, Span)> = before.map(|d| (d.code, d.primary)).collect();
    let proven = Proven::of(&edition.reading.edited, &left, &known, &fine);
    for (at, edits) in fine.iter() {
        let own = &report.diagnostics[at.0];
        let fails = if repeats(again, own) {
            BIND_IT
        } else {
            NOT_ENOUGH
        };
        let ruling = proven.ruling((own.code, own.primary), edits);
        ruled.insert(*at, ruling.unwrap_or(Ruling::Fails(Why::Guard(fails))));
    }
    (fine, steps)
}

/// Writes that no guard of `group`, which no proof was run for, is shown, and `why`.
fn all(group: &Group, why: Why, ruled: &mut HashMap<Place, Ruling>) -> (Group, u64) {
    ruled.extend(group.iter().map(|(at, _)| (*at, Ruling::Fails(why))));
    (Group::new(), 0)
}

/// The errors Tier 1 leaves in `edition`, and the steps it took.
fn proof(again: &Again, prover: Prover, edition: &Edition) -> (List<Left>, u64) {
    let function = tier1::Function {
        syntax: &edition.syntax,
        resolution: &edition.resolution,
        typing: &edition.typing,
        routing: prover.routing,
        structs: again.module.structs,
    };
    let text = &edition.reading.edited.text;
    let (found, steps) = tier1::left(&function, prover.callees, text);
    let left = found.iter().map(|d| Left::of(d, Stage::Proof)).collect();
    (left, steps)
}

/// What one proof says of every guard it was run behind, worked out once: each guard then asks
/// only of its own error and its own edits.
struct Proven<'a> {
    edited: &'a Edited,
    /// The errors left, each with what the guards that wrote its place write, every one once.
    told: List<(Told, List<&'a [Edit]>)>,
    /// The errors of the first pass that no guard in the proof is for.
    unguarded: List<(&'static str, Span)>,
}

impl<'a> Proven<'a> {
    /// Of the errors `left` behind every guard of `group`, where `known` are those of the first
    /// pass.
    fn of(
        edited: &'a Edited,
        left: &List<Left>,
        known: &List<(&'static str, Span)>,
        group: &'a Group,
    ) -> Proven<'a> {
        let mut written: List<&[Edit]> = List::new();
        for (_, edits) in group.iter() {
            if !written.iter().any(|w| *w == edits.as_slice()) {
                written.push(edits);
            }
        }
        let guarded: HashSet<usize> = group.iter().map(|((k, _), _)| *k).collect();
        let unguarded = known.iter().enumerate();
        let unguarded = unguarded.filter(|(k, _)| !guarded.contains(k));
        let writers = |t: &Told| written.iter().copied().filter(|e| t.is_of(e)).collect();
        let told = edited.told(left, known).into_iter();
        Proven {
            edited,
            told: told
                .map(|t| {
                    let by = writers(&t);
                    (t, by)
                })
                .collect(),
            unguarded: unguarded.map(|(_, e)| *e).collect(),
        }
    }

    /// What the proof says of the guard of `edits` for the error `own`; none where that stays.
    fn ruling(&self, own: (&'static str, Span), edits: &[Edit]) -> Option<Ruling> {
        // One place may have the same error more than once, some with a guard here and some
        // without.
        let stood = self.edited.standing(own.1);
        let told = self.told.iter();
        let stay = told.filter(|(t, _)| t.left.code == own.0 && stood.holds(t.left.at));
        let unguarded = self.unguarded.iter().filter(|e| **e == own);
        let again = |(t, _): &(Told, _)| t.left.code == own.0 && t.is_of(edits);
        if stay.count() > unguarded.count() || self.told.iter().any(again) {
            return None;
        }
        let others = |by: &List<&[Edit]>| by.iter().any(|e| *e != edits);
        let mut brought = self.told.iter().filter(|(t, by)| !t.known && !others(by));
        Some(
            brought
                .next()
                .map_or(Ruling::Holds, |(t, _)| Ruling::Leaves(t.left.code)),
        )
    }
}

/// Whether the guards of `a` and of `b` can both be written: they are one guard, which [`union`]
/// writes once, or they can be applied together, or each is a line of its own at one point. A
/// guard that opens a block writes its end too, and no line of a guard is written where a block
/// opens, so one tells of both.
fn stand(a: &[Edit], b: &[Edit]) -> bool {
    let line = a.len() == 1;
    // A line only inserts, and never inside what the guard of a body replaces: its `=`.
    debug_assert!(
        !line || fits(a, b) || a[0].span == b[0].span,
        "a guard's line lies inside another guard: {a:?}, {b:?}"
    );
    a == b || fits(a, b) || line
}

/// The edits of every guard of `group`, each written once: two errors may have one guard, and a
/// block opened twice is no block.
fn union(group: &Group) -> Vec<Edit> {
    let mut all: Vec<Edit> = Vec::new();
    for e in group.iter().flat_map(|(_, e)| e) {
        if !all.contains(e) {
            all.push(e.clone());
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_the_last_proof_is_the_one_past_twice_the_first() {
        for (first, most) in [(0, FLOOR), (1, FLOOR), (FLOOR, 2 * FLOOR)] {
            assert!(!spends_too_much(0, first));
            assert!(!spends_too_much(most, first), "{first}");
            assert!(spends_too_much(most + 1, first), "{first}");
        }
    }
}
