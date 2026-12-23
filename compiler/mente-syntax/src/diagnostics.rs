//! Structured diagnostics (`spec/diagnostics.md`).
//!
//! Every problem the compiler reports is a [`Diagnostic`]: a stable code, a severity, a message,
//! a primary span, any related spans and any fixes. It renders as text for people and as
//! versioned JSON for tools, and a fix is a set of text edits a tool can apply.

use std::fmt;

use crate::producer::Producer;
use crate::Span;

/// The version of the JSON form. It rises when a field changes meaning or is removed; adding a
/// field leaves it unchanged.
pub const JSON_VERSION: u32 = 1;

/// The milestone the compiler is building (`ROADMAP.md`). Every message that says what the
/// compiler has reads it, so that the next milestone changes this line alone.
pub const MILESTONE: &str = "M2";

/// Puts a module's diagnostics in the order of its source (`spec/diagnostics.md`, item 10): by
/// the start of each primary span, those that start at one place in the order the checks found
/// them.
pub fn in_source_order(diagnostics: &mut [Diagnostic]) {
    diagnostics.sort_by_key(|d| d.primary.start);
}

/// The message of `E0109`, for `what`, a construct the compiler does not have, and the
/// milestone that brings it, if any: one still to come in the current milestone, one of a
/// later milestone, or one in no milestone yet.
pub fn later_message(what: &str, milestone: Option<&str>) -> String {
    match milestone {
        Some(m) if m == MILESTONE => format!(
            "{} comes later in {}; the compiler does not have it yet",
            what, m
        ),
        Some(m) => format!("{} comes in {}; {} does not have it", what, m, MILESTONE),
        None => format!(
            "{} is in no milestone yet; {} does not have it",
            what, MILESTONE
        ),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
    Note,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Error => "error",
            Severity::Warning => "warning",
            Severity::Note => "note",
        }
    }
}

/// A span that explains the primary one: where a clashing declaration is, say.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Label {
    pub span: Span,
    pub message: String,
}

/// How far a fix can be trusted, as rustc grades its suggestions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Applicability {
    /// Certain: a tool may apply it without a person reading it.
    MachineApplicable,
    /// Plausible: it needs judgement before it is applied.
    Suggestion,
}

impl Applicability {
    pub fn as_str(self) -> &'static str {
        match self {
            Applicability::MachineApplicable => "machine-applicable",
            Applicability::Suggestion => "suggestion",
        }
    }
}

