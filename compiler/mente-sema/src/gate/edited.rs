//! A text with a fix's edits applied, and where each place of it went.

use std::ops::{Range, RangeInclusive};
use std::rc::Rc;

use mente_syntax::diagnostics::{apply_edits, Edit};
use mente_syntax::Span;

use super::work::List;
use super::{Left, Told};
use crate::text::line_start;

/// A part of a source with edits applied. Its places are counted from its own start.
pub(crate) struct Edited {
    pub(crate) text: String,
    /// Where the part starts in the source the edits were written for.
    start: usize,
    edits: List<Edit>,
}

/// Where a place of the source may stand in the edited text.
pub(crate) struct Standing {
    place: (usize, usize),
    /// Where its start and its end may stand; none for an empty place, which stands at one.
    ends: Option<(RangeInclusive<usize>, RangeInclusive<usize>)>,
}

impl Standing {
    pub(crate) fn holds(&self, left: (usize, usize)) -> bool {
        let within = self.ends.as_ref();
        left == self.place
            || within.is_some_and(|(s, e)| s.contains(&left.0) && e.contains(&left.1))
    }
}

impl Edited {
    /// The part `window` of `src` with `edits` applied; none where one lies outside it, or two
    /// overlap.
    pub(crate) fn of(src: &str, window: Range<usize>, edits: &[Edit]) -> Option<Edited> {
        let start = window.start;
        let within = edits
            .iter()
            .map(|e| {
                Some(Edit {
                    span: Span {
                        start: e.span.start.checked_sub(start)?,
                        end: e.span.end.checked_sub(start)?,
                        ..e.span
                    },
                    replacement: e.replacement.clone(),
                })
            })
            .collect::<Option<Vec<Edit>>>()?;
        let text = apply_edits(src.get(window)?, &within).ok()?;
        let mut edits = edits.to_vec();
        // The order `apply_edits` writes them in.
        edits.sort_by_key(|e| (e.span.start, e.span.end));
        let edits = edits.into_iter().collect();
        Some(Edited { text, start, edits })
    }

    /// Whether an edit replaces `at`, the whole of it.
    pub(crate) fn gone(&self, at: Span) -> bool {
        self.edits
            .iter()
            .any(|e| e.span.start <= at.start && at.end <= e.span.end)
    }

    /// Where `at` stands in the edited text. What an edit writes at a place stands before what
    /// starts there and after what ends there.
    pub(crate) fn place(&self, at: Span) -> (usize, usize) {
        let start = self.moved(at.start, |e| e.end <= at.start);
        let end = self.moved(at.end, |e| e.end <= at.end && e.start < at.end);
        // An empty place stands after what is written at it.
        (start, end.max(start))
    }

    /// Where what stood at `at` may stand now. What is written at an end of it may have become a
    /// part of it, or not: the reader says which. It reads each edit, so what asks of many places
    /// asks for this once.
    pub(crate) fn standing(&self, at: Span) -> Standing {
        let ends = |place: usize| {
            let before = self.moved(place, |e| e.end <= place && e.start < place);
            before..=self.moved(place, |e| e.end <= place)
        };
        Standing {
            place: self.place(at),
            ends: (at.start < at.end).then(|| (ends(at.start), ends(at.end))),
        }
    }

    /// Where byte `place` of the source stands after the edits `before` picks.
    fn moved(&self, place: usize, before: impl Fn(Span) -> bool) -> usize {
        let mut to = place.saturating_sub(self.start);
        for e in self.edits.iter().filter(|e| before(e.span)) {
            to = to + e.replacement.len() - (e.span.end - e.span.start);
        }
        to
    }

    /// Where what each edit wrote stands in the edited text, with the edit.
    pub(crate) fn written(&self) -> Vec<(&Edit, Range<usize>)> {
        // What the edits before it wrote, and what they cut.
        let (mut wrote, mut cut) = (0, self.start);
        self.edits
            .iter()
            .map(|e| {
                let start = e.span.start + wrote - cut;
                wrote += e.replacement.len();
                cut += e.span.end - e.span.start;
                (e, start..start + e.replacement.len())
            })
            .collect()
    }

    /// The bytes of the lines of the edited text that hold what the edits of `of` wrote, `place`
    /// and what stands between them.
    pub(crate) fn lines_of(&self, of: &[Edit], place: (usize, usize)) -> Range<usize> {
        let (mut start, mut end) = place;
        for (_, w) in self.written().iter().filter(|(e, _)| of.contains(e)) {
            (start, end) = (start.min(w.start), end.max(w.end));
        }
        let rest = self.text.get(end..).unwrap_or("");
        line_start(&self.text, start)..end + rest.find('\n').unwrap_or(rest.len()) + 1
    }

