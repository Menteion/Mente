//! Tier 1 asked about the guards it offers (`spec/diagnostics.md`, item 4).
//!
//! A guard is right where the function is proven behind it, and only Tier 1 can say so. Running
//! it once for each guard would cost a pass for each error, so every guard that can stand beside
//! the others is written at once, and the function is proven once behind them all.

use std::collections::HashMap;

use mente_syntax::diagnostics::{Diagnostic, Edit};
use mente_syntax::producer::Producer;
use mente_syntax::Span;

use super::{Again, Edition, Prover};
use crate::gate::{fits, Left, Ruling, Stage, Told, Why};
use crate::tier1;

/// The steps a function's guards may always take, however few its first pass took: a millisecond
/// or so.
const FLOOR: u64 = 500_000;

/// A guard: its diagnostic's place among the function's, and its own among the diagnostic's
/// proposals.
type Place = (usize, usize);

/// What Tier 1 says of each guard `told` proposes, the diagnostics of `report`, the first pass,
/// with every other fix.
pub(super) fn prove(
    again: &mut Again,
    prover: Prover,
    report: &tier1::Report,
    told: &mut [Diagnostic],
) -> HashMap<Place, Ruling> {
    let mut groups: Vec<Vec<(Place, Vec<Edit>)>> = Vec::new();
    for (k, d) in told.iter().enumerate() {
        for (n, p) in d.proposals.iter().enumerate() {
            if p.producer != Producer::InsertGuard {
                continue;
            }
            let guard = ((k, n), p.edits.clone());
            let beside = |g: &Vec<(Place, Vec<Edit>)>| g.iter().all(|(_, e)| stand(e, &p.edits));
            match groups.iter_mut().find(|g| beside(g)) {
                Some(group) => group.push(guard),
                None => groups.push(vec![guard]),
            }
        }
    }
    let mut ruled: HashMap<Place, Ruling> = HashMap::new();
    let mut spent = 0;
    for mut group in groups {
        // A guard not shown is no part of the function the others leave, so those are proven
        // again without it, until every one of them is shown.
        loop {
            if spent > (2 * report.first).max(FLOOR) {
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
        for (at, edits) in &group {
            let holds = ruled.get(at) == Some(&Ruling::Holds);
            if holds && group.iter().any(|(_, other)| other != edits) {
                told[at.0].proposals[at.1].message.push_str(TOGETHER);
            }
        }
    }
    ruled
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
    group: Vec<(Place, Vec<Edit>)>,
    ruled: &mut HashMap<Place, Ruling>,
) -> (Vec<(Place, Vec<Edit>)>, u64) {
    // The names and the types first: a guard whose condition has none is no part of a proof.
    let mut edition = match again.read(&union(&group), false).0 {
        Some(Some(e)) => e,
        Some(None) => return all(&group, Why::Unread, ruled),
        None => return all(&group, Why::Guard(NOT_PROVEN), ruled),
    };
    let mut fine = Vec::new();
    let told = edition.reading.edited.told(&edition.reading.left, &[]);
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
    let known: Vec<(&'static str, Span)> = before.map(|d| (d.code, d.primary)).collect();
    let told = edition.reading.edited.told(&left, &known);
    for (at, edits) in &fine {
        let fails = if repeats(again, &report.diagnostics[at.0]) {
            BIND_IT
        } else {
            NOT_ENOUGH
        };
        let ruling = ruling(*at, edits, &fine, report, &edition, &told);
        ruled.insert(*at, ruling.unwrap_or(Ruling::Fails(Why::Guard(fails))));
    }
    (fine, steps)
}

/// Writes that no guard of `group`, which no proof was run for, is shown, and `why`.
fn all(
    group: &[(Place, Vec<Edit>)],
    why: Why,
    ruled: &mut HashMap<Place, Ruling>,
) -> (Vec<(Place, Vec<Edit>)>, u64) {
    ruled.extend(group.iter().map(|(at, _)| (*at, Ruling::Fails(why))));
    (Vec::new(), 0)
}

/// The errors Tier 1 leaves in `edition`, and the steps it took.
fn proof(again: &Again, prover: Prover, edition: &Edition) -> (Vec<Left>, u64) {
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

/// What `told`, the errors behind every guard of `group`, says of the one at `at`, of `edits`;
/// none where the error it is for stays.
fn ruling(
    at: Place,
    edits: &[Edit],
    group: &[(Place, Vec<Edit>)],
    report: &tier1::Report,
    edition: &Edition,
    told: &[Told],
) -> Option<Ruling> {
    let edited = &edition.reading.edited;
    let own = &report.diagnostics[at.0];
    // One place may have the same error more than once, some with a guard here and some without.
    let stood = edited.standing(own.primary);
    let stay = told
        .iter()
        .filter(|t| t.left.code == own.code && stood.holds(t.left.at));
    let unguarded = report.diagnostics.iter().enumerate().filter(|(k, d)| {
        let same = d.code == own.code && d.primary == own.primary;
        same && !group.iter().any(|((g, _), _)| g == k)
    });
    let again = |t: &Told| t.left.code == own.code && t.is_of(edits);
    if stay.count() > unguarded.count() || told.iter().any(again) {
        return None;
    }
    let others = |t: &Told| {
        let mut guards = group.iter().filter(|(_, e)| e != edits);
        guards.any(|(_, e)| t.is_of(e))
    };
    let mut brought = told.iter().filter(|t| !t.known && !others(t));
    Some(
        brought
            .next()
            .map_or(Ruling::Holds, |t| Ruling::Leaves(t.left.code)),
    )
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
fn union(group: &[(Place, Vec<Edit>)]) -> Vec<Edit> {
    let mut all: Vec<Edit> = Vec::new();
    for e in group.iter().flat_map(|(_, e)| e) {
        if !all.contains(e) {
            all.push(e.clone());
        }
    }
    all
}
