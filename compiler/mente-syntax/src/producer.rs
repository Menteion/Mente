//! Which place of the parser proposes a fix (`spec/diagnostics.md`, item 4).
//!
//! Every place of the parser that proposes a fix names its [`Producer`], and the producer's row
//! says how far the fix can be trusted ([`Producer::applicability`]). The match names every
//! producer, so a new one does not compile until its row is written, and no place states it on
//! its own.

use crate::diagnostics::Applicability;

/// A place of the parser that proposes a fix, by what the fix writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Producer {
    /// `E0103`: the `}` a declaration lacks.
    CloseBrace,
    /// `E0108`: the `_` before a literal's suffix.
    SeparateSuffix,
    /// `E0111`: a variant without its empty parentheses.
    RemoveEmptyPayload,
    /// `E0111`: an arm's assignment in a block.
    PutArmInBlock,
    /// `E0112`: a statement without its `;`.
    RemoveSemicolon,
    /// `E0112`: a newline in place of the `;` between two statements.
    SplitAtSemicolon,
    /// `E0112`: a newline between two statements on one line.
    StartNewLine,
    /// `E0113`: a chain of comparisons as two, joined by `and`.
    CompareTwice,
    /// `E0115`: parentheses around a choice used as an operand.
    ParenthesizeOperand,
    /// `E0118`: `val` or `var` for `let`.
    WriteBinding,
    /// `E0119`: `mut x` for `&mut x` in a call.
    WriteMutArgument,
    /// `E0119`: `x` for `&x`.
    RemoveReference,
    /// `E0120`: a type without its lifetime.
    RemoveLifetime,
    /// `E0121`: a function without `async`.
    RemoveAsync,
    /// `E0121`: a value without `await`.
    RemoveAwait,
    /// `E0122`: a value without `.unwrap()`.
    RemoveUnwrap,
    /// `E0123`: `<` for `::<`.
    WriteTypeArguments,
    /// `E0123`: `.` for `::`.
    WritePathDot,
    /// `E0124`: `and`, `or` and `not` for `&&`, `||` and `!`.
    WriteWordOperator,
    /// `E0125`: an `if` for `c ? a : b`.
    WriteIfExpression,
    /// `E0126`: a value without its cast.
    RemoveCast,
    /// `E0128`: a line without the comma at its end.
    RemoveComma,
    /// `E0129`: a struct's fields in parentheses, not braces.
    ParenthesizeFields,
    /// `E0130`: a payload in parentheses, not braces.
    ParenthesizePayload,
    /// `E0130`: a name for each field of a payload.
    NamePayloadFields,
}

impl Producer {
    /// How far a fix of this producer can be trusted.
    pub fn applicability(self) -> Applicability {
        match self {
            Producer::CloseBrace
            | Producer::CompareTwice
            | Producer::RemoveReference
            | Producer::RemoveLifetime
            | Producer::RemoveAsync
            | Producer::RemoveAwait
            | Producer::RemoveUnwrap
            | Producer::WritePathDot
            | Producer::RemoveCast
            | Producer::NamePayloadFields => Applicability::Suggestion,
            Producer::SeparateSuffix
            | Producer::RemoveEmptyPayload
            | Producer::PutArmInBlock
            | Producer::RemoveSemicolon
            | Producer::SplitAtSemicolon
            | Producer::StartNewLine
            | Producer::ParenthesizeOperand
            | Producer::WriteBinding
            | Producer::WriteMutArgument
            | Producer::WriteTypeArguments
            | Producer::WriteWordOperator
            | Producer::WriteIfExpression
            | Producer::RemoveComma
            | Producer::ParenthesizeFields
            | Producer::ParenthesizePayload => Applicability::MachineApplicable,
        }
    }
}
