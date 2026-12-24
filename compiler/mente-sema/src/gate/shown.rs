//! A diagnostic as anything outside the checker has it.
//!
//! A check finds a `Diagnostic`, whose proposals nothing renders. What a user sees is a
//! [`Shown`], which only the gate (`crate::gate`) builds, of a diagnostic whose every proposal
//! the checker has read, so that no path from a check to a user goes past the gate.

use std::fmt;
use std::ops::Deref;

use mente_syntax::diagnostics::{
    apply_edits, json_string, line_col, Applicability, Diagnostic, Edit, Label, Severity,
};
use mente_syntax::producer::Producer;
use mente_syntax::{ItemStart, Span};

/// The version of the JSON form. It rises when a field changes meaning or is removed; adding a
/// field leaves it unchanged.
pub const JSON_VERSION: u32 = 1;

/// A fix the checker has read: the edits, and how far they can be trusted after the reading.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fix {
    pub message: String,
    pub applicability: Applicability,
    pub producer: Producer,
    pub edits: Vec<Edit>,
}

/// A diagnostic a user may see. Its parts are read through [`Deref`], and none is written: what
/// the gate has not read is not one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Shown(Parts);

/// What a [`Shown`] gives to read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Parts {
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
    pub primary: Span,
    pub related: Vec<Label>,
    pub fixes: Vec<Fix>,
}

impl Deref for Shown {
    type Target = Parts;

    fn deref(&self) -> &Parts {
        &self.0
    }
}

/// One line: `error[E0413]: message`.
impl fmt::Display for Shown {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}[{}]: {}",
            self.severity.as_str(),
            self.code,
            self.message
        )
    }
}

impl Shown {
    /// `d` with no fix: what it proposed, which nothing has read, is left out.
    pub fn without_fixes(d: Diagnostic) -> Shown {
        Shown::of(d, Vec::new())
    }

    /// `d` with `fixes` in place of what it proposed.
    pub(super) fn of(d: Diagnostic, fixes: Vec<Fix>) -> Shown {
        let Diagnostic {
            code,
            severity,
            message,
            primary,
            related,
            proposals: _,
        } = d;
        Shown(Parts {
            code,
            severity,
            message,
            primary,
            related,
            fixes,
        })
    }

    /// The diagnostic of an item, its spans relative to the item, at the item's place `at` in
    /// its module.
    pub(crate) fn moved_to(&self, at: ItemStart) -> Shown {
        let mut parts = self.0.clone();
        parts.primary = moved_to(parts.primary, at);
        for label in &mut parts.related {
            label.span = moved_to(label.span, at);
        }
        for edit in parts.fixes.iter_mut().flat_map(|f| &mut f.edits) {
            edit.span = moved_to(edit.span, at);
        }
        Shown(parts)
    }
}

/// A span of an item, relative to the item, at the item's place `at` in its module.
pub(crate) fn moved_to(s: Span, at: ItemStart) -> Span {
    Span {
        start: s.start + at.offset,
        end: s.end + at.offset,
        line: s.line + at.line - 1,
        col: s.col,
    }
}

/// Puts a module's diagnostics in the order of its source (`spec/diagnostics.md`, item 10): by
/// the start of each primary span, those that start at one place in the order the checks found
/// them.
pub(crate) fn in_source_order(diagnostics: &mut [Shown]) {
    diagnostics.sort_by_key(|d| d.primary.start);
}

/// Applies `fix` to the source its spans were computed on.
pub fn apply_fix(src: &str, fix: &Fix) -> Result<String, String> {
    apply_edits(src, &fix.edits)
}