/// Replace the bytes of `span` with `replacement`; an empty span inserts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Edit {
    pub span: Span,
    pub replacement: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fix {
    pub message: String,
    pub applicability: Applicability,
    pub edits: Vec<Edit>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Diagnostic {
    /// A code from the catalogue `mn explain` reads, such as `E0413`. Never reused.
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
    pub primary: Span,
    pub related: Vec<Label>,
    pub fixes: Vec<Fix>,
}

impl Diagnostic {
    pub fn error(code: &'static str, primary: Span, message: impl Into<String>) -> Self {
        Diagnostic {
            code,
            severity: Severity::Error,
            message: message.into(),
            primary,
            related: Vec::new(),
            fixes: Vec::new(),
        }
    }

    pub fn with_related(mut self, span: Span, message: impl Into<String>) -> Self {
        self.related.push(Label {
            span,
            message: message.into(),
        });
        self
    }

    /// A fix of one edit.
    pub fn with_fix(
        mut self,
        applicability: Applicability,
        message: impl Into<String>,
        span: Span,
        replacement: impl Into<String>,
    ) -> Self {
        self.fixes.push(Fix {
            message: message.into(),
            applicability,
            edits: vec![Edit {
                span,
                replacement: replacement.into(),
            }],
        });
        self
    }

    /// A fix of one edit, as far to be trusted as its producer says.
    pub fn proposing(
        self,
        producer: Producer,
        message: impl Into<String>,
        span: Span,
        replacement: impl Into<String>,
    ) -> Self {
        self.with_fix(producer.applicability(), message, span, replacement)
    }

    /// A fix of `edits`, as far to be trusted as its producer says. One that keeps a part of the
    /// program is written by [`around`], and never holds a copy of it.
    pub fn proposing_all(
        mut self,
        producer: Producer,
        message: impl Into<String>,
        edits: Vec<Edit>,
    ) -> Self {
        self.fixes.push(Fix {
            message: message.into(),
            applicability: producer.applicability(),
            edits,
        });
        self
    }
}

/// One line: `error[E0413]: message`.
impl fmt::Display for Diagnostic {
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

/// A span that covers no text, where an edit inserts.
pub fn insertion_point(at: Span) -> Span {
    Span {
        end: at.start,
        ..at
    }
}

/// The edits that rewrite `whole`, which reads `text`, and leave each part of `kept` where it
/// stands: `written` is what comes before each part, and `last` after them all. A copy of a part
/// would hide what stands in it: an error there would seem to be the fix's own, and a fix there
/// could not be applied with this one.
pub fn around<const PARTS: usize>(
    text: &str,
    whole: Span,
    kept: [Span; PARTS],
    written: [&str; PARTS],
    last: &str,
) -> Vec<Edit> {
    let edit = |start: usize, end: usize, new: &str| {
        let (line, col) = line_col(text, start - whole.start);
        let col = col as u32 + if line == 1 { whole.col - 1 } else { 0 };
        Edit {
            span: Span {
                start,
                end,
                line: whole.line + line as u32 - 1,
                col,
            },
            replacement: new.into(),
        }
    };
    let mut from = whole.start;
    let mut edits = Vec::new();
    for (part, before) in kept.into_iter().zip(written) {
        edits.push(edit(from, part.start, before));
        from = part.end;
    }
    edits.push(edit(from, whole.end, last));
    edits.retain(|e| e.span.start < e.span.end || !e.replacement.is_empty());
    edits
}

/// The 1-based line and column of a byte offset. The column counts characters, not bytes.
pub fn line_col(src: &str, byte: usize) -> (usize, usize) {
    let mut at = byte.min(src.len());
    while !src.is_char_boundary(at) {
        at -= 1;
    }
    let before = &src[..at];
    let line = before.matches('\n').count() + 1;
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    (line, src[line_start..at].chars().count() + 1)
}

/// A diagnostic as people read it: the code and message, the place, the source line with the
/// span underlined, then related spans and fixes.
pub fn render_text(d: &Diagnostic, file: &str, src: &str) -> String {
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
    pub diagnostics: &'a [Diagnostic],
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

fn diagnostic_json(d: &Diagnostic, file: &str, src: &str) -> String {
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

/// A JSON string literal: quotes, backslashes and control characters escaped.
pub fn json_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Applies a fix to the source its spans were computed on. Its edits may not overlap.
pub fn apply_fix(src: &str, fix: &Fix) -> Result<String, String> {
    let mut edits: Vec<&Edit> = fix.edits.iter().collect();
    edits.sort_by_key(|e| (e.span.start, e.span.end));
    let mut out = String::with_capacity(src.len());
    let mut at = 0;
    for e in edits {
        let (start, end) = (e.span.start, e.span.end);
        if start < at {
            return Err(format!("edits overlap at byte {}", start));
        }
        // `is_char_boundary` is false past the end, so it bounds `end` too.
        if start > end || !src.is_char_boundary(start) || !src.is_char_boundary(end) {
            return Err(format!("edit {}..{} lies outside the source", start, end));
        }
        out.push_str(&src[at..start]);
        out.push_str(&e.replacement);
        at = end;
    }
    out.push_str(&src[at..]);
    Ok(out)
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

    /// A construct the compiler lacks is reported against the milestone it is building, read
    /// from one constant: one still to come in that milestone, one of a later milestone, and one
    /// in none. The parser, a module's items and a struct's declaration all say it so.
    #[test]
    fn test_later_constructs_name_the_milestone_from_one_constant() {
        assert_eq!(MILESTONE, "M2");
        assert_eq!(
            later_message("`match`", Some("M2")),
            "`match` comes later in M2; the compiler does not have it yet"
        );
        assert_eq!(
            later_message("a closure", Some("M4")),
            "a closure comes in M4; M2 does not have it"
        );
        assert_eq!(
            later_message("the pipe `|>`", None),
            "the pipe `|>` is in no milestone yet; M2 does not have it"
        );
        let first = |src: &str| {
            let m = crate::parse_module(src).unwrap();
            let mut errors: Vec<Diagnostic> = crate::parse_bodies(src, &m)
                .into_iter()
                .flat_map(|p| p.errors)
                .collect();
            errors.extend(
                crate::parse_structs(src, &m)
                    .into_iter()
                    .flat_map(|p| p.errors),
            );
            errors.remove(0).message
        };
        assert_eq!(
            first("module m\npub fn f() -> u8 = raise x\n"),
            later_message("`raise`", Some("M2"))
        );
        assert_eq!(
            first("module m\nstruct S {\n  t: Handle<u8>\n}\n"),
            later_message("an arena, pool or layout type (`Handle`)", Some("M3"))
        );
        let module = crate::parse_module("module m\nimport a.b\n").unwrap_err();
        assert_eq!(module.message, later_message("an `import`", Some("M6")));
    }

    #[test]
    fn test_line_col_counts_lines_and_characters_from_one() {
        let src = "ab\ncdé f\n";
        assert_eq!(line_col(src, 0), (1, 1));
        assert_eq!(line_col(src, 3), (2, 1));
        // `é` is two bytes and one column.
        assert_eq!(line_col(src, src.find('f').unwrap()), (2, 5));
        assert_eq!(line_col(src, src.len() + 10), (3, 1));
        // An offset inside a character counts as the character's start.
        let e = src.find('é').unwrap();
        assert_eq!(line_col(src, e + 1), line_col(src, e));
        assert_eq!(insertion_point(span(3, 9)), span(3, 3));
    }

    #[test]
    fn test_json_form_of_a_diagnostic() {
        let src = "module m\nfield: u12\n";
        let d = Diagnostic::error("E0417", span(16, 19), "type `u12` has no \"byte\" size")
            .with_related(span(0, 6), "in this module")
            .with_fix(
                Applicability::Suggestion,
                "use a bitstruct",
                span(16, 19),
                "u16",
            );
        let json = render_json(&[FileDiagnostics {
            file: "a\\b.mn",
            src,
            diagnostics: &[d],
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
        assert_eq!(json_string("a\tb\u{1}"), "\"a\\tb\\u0001\"");
    }

    #[test]
    fn test_text_form_underlines_the_span() {
        let src = "module m\n  @bytes(12..16) pub rest: u32\n";
        let start = src.find('@').unwrap();
        let d = Diagnostic::error("E0413", span(start, start + 14), "a gap before `rest`")
            .with_related(span(0, 6), "the module")
            .with_fix(
                Applicability::Suggestion,
                "start it at byte 8",
                span(start, start + 14),
                "@bytes(8..12)",
            );
        assert_eq!(
            render_text(&d, "m.mn", src),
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

    /// Each edit of a rewrite says where it stands, on the line the whole starts on and on a later
    /// one, and what is written nowhere and removes nothing is no edit.
    #[test]
    fn test_a_rewrite_around_parts_places_each_edit() {
        let src = "xx a + b\n  + c yy";
        let part = |start, end| Span {
            start,
            end,
            line: 0,
            col: 0,
        };
        let whole = Span {
            start: 3,
            end: 14,
            line: 7,
            col: 4,
        };
        let edits = around(
            &src[3..14],
            whole,
            [part(3, 4), part(7, 8), part(13, 14)],
            ["", " - ", "*"],
            "!",
        );
        let placed: Vec<_> = edits
            .iter()
            .map(|e| {
                let s = e.span;
                (s.start, s.end, s.line, s.col, e.replacement.as_str())
            })
            .collect();
        assert_eq!(
            placed,
            [(4, 7, 7, 5, " - "), (8, 13, 7, 9, "*"), (14, 14, 8, 6, "!")]
        );
        // A gap that goes, with nothing in its place, is an edit.
        let edits = around(
            &src[3..6],
            Span { end: 6, ..whole },
            [part(3, 4), part(5, 6)],
            ["", ""],
            "",
        );
        assert_eq!(edits.len(), 1);
        assert_eq!((edits[0].span.start, edits[0].span.end), (4, 5));
    }

    #[test]
    fn test_apply_fix_edits_in_order_and_rejects_overlap() {
        let fix = |edits: Vec<(usize, usize, &str)>| Fix {
            message: String::new(),
            applicability: Applicability::MachineApplicable,
            edits: edits
                .into_iter()
                .map(|(s, e, r)| Edit {
                    span: span(s, e),
                    replacement: r.to_string(),
                })
                .collect(),
        };
        // Given out of order: an insertion at 0 and a replacement of "cd".
        assert_eq!(
            apply_fix("abcdef", &fix(vec![(2, 4, "XY"), (0, 0, ">")])).unwrap(),
            ">abXYef"
        );
        assert!(apply_fix("abcdef", &fix(vec![(1, 4, "x"), (3, 5, "y")])).is_err());
        // Each way an edit can fall outside the source, on its own.
        assert!(apply_fix("abcdef", &fix(vec![(3, 2, "x")])).is_err());
        assert!(apply_fix("abc", &fix(vec![(2, 9, "x")])).is_err());
        assert!(apply_fix("é", &fix(vec![(1, 2, "x")])).is_err());
        assert!(apply_fix("é", &fix(vec![(0, 1, "x")])).is_err());
        assert_eq!(apply_fix("é", &fix(vec![(0, 2, "e")])).unwrap(), "e");
    }
}
