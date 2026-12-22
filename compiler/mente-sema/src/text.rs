//! Where the parts of a function are written, and the edits the fixes place there. A place comes
//! from the tree and the parser's spans; the source is read only for what stands there, never
//! searched for a token, which a comment may hold too.

use mente_syntax::diagnostics::{line_col, Edit};
use mente_syntax::tree::{Body, ExprId, FnSyntax, Tree};
use mente_syntax::Span;

/// The empty span at `byte` of `src`.
pub(crate) fn point(src: &str, byte: usize) -> Span {
    let (line, col) = line_col(src, byte);
    Span {
        start: byte,
        end: byte,
        line: line as u32,
        col: col as u32,
    }
}

/// The indentation of the line that holds `byte`.
pub(crate) fn indent(src: &str, byte: usize) -> String {
    src.get(line_start(src, byte)..)
        .unwrap_or("")
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect()
}

/// Where the line that holds `byte` starts.
pub(crate) fn line_start(src: &str, byte: usize) -> usize {
    src.get(..byte)
        .and_then(|s| s.rfind('\n'))
        .map_or(0, |i| i + 1)
}

/// The edit that writes `line` before the statement that starts at byte `start` of `src`: on a
/// line of its own with the statement's indentation, or, where the statement shares its line,
/// before it, the statement then going on a line of its own with that line's indentation.
pub(crate) fn line_before(src: &str, start: usize, line: &str) -> Option<Edit> {
    let line_start = line_start(src, start);
    let lead = src.get(line_start..start)?;
    Some(if lead.trim().is_empty() {
        Edit {
            span: point(src, line_start),
            replacement: format!("{}{}\n", lead, line),
        }
    } else {
        Edit {
            span: point(src, start),
            replacement: format!("{}\n{}", line, indent(src, start)),
        }
    })
}

/// The edit that makes the arm `arm`, an expression, a block that runs `line` and then gives
/// `value`.
pub(crate) fn arm_block(tree: &Tree, src: &str, arm: ExprId, line: &str, value: &str) -> Edit {
    let span = tree.expr(arm).written;
    let ind = indent(src, span.start);
    Edit {
        span,
        replacement: format!("{{\n{ind}  {line}\n{ind}  {value}\n{ind}}}"),
    }
}

/// The edit that makes the expression body of `f` a block that runs `line` and then gives
/// `value`: from the body's `=` on, a comment before the value kept. None for a function whose
/// body is no expression.
pub(crate) fn body_block(f: &FnSyntax, src: &str, line: &str, value: &str) -> Option<Edit> {
    let body = match f.body {
        Some(Body::Expr(body)) => body,
        Some(Body::Block(_)) | None => return None,
    };
    let equals = f.equals?;
    let written = f.tree.expr(body).written;
    let ind = indent(src, f.name_span.start);
    let said: String = src
        .get(equals.end..written.start)?
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| format!("{ind}  {l}\n"))
        .collect();
    Some(Edit {
        span: Span {
            end: written.end,
            ..equals
        },
        replacement: format!("{{\n{ind}  {line}\n{said}{ind}  {value}\n{ind}}}"),
    })
}
