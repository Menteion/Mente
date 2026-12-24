//! What each fix is meant to change (`spec/diagnostics.md`, item 4).
//!
//! Every place that proposes a fix names its [`Producer`], and the producer's rows say how the
//! edited program may differ from the written one ([`Producer::difference`]) and how far the fix
//! can be trusted ([`Producer::applicability`]). Both are matches that name every producer, so a
//! new one does not compile until its rows are written, and no place states either on its own.

use crate::diagnostics::Applicability;

/// How a program a fix has edited may differ from the program as it was written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Difference {
    /// The program says the same, spelled another way.
    Same,
    /// One expression is computed into a new binding first.
    Bind,
    /// A `guard` stands before a check, and a run that fails its condition leaves there.
    Guard,
    /// Something no run needs is gone.
    Drop,
    /// A declared type is another.
    Retype,
    /// The program was not whole, and the fix writes what was missing.
    Supply,
    /// The program means something else, which the fix's message says.
    Says,
}

/// A place of the compiler that proposes a fix, by what the fix writes.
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
    /// `E0116`, `E0201`, `E0215`, `E0226`: the declared name closest to one that is not.
    WriteCloseName,
    /// `E0202`, `E0220`: another name for a binding and its uses.
    RenameBinding,
    /// `E0203`, `E0212`: a type for a binding declared without one.
    DeclareType,
    /// `E0205`, `E0206`: a parameter made `mut`.
    MakeParameterMut,
    /// `E0214`: an argument marked `mut`.
    MarkMutArgument,
    /// `E0217`: a value discarded with `_ =`.
    DiscardValue,
    /// `E0218`: a call or a choice alone, without the binding of the nothing it gives.
    KeepStatement,
    /// `E0218`: a function without a binding nobody reads.
    RemoveBinding,
    /// `E0218`: a function without a binding nobody reads, and without the check its value made.
    RemoveCheckedBinding,
    /// `E0218`: `_ =` in place of a binding nobody reads.
    DiscardBinding,
    /// `E0218`: a pattern's field bound to `_`.
    BindFieldToNothing,
    /// `E0219`: `val` for a `var` never assigned.
    DeclareVal,
    /// `E0221`: a pattern's literal without its suffix.
    RemovePatternSuffix,
    /// `E0222`: a value bound to a 128-bit type first.
    BindWide,
    /// `E0226`: the names of the fields given by position.
    NameFields,
    /// `E0226`: a variant without its empty parentheses.
    RemoveEmptyArguments,
    /// `E0226`: `_` for each field a pattern leaves out.
    BindEachField,
    /// `E0227`: a function's arguments without names.
    PassByPosition,
    /// `E0229`: an arm with a `todo` for each value no arm matches.
    AddMissingArms,
    /// `E0230`: a `match` without an arm no value reaches.
    RemoveArm,
    /// `E0231`: an arm for each value `_` stood for.
    SplitWildcard,
    /// `E0232`: a `match` that gives the new state, for one that assigns it in its arms.
    WriteTransition,
    /// `E0233`: the same comparison against a bound the type holds.
    MoveBound,
    /// `E0233`: a compared literal with its type.
    StateLiteralType,
    /// `E0235`: a refinement's least bound written out.
    WriteLeastBound,
    /// `E0236`: a condition's value bound on the line before.
    BindCondition,
    /// `E0311`: the one parameter a view can borrow from.
    BorrowFromOnly,
    /// `E0410`: an alignment that is a power of two.
    AlignToPowerOfTwo,
    /// `E0411`: a size that is a multiple of the alignment.
    RoundSizeUp,
    /// `E0412`: the one byte range a field can have.
    WriteByteRange,
    /// `E0413`: a field that starts where the one before it ends.
    MoveField,
    /// `E0414`: a byte range as wide as the field's type.
    GiveFieldItsBytes,
    /// `E0415`: a byte range widened or narrowed to the field's type.
    FitFieldToType,
    /// `E0416`: the size a struct's fields take.
    DeclareFieldsSize,
    /// `E0418`: a struct marked `@packed`.
    MarkPacked,
    /// `E0419`: an alignment as great as a field's.
    RaiseAlignment,
    /// `E0420`: an unsigned backing type.
    BackWithUnsigned,
    /// `E0421`: a bit range that starts where the one before it ends.
    MoveBits,
    /// `E0423`: a backing type as wide as the fields.
    FitBacking,
    /// `E0424`: a field's type as wide as its bit range.
    FitTypeToBits,
    /// `E0502`, `E0504` to `E0507`: a `guard` before the check.
    InsertGuard,
    /// `E0502`: a `var` declared refined.
    DeclareRefined,
    /// `E0503`: a function marked `@checked` or `@prove`.
    MarkClauses,
    /// `E0508`: `unreachable` in place of an operation that always traps.
    WriteUnreachable,
    /// `E0508`: the type of a literal under `~`.
    StateComplementType,
}

