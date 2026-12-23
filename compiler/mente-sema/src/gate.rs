//! The gate every fix goes through before a user sees it (`spec/diagnostics.md`, item 4).

mod shown;

use mente_syntax::diagnostics::{Diagnostic, Proposal};
use mente_syntax::{parse_module, ModuleFile};

pub use shown::{
    apply_fix, render_json, render_text, FileDiagnostics, Fix, Parts, Shown, JSON_VERSION,
};
pub(crate) use shown::{in_source_order, moved_to};

/// Each diagnostic with what it proposed.
pub(crate) fn unread(found: Vec<Diagnostic>) -> Vec<Shown> {
    found
        .into_iter()
        .map(|mut d| {
            let fixes = std::mem::take(&mut d.proposals)
                .into_iter()
                .map(|p| {
                    let Proposal {
                        message,
                        producer,
                        edits,
                    } = p;
                    Fix {
                        message,
                        applicability: producer.applicability(),
                        producer,
                        edits,
                    }
                })
                .collect();
            Shown::of(d, fixes)
        })
        .collect()
}

/// The module `src` holds, or the first error its parser finds, as a user sees it.
pub fn parsed(src: &str) -> Result<ModuleFile, Box<Shown>> {
    parse_module(src).map_err(|d| Box::new(unread(vec![d]).remove(0)))
}
