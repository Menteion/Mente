//! Tier 1 asked about the guards it offers (`spec/diagnostics.md`, item 4).
//!
//! A guard is right where the function is proven behind it, and only Tier 1 can say so. Running
//! it once for each guard would cost a pass for each error, so every guard that can stand beside
//! the others is written at once, and the function is proven once behind them all.

use std::collections::HashMap;

use mente_syntax::diagnostics::{Diagnostic, Edit};
use mente_syntax::producer::Producer;

use super::{Again, Edition, Prover};
use crate::gate::{Left, Ruling, Stage};
use crate::tier1;

/// The steps a function's guards may always take, however few its first pass took: a millisecond
/// or so.
const FLOOR: u64 = 500_000;

/// A guard: its diagnostic's place among the function's, and its own among the diagnostic's
/// proposals.
type Place = (usize, usize);

/// What Tier 1 says of each guard `told` proposes, the diagnostics of `report`, the first pass,
/// with every other fix. A guard that is not shown has the reason in its diagnostic's message,
/// since an obligation that fails comes with a guard or with the reason there is none.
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
    let mut ruled: Vec<(Place, Ruling, bool)> = Vec::new();
    let mut spent = 0;
    for group in groups {
        if spent > (2 * report.first).max(FLOOR) {
            ruled.extend(group.iter().map(|(at, _)| (*at, Ruling::Over, false)));
            continue;
        }
        spent += behind(again, prover, report, group, &mut ruled);
    }
    let mut rulings = HashMap::new();
    for (at, ruling, together) in ruled {
        let d = &mut told[at.0];
        let ruling = match ruling {
            Ruling::Holds => {
                if together {
                    d.proposals[at.1].message.push_str(TOGETHER);
                }
                ruling
            }
            Ruling::Leaves(_) => ruling,
            // The reason is told here, so the gate is only to leave the fix out.
            Ruling::Fails => {
                d.message.push_str(if repeats(again, d) {
                    BIND_IT
                } else {
                    NOT_ENOUGH
                });
                Ruling::Fails
            }
            Ruling::Over => {
                d.message.push_str(NOT_PROVEN);
                Ruling::Fails
            }
        };
        rulings.insert(at, ruling);
    }
    rulings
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
const NOT_PROVEN: &str =
    "; the `guard` for it is not checked, one of too many in this function, so mend the others first";

/// What a guard proven beside others says.
const TOGETHER: &str = "; proven with the other guards offered in this function";

/// Writes into `ruled` what Tier 1 says of each guard of `group`, all written at once, and whether
/// another stands beside it, and gives the steps it took.
fn behind(
    again: &mut Again,
    prover: Prover,
    report: &tier1::Report,
    group: Vec<(Place, Vec<Edit>)>,
    ruled: &mut Vec<(Place, Ruling, bool)>,
) -> u64 {
    // The names and the types first: a guard whose condition has none is no part of a proof.
    let mut edition = match again.read(&union(&group), false).0 {
        Some(Some(e)) => e,
        Some(None) => return all(&group, Ruling::Fails, ruled),
        None => return all(&group, Ruling::Over, ruled),
    };
    let mut fine = Vec::new();
    for (at, edits) in group {
        let reading = &edition.reading;
        let mut left = reading.left.iter();
        match left.find(|l| reading.edited.wrote(&edits, l.at)) {
            Some(l) => ruled.push((at, Ruling::Leaves(l.code), false)),
            None => fine.push((at, edits)),
        }
    }
    if fine.is_empty() {
        return 0;
    }
    if !edition.reading.left.is_empty() {
        edition = match again.read(&union(&fine), false).0 {
            Some(Some(e)) if e.reading.left.is_empty() => e,
            Some(_) => return all(&fine, Ruling::Fails, ruled),
            None => return all(&fine, Ruling::Over, ruled),
        };
    }
    let (left, steps) = proof(again, prover, &edition);
    let several = fine.iter().any(|(_, e)| *e != fine[0].1);
    ruled.extend(fine.iter().map(|(at, edits)| {
        let ruling = ruling(*at, edits, &fine, report, &edition, &left);
        (*at, ruling, several)
    }));
    steps
}

/// Writes `ruling` for every guard of `group`, which no proof was run for.
fn all(
    group: &[(Place, Vec<Edit>)],
    ruling: Ruling,
    ruled: &mut Vec<(Place, Ruling, bool)>,
) -> u64 {
    ruled.extend(group.iter().map(|(at, _)| (*at, ruling, false)));
    0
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

/// What `left`, the errors behind every guard of `group`, says of the one at `at`, of `edits`.
fn ruling(
    at: Place,
    edits: &[Edit],
    group: &[(Place, Vec<Edit>)],
    report: &tier1::Report,
    edition: &Edition,
    left: &[Left],
) -> Ruling {
    let edited = &edition.reading.edited;
    let own = &report.diagnostics[at.0];
    let place = edited.place(own.primary);
    // One place may have the same error more than once, some with a guard here and some without.
    let stay = left.iter().filter(|l| l.code == own.code && l.at == place);
    let unguarded = report.diagnostics.iter().enumerate().filter(|(k, d)| {
        let same = d.code == own.code && d.primary == own.primary;
        same && !group.iter().any(|((g, _), _)| g == k)
    });
    let again = |l: &Left| l.code == own.code && edited.wrote(edits, l.at);
    if stay.count() > unguarded.count() || left.iter().any(again) {
        return Ruling::Fails;
    }
    let others = |l: &Left| {
        let mut guards = group.iter().filter(|(_, e)| e != edits);
        guards.any(|(_, e)| edited.wrote(e, l.at))
    };
    let known = |l: &Left| {
        let mut before = report.diagnostics.iter();
        before.any(|d| d.code == l.code && edited.place(d.primary) == l.at)
    };
    left.iter()
        .find(|l| !known(l) && !others(l))
        .map_or(Ruling::Holds, |l| Ruling::Leaves(l.code))
}

/// Whether the guards of `a` and of `b` can both be written: they are the same, or neither
/// replaces what the other does, and where both write at one point each is a line of its own.
fn stand(a: &[Edit], b: &[Edit]) -> bool {
    let line = a.len() == 1 && b.len() == 1;
    a == b
        || a.iter().all(|x| {
            b.iter().all(|y| {
                let (x, y) = (x.span, y.span);
                let apart = x.end <= y.start || y.end <= x.start;
                let touch = (x.start, x.end) == (y.start, y.end);
                apart && (line || !touch)
            })
        })
}

/// The edits of every guard of `group`, each written once.
fn union(group: &[(Place, Vec<Edit>)]) -> Vec<Edit> {
    let mut all: Vec<Edit> = Vec::new();
    for e in group.iter().flat_map(|(_, e)| e) {
        if !all.contains(e) {
            all.push(e.clone());
        }
    }
    all
}