impl Producer {
    /// Every producer, in the order of the declaration.
    pub const ALL: [Producer; 70] = [
        Producer::CloseBrace,
        Producer::SeparateSuffix,
        Producer::RemoveEmptyPayload,
        Producer::PutArmInBlock,
        Producer::RemoveSemicolon,
        Producer::SplitAtSemicolon,
        Producer::StartNewLine,
        Producer::CompareTwice,
        Producer::ParenthesizeOperand,
        Producer::WriteBinding,
        Producer::WriteMutArgument,
        Producer::RemoveReference,
        Producer::RemoveLifetime,
        Producer::RemoveAsync,
        Producer::RemoveAwait,
        Producer::RemoveUnwrap,
        Producer::WriteTypeArguments,
        Producer::WritePathDot,
        Producer::WriteWordOperator,
        Producer::WriteIfExpression,
        Producer::RemoveCast,
        Producer::RemoveComma,
        Producer::ParenthesizeFields,
        Producer::ParenthesizePayload,
        Producer::NamePayloadFields,
        Producer::WriteCloseName,
        Producer::RenameBinding,
        Producer::DeclareType,
        Producer::MakeParameterMut,
        Producer::MarkMutArgument,
        Producer::DiscardValue,
        Producer::KeepStatement,
        Producer::RemoveBinding,
        Producer::RemoveCheckedBinding,
        Producer::DiscardBinding,
        Producer::BindFieldToNothing,
        Producer::DeclareVal,
        Producer::RemovePatternSuffix,
        Producer::BindWide,
        Producer::NameFields,
        Producer::RemoveEmptyArguments,
        Producer::BindEachField,
        Producer::PassByPosition,
        Producer::AddMissingArms,
        Producer::RemoveArm,
        Producer::SplitWildcard,
        Producer::WriteTransition,
        Producer::MoveBound,
        Producer::StateLiteralType,
        Producer::WriteLeastBound,
        Producer::BindCondition,
        Producer::BorrowFromOnly,
        Producer::AlignToPowerOfTwo,
        Producer::RoundSizeUp,
        Producer::WriteByteRange,
        Producer::MoveField,
        Producer::GiveFieldItsBytes,
        Producer::FitFieldToType,
        Producer::DeclareFieldsSize,
        Producer::MarkPacked,
        Producer::RaiseAlignment,
        Producer::BackWithUnsigned,
        Producer::MoveBits,
        Producer::FitBacking,
        Producer::FitTypeToBits,
        Producer::InsertGuard,
        Producer::DeclareRefined,
        Producer::MarkClauses,
        Producer::WriteUnreachable,
        Producer::StateComplementType,
    ];