/// A diagnostic as people read it: the code and message, the place, the source line with the
/// span underlined, then related spans and fixes.
pub fn render_text(d: &Shown, file: &str, src: &str) -> String {
    let (line, col) = line_col(src, d.primary.start);
    let mut out = format!(
        "{}[{}]: {}\n  --> {}:{}:{}\n",
        d.severity.as_str(),
        d.code,
        d.message,
        file,
        line,
        col
    );
    if let Some(text) = src.lines().nth(line - 1) {
        let width = src[d.primary.start.min(src.len())..d.primary.end.min(src.len())]
            .lines()
            .next()
            .map_or(0, |s| s.chars().count())
            .max(1);
        let gutter = line.to_string().len();
        out.push_str(&format!(
            "{:g$} |\n{} | {}\n{:g$} | {}{}\n",
            "",
            line,
            text,
            "",
            " ".repeat(col - 1),
            "^".repeat(width),
            g = gutter
        ));
    }
    for r in &d.related {
        let (l, c) = line_col(src, r.span.start);
        out.push_str(&format!("  note: {} ({}:{}:{})\n", r.message, file, l, c));
    }
    for f in &d.fixes {
        out.push_str(&format!(
            "  fix ({}): {}\n",
            f.applicability.as_str(),
            f.message
        ));
    }
    out
}

/// The diagnostics of one source file, for [`render_json`], with what `mn check` lists beside
/// them: each `todo` with its reason, and each trusted clause with its text.
pub struct FileDiagnostics<'a> {
    pub file: &'a str,
    pub src: &'a str,
    pub diagnostics: &'a [Shown],
    pub todos: &'a [(Span, String)],
    pub axioms: &'a [(Span, String)],
}

/// The JSON form: `{"version": 1, "diagnostics": [...], "todos": [...], "trusted": [...]}`,
/// every diagnostic of every file, then every `todo` as its `reason` and `span`, and every
/// trusted clause as its `clause` and `span`.
pub fn render_json(files: &[FileDiagnostics]) -> String {
    let mut items = Vec::new();
    let mut todos = Vec::new();
    let mut axioms = Vec::new();
    for f in files {
        for d in f.diagnostics {
            items.push(diagnostic_json(d, f.file, f.src));
        }
        let listed = |key: &str, (span, text): &(Span, String)| {
            format!(
                "{{\"{}\":{},\"span\":{}}}",
                key,
                json_string(text),
                span_json(*span, f.file, f.src)
            )
        };
        todos.extend(f.todos.iter().map(|t| listed("reason", t)));
        axioms.extend(f.axioms.iter().map(|t| listed("clause", t)));
    }
    format!(
        "{{\"version\":{},\"diagnostics\":[{}],\"todos\":[{}],\"trusted\":[{}]}}",
        JSON_VERSION,
        items.join(","),
        todos.join(","),
        axioms.join(",")
    )
}

fn diagnostic_json(d: &Shown, file: &str, src: &str) -> String {
    let related: Vec<String> = d
        .related
        .iter()
        .map(|r| {
            format!(
                "{{\"message\":{},\"span\":{}}}",
                json_string(&r.message),
                span_json(r.span, file, src)
            )
        })
        .collect();
    let fixes: Vec<String> = d
        .fixes
        .iter()
        .map(|f| {
            let edits: Vec<String> = f
                .edits
                .iter()
                .map(|e| {
                    format!(
                        "{{\"span\":{},\"replacement\":{}}}",
                        span_json(e.span, file, src),
                        json_string(&e.replacement)
                    )
                })
                .collect();
            format!(
                "{{\"message\":{},\"applicability\":\"{}\",\"edits\":[{}]}}",
                json_string(&f.message),
                f.applicability.as_str(),
                edits.join(",")
            )
        })
        .collect();
    format!(
        "{{\"code\":\"{}\",\"severity\":\"{}\",\"message\":{},\"primary\":{},\"related\":[{}],\"fixes\":[{}]}}",
        d.code,
        d.severity.as_str(),
        json_string(&d.message),
        span_json(d.primary, file, src),
        related.join(","),
        fixes.join(",")
    )
}

