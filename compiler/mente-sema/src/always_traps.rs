//! How an `E0508` states an operation or a narrowing that Tier 1 proves always traps where it is
//! reached ([`typed-operations-that-always-trap`]). Tier 1 writes the message with
//! [`Refusal::message`], and the program generator reads it back with [`Refusal::read`] to check
//! the claim on runs. It is the one definition of the wording. A new rule is a new variant of
//! [`Rule`], which the generator matches exhaustively, so it cannot compile until it reads the
//! new rule.
//!
//! [`typed-operations-that-always-trap`]: ../../docs/design-review.md#typed-operations-that-always-trap

use crate::types::{IntTy, INT_TYPES};

/// What the operation needs of the value it traps on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rule {
    /// A narrowing into the type: a value the type holds.
    Narrowing(IntTy),
    /// A shift whose left operand has the type: an amount below its width.
    Shift(IntTy),
    /// An index of an array of this length: a value below it, which an array of 0 has none of.
    Index(u128),
    /// A division's divisor: a value other than 0.
    Division,
    /// A remainder's divisor: a value other than 0.
    Remainder,
}

impl Rule {
    /// The rule as the message states it.
    pub fn text(self) -> String {
        match self {
            Rule::Narrowing(t) => format!("outside `{}` ({})", t.name, t.range_text()),
            Rule::Shift(t) => format!(
                "outside the shift amounts of `{}` (0 to {})",
                t.name,
                t.shift_amounts().saturating_sub(1)
            ),
            Rule::Index(0) => "where an array of 0 holds no index".to_string(),
            Rule::Index(n) => format!("outside the indexes of an array of {} (0 to {})", n, n - 1),
            Rule::Division | Rule::Remainder => "which no divisor may be".to_string(),
        }
    }

    /// The operation, as the message names it.
    pub fn operation(self) -> &'static str {
        match self {
            Rule::Narrowing(_) => "narrowing",
            Rule::Shift(_) => "shift",
            Rule::Index(_) => "index",
            Rule::Division => "division",
            Rule::Remainder => "remainder",
        }
    }

    /// The rule a message states as `text` of `operation`, whatever its type or length: the
    /// candidates the text names, of which the one that writes back both `text` and `operation`,
    /// so a reading never holds more than [`Rule::text`] and [`Rule::operation`] write.
    fn read(text: &str, operation: &str) -> Option<Rule> {
        let named = |prefix: &str| -> Option<IntTy> {
            let (name, _) = text.strip_prefix(prefix)?.split_once('`')?;
            INT_TYPES.iter().copied().find(|t| t.name == name)
        };
        let length = text
            .strip_prefix("outside the indexes of an array of ")
            .and_then(|rest| rest.split_once(' '))
            .and_then(|(n, _)| n.parse().ok());
        let candidates = [
            named("outside `").map(Rule::Narrowing),
            named("outside the shift amounts of `").map(Rule::Shift),
            Some(Rule::Index(length.unwrap_or(0))),
            Some(Rule::Division),
            Some(Rule::Remainder),
        ];
        candidates
            .into_iter()
            .flatten()
            .find(|rule| rule.text() == text && rule.operation() == operation)
    }
}

/// What Tier 1 proves of the value, together over every state where the check traps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Said {
    /// At most this, below what the operation needs.
    AtMost(i128),
    /// At least this, above what it needs.
    AtLeast(i128),
    /// At most the first or at least the second.
    Either(i128, i128),
    /// Exactly this: a divisor's 0.
    Is(i128),
}

impl Said {
    /// What is proven, as the message states it.
    pub fn text(self) -> String {
        match self {
            Said::AtMost(h) => format!("at most {}", h),
            Said::AtLeast(l) => format!("at least {}", l),
            Said::Either(h, l) => format!("at most {} or at least {}", h, l),
            Said::Is(n) => n.to_string(),
        }
    }

    fn read(text: &str) -> Option<Said> {
        let said = if let Some((most, least)) = text.split_once(" or at least ") {
            Said::Either(
                most.strip_prefix("at most ")?.parse().ok()?,
                least.parse().ok()?,
            )
        } else if let Some(h) = text.strip_prefix("at most ") {
            Said::AtMost(h.parse().ok()?)
        } else if let Some(l) = text.strip_prefix("at least ") {
            Said::AtLeast(l.parse().ok()?)
        } else {
            Said::Is(text.parse().ok()?)
        };
        (said.text() == text).then_some(said)
    }
}

/// Where the value's part of a message ends and what is proven of it begins (`IS`), and where
/// that ends and the rule begins (`HERE`). The value's part is source text, which may hold either;
/// what follows it is written by [`Said::text`] and [`Rule::text`] alone, which hold neither, so
/// a reader splits at the last of each.
const IS: &str = "` is ";
const HERE: &str = " here, ";
/// Where the rule ends and the operation begins.
const SO_THIS: &str = ", so this ";
/// What a message says after the claim where the checker asked about `unreachable` in the
/// operation's place and does not offer it, before the reason (`asked.rs`).
pub(crate) const NOT_OFFERED: &str = "; `unreachable` in its place ";

/// An `E0508`'s message: the value it is about, the source text of an operand or of a name, or
/// none for a value no text names; what Tier 1 proves of it; and the rule the operation breaks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub what: Option<String>,
    pub said: Said,
    pub rule: Rule,
}

impl Refusal {
    /// The message: `Tier 1 proves <what> is <said> here, <rule>, so this <operation> always
    /// traps`.
    pub fn message(&self) -> String {
        let what = match &self.what {
            Some(w) => format!("`{}{}", w, IS),
            None => "the value is ".to_string(),
        };
        format!(
            "Tier 1 proves {}{}{}{}{}{} always traps",
            what,
            self.said.text(),
            HERE,
            self.rule.text(),
            SO_THIS,
            self.rule.operation()
        )
    }