    /// How the program a fix of this producer writes may differ from the program it edits.
    pub fn difference(self) -> Difference {
        match self {
            Producer::CloseBrace
            | Producer::SeparateSuffix
            | Producer::PutArmInBlock
            | Producer::StartNewLine
            | Producer::CompareTwice
            | Producer::WriteTypeArguments
            | Producer::WritePathDot
            | Producer::NamePayloadFields
            | Producer::WriteCloseName
            | Producer::DeclareType
            | Producer::BindEachField
            | Producer::AddMissingArms
            | Producer::BorrowFromOnly
            | Producer::WriteByteRange => Difference::Supply,
            Producer::RemoveEmptyPayload
            | Producer::RemoveSemicolon
            | Producer::SplitAtSemicolon
            | Producer::ParenthesizeOperand
            | Producer::WriteBinding
            | Producer::WriteMutArgument
            | Producer::WriteWordOperator
            | Producer::WriteIfExpression
            | Producer::RemoveComma
            | Producer::ParenthesizeFields
            | Producer::ParenthesizePayload
            | Producer::RenameBinding
            | Producer::MarkMutArgument
            | Producer::DeclareVal
            | Producer::RemovePatternSuffix
            | Producer::NameFields
            | Producer::RemoveEmptyArguments
            | Producer::PassByPosition
            | Producer::RemoveArm
            | Producer::SplitWildcard
            | Producer::WriteTransition
            | Producer::MoveBound
            | Producer::WriteLeastBound => Difference::Same,
            Producer::RemoveReference
            | Producer::RemoveLifetime
            | Producer::RemoveAsync
            | Producer::RemoveAwait
            | Producer::RemoveUnwrap
            | Producer::RemoveCast
            | Producer::MakeParameterMut
            | Producer::DiscardValue
            | Producer::RemoveCheckedBinding
            | Producer::DiscardBinding
            | Producer::StateLiteralType
            | Producer::AlignToPowerOfTwo
            | Producer::RoundSizeUp
            | Producer::MoveField
            | Producer::GiveFieldItsBytes
            | Producer::FitFieldToType
            | Producer::DeclareFieldsSize
            | Producer::MarkPacked
            | Producer::RaiseAlignment
            | Producer::BackWithUnsigned
            | Producer::MoveBits
            | Producer::FitBacking
            | Producer::FitTypeToBits
            | Producer::MarkClauses
            | Producer::StateComplementType => Difference::Says,
            Producer::KeepStatement
            | Producer::RemoveBinding
            | Producer::BindFieldToNothing
            | Producer::WriteUnreachable => Difference::Drop,
            Producer::BindWide | Producer::BindCondition => Difference::Bind,
            Producer::InsertGuard => Difference::Guard,
            Producer::DeclareRefined => Difference::Retype,
        }
    }

    /// How far a fix of this producer can be trusted, at most: the checker's own look at the
    /// edited program may lower it, and nothing raises it.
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
            | Producer::NamePayloadFields
            | Producer::WriteCloseName
            | Producer::RenameBinding
            | Producer::DeclareType
            | Producer::MakeParameterMut
            | Producer::DiscardValue
            | Producer::KeepStatement
            | Producer::RemoveBinding
            | Producer::RemoveCheckedBinding
            | Producer::DiscardBinding
            | Producer::BindWide
            | Producer::PassByPosition
            | Producer::AddMissingArms
            | Producer::SplitWildcard
            | Producer::WriteTransition
            | Producer::StateLiteralType
            | Producer::BorrowFromOnly
            | Producer::AlignToPowerOfTwo
            | Producer::RoundSizeUp
            | Producer::MoveField
            | Producer::GiveFieldItsBytes
            | Producer::FitFieldToType
            | Producer::DeclareFieldsSize
            | Producer::MarkPacked
            | Producer::RaiseAlignment
            | Producer::BackWithUnsigned
            | Producer::MoveBits
            | Producer::FitBacking
            | Producer::FitTypeToBits
            | Producer::InsertGuard
            | Producer::MarkClauses
            | Producer::WriteUnreachable
            | Producer::StateComplementType => Applicability::Suggestion,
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
            | Producer::ParenthesizePayload
            | Producer::MarkMutArgument
            | Producer::BindFieldToNothing
            | Producer::DeclareVal
            | Producer::RemovePatternSuffix
            | Producer::NameFields
            | Producer::RemoveEmptyArguments
            | Producer::BindEachField
            | Producer::RemoveArm
            | Producer::MoveBound
            | Producer::WriteLeastBound
            | Producer::BindCondition
            | Producer::WriteByteRange
            | Producer::DeclareRefined => Applicability::MachineApplicable,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The list holds each producer once, in order: those of the declaration as it is written,
    /// so that one added at its end cannot be missed.
    #[test]
    fn test_the_list_of_producers_is_whole() {
        // Read as the test runs: code that reads its own source as it compiles would change with
        // each mutant of it.
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/producer.rs");
        let source = std::fs::read_to_string(file).expect("this file");
        let declared: Vec<&str> = source
            .lines()
            .skip_while(|line| *line != "pub enum Producer {")
            .skip(1)
            .take_while(|line| *line != "}")
            .map(str::trim)
            .filter(|line| !line.starts_with("///"))
            .map(|line| line.trim_end_matches(','))
            .collect();
        let listed: Vec<String> = Producer::ALL.iter().map(|p| format!("{p:?}")).collect();
        assert_eq!(listed, declared);
    }

    /// A fix that changes what the program means needs its author, whatever its producer says
    /// of the rest.
    #[test]
    fn test_a_fix_that_says_what_it_changes_is_a_suggestion() {
        for p in Producer::ALL {
            if p.difference() == Difference::Says {
                assert_eq!(p.applicability(), Applicability::Suggestion, "{p:?}");
            }
        }
    }
}