fn span_json(span: Span, file: &str, src: &str) -> String {
    let (line, column) = line_col(src, span.start);
    format!(
        "{{\"file\":{},\"start\":{},\"end\":{},\"line\":{},\"column\":{}}}",
        json_string(file),
        span.start,
        span.end,
        line,
        column
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn span(start: usize, end: usize) -> Span {
        Span {
            start,
            end,
            line: 0,
            col: 0,
        }
    }

    /// `d` as the gate would show it with every proposal kept.
    fn shown(mut d: Diagnostic) -> Shown {
        let fixes = std::mem::take(&mut d.proposals).into_iter().map(|p| Fix {
            message: p.message,
            applicability: p.producer.applicability(),
            producer: p.producer,
            edits: p.edits,
        });
        Shown::of(d, fixes.collect())
    }

    #[test]
    fn test_plain_form_of_a_diagnostic() {
        let mut d = Diagnostic::error("E0417", span(0, 1), "type `u12` has no size");
        assert_eq!(
            shown(d.clone()).to_string(),
            "error[E0417]: type `u12` has no size"
        );
        d.severity = Severity::Warning;
        assert_eq!(
            shown(d).to_string(),
            "warning[E0417]: type `u12` has no size"
        );
    }

    #[test]
    fn test_json_form_of_a_diagnostic() {
        let src = "module m\nfield: u12\n";
        let d = Diagnostic::error("E0417", span(16, 19), "type `u12` has no \"byte\" size")
            .with_related(span(0, 6), "in this module")
            .proposing(
                Producer::FitTypeToBits,
                "use a bitstruct",
                span(16, 19),
                "u16",
            );
        let json = render_json(&[FileDiagnostics {
            file: "a\\b.mn",
            src,
            diagnostics: &[shown(d)],
            todos: &[(span(9, 14), "later \"x\"".to_string())],
            axioms: &[(span(0, 6), "ensures x of f".to_string())],
        }]);
        assert_eq!(
            json,
            concat!(
                "{\"version\":1,\"diagnostics\":[{\"code\":\"E0417\",\"severity\":\"error\",",
                "\"message\":\"type `u12` has no \\\"byte\\\" size\",",
                "\"primary\":{\"file\":\"a\\\\b.mn\",\"start\":16,\"end\":19,\"line\":2,\"column\":8},",
                "\"related\":[{\"message\":\"in this module\",\"span\":{\"file\":\"a\\\\b.mn\",\"start\":0,\"end\":6,\"line\":1,\"column\":1}}],",
                "\"fixes\":[{\"message\":\"use a bitstruct\",\"applicability\":\"suggestion\",",
                "\"edits\":[{\"span\":{\"file\":\"a\\\\b.mn\",\"start\":16,\"end\":19,\"line\":2,\"column\":8},\"replacement\":\"u16\"}]}]}],",
                "\"todos\":[{\"reason\":\"later \\\"x\\\"\",\"span\":{\"file\":\"a\\\\b.mn\",\"start\":9,\"end\":14,\"line\":2,\"column\":1}}],",
                "\"trusted\":[{\"clause\":\"ensures x of f\",\"span\":{\"file\":\"a\\\\b.mn\",\"start\":0,\"end\":6,\"line\":1,\"column\":1}}]}"
            )
        );
        assert_eq!(
            render_json(&[]),
            "{\"version\":1,\"diagnostics\":[],\"todos\":[],\"trusted\":[]}"
        );
    }

    #[test]
    fn test_text_form_underlines_the_span() {
        let src = "module m\n  @bytes(12..16) pub rest: u32\n";
        let start = src.find('@').unwrap();
        let d = Diagnostic::error("E0413", span(start, start + 14), "a gap before `rest`")
            .with_related(span(0, 6), "the module")
            .proposing(
                Producer::MoveField,
                "start it at byte 8",
                span(start, start + 14),
                "@bytes(8..12)",
            );
        assert_eq!(
            render_text(&shown(d), "m.mn", src),
            concat!(
                "error[E0413]: a gap before `rest`\n",
                "  --> m.mn:2:3\n",
                "  |\n",
                "2 |   @bytes(12..16) pub rest: u32\n",
                "  |   ^^^^^^^^^^^^^^\n",
                "  note: the module (m.mn:1:1)\n",
                "  fix (suggestion): start it at byte 8\n",
            )
        );
    }
}