    /// The refusal whose [`Refusal::message`] is `message`, or stands before the reason
    /// `unreachable` is not offered ([`NOT_OFFERED`]), and none for any other text.
    pub fn read(message: &str) -> Option<Refusal> {
        message
            .match_indices(NOT_OFFERED)
            .map(|(at, _)| &message[..at])
            .chain([message])
            .find_map(Refusal::claim)
    }

    /// The refusal whose [`Refusal::message`] is `message`, and none for any other text.
    fn claim(message: &str) -> Option<Refusal> {
        let rest = message
            .strip_prefix("Tier 1 proves ")?
            .strip_suffix(" always traps")?;
        let (left, right) = rest.rsplit_once(HERE)?;
        let (what, said) = match left.strip_prefix('`') {
            Some(quoted) => {
                let (what, said) = quoted.rsplit_once(IS)?;
                (Some(what.to_string()), said)
            }
            None => (None, left.strip_prefix("the value is ")?),
        };
        let (rule, operation) = right.rsplit_once(SO_THIS)?;
        let refusal = Refusal {
            what,
            said: Said::read(said)?,
            rule: Rule::read(rule, operation)?,
        };
        (refusal.message() == message).then_some(refusal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every rule of every kind, each beside every claim of each form. The `match` names each
    /// variant, so a new rule fails to compile here until its samples are added.
    fn every_rule() -> Vec<Rule> {
        let mut rules = Vec::new();
        for t in INT_TYPES {
            rules.push(Rule::Narrowing(t));
            rules.push(Rule::Shift(t));
        }
        rules.extend([0, 1, 4, 300].map(Rule::Index));
        rules.extend([Rule::Division, Rule::Remainder]);
        for r in &rules {
            match r {
                Rule::Narrowing(_)
                | Rule::Shift(_)
                | Rule::Index(_)
                | Rule::Division
                | Rule::Remainder => {}
            }
        }
        rules
    }

    /// Every claim of each form, at its extremes. The `match` names each variant, so a new form
    /// fails to compile here until its samples are added.
    fn every_said() -> Vec<Said> {
        let mut saids = Vec::new();
        for n in [i128::MIN, -129, -1, 0, 128, i128::MAX] {
            saids.extend([Said::AtMost(n), Said::AtLeast(n), Said::Is(n)]);
            saids.push(Said::Either(n, n.saturating_add(257)));
        }
        for s in &saids {
            match s {
                Said::AtMost(_) | Said::AtLeast(_) | Said::Either(..) | Said::Is(_) => {}
            }
        }
        saids
    }

    /// What follows the value's part of a message holds none of the marks the reader splits
    /// at, so source text, which may hold them, never moves a split.
    #[test]
    fn test_no_said_or_rule_holds_a_mark_the_reader_splits_at() {
        for text in every_said()
            .into_iter()
            .map(Said::text)
            .chain(every_rule().into_iter().map(Rule::text))
        {
            for mark in [IS, HERE, SO_THIS] {
                assert!(!text.contains(mark), "{:?} holds {:?}", text, mark);
            }
        }
    }

    /// Each message Tier 1 can write reads back as what wrote it, and nothing else reads, the
    /// value's source text holding every mark the reader splits at among them.
    #[test]
    fn test_every_refusal_reads_back_as_it_was_written() {
        let whats = [
            None,
            Some("x + 1".to_string()),
            Some("a` is b".to_string()),
            Some("unreachable(\"stop here, now\")".to_string()),
            Some("f(\"x, so this y\") + g(\"` is  here, \")".to_string()),
            Some(format!("f(\"{}\")", NOT_OFFERED)),
        ];
        for rule in every_rule() {
            for said in every_said() {
                for what in whats.clone() {
                    let r = Refusal { what, said, rule };
                    assert_eq!(
                        Refusal::read(&r.message()),
                        Some(r.clone()),
                        "{}",
                        r.message()
                    );
                    let more = format!("{}{}would, so change `x`", r.message(), NOT_OFFERED);
                    assert_eq!(Refusal::read(&more), Some(r), "{}", more);
                }
            }
        }
        for other in [
            "Tier 1 proves `x` is at least 9 here, outside `u7` (0 to 127), so this narrowing always traps",
            "Tier 1 proves `x` is at least 9 here, outside the indexes of an array of 4 (0 to 2), so this index always traps",
            "Tier 1 proves `x` is at least 9 here, which no divisor may be, so this shift always traps",
            "Tier 1 proves `x` is about 9 here, which no divisor may be, so this division always traps",
            "Tier 1 cannot rule out that `x` is 0",
            "Tier 1 proves `x` is 0 here, which no divisor may be, so this division always traps; so",
        ] {
            assert_eq!(Refusal::read(other), None, "{}", other);
        }
    }

    /// The wordings are those the messages have always had, which the conformance programs'
    /// expected diagnostics hold.
    #[test]
    fn test_each_rule_reads_as_before() {
        let u8t = INT_TYPES[0];
        assert_eq!(Rule::Narrowing(u8t).text(), "outside `u8` (0 to 255)");
        assert_eq!(
            Rule::Shift(u8t).text(),
            "outside the shift amounts of `u8` (0 to 7)"
        );
        assert_eq!(Rule::Index(0).text(), "where an array of 0 holds no index");
        assert_eq!(
            Rule::Index(4).text(),
            "outside the indexes of an array of 4 (0 to 3)"
        );
        assert_eq!(Rule::Remainder.text(), "which no divisor may be");
    }
}