    /// The errors `left` of the edited text, with what the edits make of each, where `known`
    /// holds those reported before them. It looks for each of `known` in the edits, and for each
    /// error left in `known` and in the edits, so what asks for many fixes asks for this once.
    pub(crate) fn told(&self, left: &List<Left>, known: &List<(&'static str, Span)>) -> List<Told> {
        let stood: List<_> = known
            .iter()
            .map(|(c, at)| (*c, self.standing(*at)))
            .collect();
        let written = self.written().into_iter();
        let written: List<_> = written.map(|(e, w)| (Rc::new(e.clone()), w)).collect();
        left.iter()
            .map(|l| Told {
                left: *l,
                known: stood.iter().any(|(c, s)| *c == l.code && s.holds(l.at)),
                by: written
                    .iter()
                    .filter(|(_, w)| w.start <= l.at.0 && l.at.1 <= w.end)
                    .map(|(e, _)| e.clone())
                    .collect(),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gate::Stage;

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
    fn test_a_place_moves_by_the_edits_before_it() {
        // `abcdefghij`, standing at 100, with `cd` cut, `XYZ` written before `g`, `i` as `IJ`.
        let edits = [
            edit(102, 104, ""),
            edit(106, 106, "XYZ"),
            edit(108, 109, "IJ"),
        ];
        let edited = Edited {
            text: "abefXYZghIJj".into(),
            start: 100,
            edits: edits.iter().cloned().collect(),
        };
        for ((start, end), text) in [
            ((100, 102), "ab"),
            ((104, 106), "ef"),
            ((106, 108), "gh"),
            ((109, 110), "j"),
            ((100, 110), "abefXYZghIJj"),
            ((104, 108), "efXYZgh"),
        ] {
            let (from, to) = edited.place(span(start, end));
            assert_eq!(&edited.text[from..to], text, "{}..{}", start, end);
        }
        // `gh`, with `XYZ` before it or as a part of it, and `ef`, which ends there.
        for (at, left, stands) in [
            ((106, 108), (7, 9), true),
            ((106, 108), (4, 9), true),
            ((106, 108), (3, 9), false),
            ((106, 108), (7, 8), false),
            ((104, 106), (2, 4), true),
            ((104, 106), (2, 7), true),
            ((104, 106), (2, 8), false),
            // An empty place is no part of what is written at it.
            ((106, 106), (7, 7), true),
            ((106, 106), (4, 7), false),
        ] {
            let at = span(at.0, at.1);
            assert_eq!(
                edited.standing(at).holds(left),
                stands,
                "{:?} {:?}",
                at,
                left
            );
        }
        assert!(edited.gone(span(102, 104)) && edited.gone(span(103, 104)));
        assert!(!edited.gone(span(101, 104)) && !edited.gone(span(102, 105)));
    }

    #[test]
    fn test_an_edit_outside_the_function_is_not_read() {
        let src = "fn f() -> i64 = 5\n";
        let of = |from: usize, edits: &[Edit]| Edited::of(src, from..17, edits).map(|e| e.text);
        let five = edit(16, 17, "7");
        assert_eq!(
            of(0, std::slice::from_ref(&five)),
            Some("fn f() -> i64 = 7".into())
        );
        assert_eq!(of(0, &[edit(17, 18, "7")]), None);
        assert_eq!(of(3, &[five]), Some("f() -> i64 = 7".into()));
        assert_eq!(of(3, &[edit(1, 4, "7")]), None);
    }

    #[test]
    fn test_a_text_is_written_by_the_edit_it_stands_in() {
        let edits = [edit(2, 2, "XY"), edit(4, 5, "Z")];
        let edited = Edited::of("abcdefgh", 0..8, &edits).expect("in the window");
        assert_eq!(edited.text, "abXYcdZfgh");
        let wrote = |of: &[Edit], at: (usize, usize)| {
            let left = List::from_iter([Left {
                code: "E0201",
                at,
                stage: Stage::Names,
            }]);
            edited.told(&left, &List::new()).iter().all(|t| t.is_of(of))
        };
        assert!(wrote(&edits, (2, 4)) && wrote(&edits, (3, 4)));
        assert!(wrote(&edits, (6, 7)) && !wrote(&edits, (3, 5)));
        assert!(!wrote(&edits[..1], (6, 7)));
        // An empty place stands after what is written at it.
        assert_eq!(edited.place(span(2, 2)), (4, 4));
    }

    #[test]
    fn test_the_lines_of_what_a_fix_wrote() {
        let edits = [edit(3, 3, "X\n"), edit(9, 10, "Z")];
        let edited = Edited::of("ab\ncd\nef\ngh\n", 0..12, &edits).expect("in the window");
        assert_eq!(edited.text, "ab\nX\ncd\nef\nZh\n");
        assert_eq!(edited.lines_of(&edits[..1], (5, 6)), 3..8);
        assert_eq!(edited.lines_of(&edits[1..], (8, 9)), 8..14);
        assert_eq!(edited.lines_of(&[], (0, 1)), 0..3);
    }
}
