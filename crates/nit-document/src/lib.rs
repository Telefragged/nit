//! The nit document.
//!
//! **Document** — one Markdown text that embeds references to changes.
//! Authors and reviewers edit one document at the same time, each on a
//! replica, and exchange [`Update`]s. The replicas converge. Documents
//! belong to no change, and no change log records them.
//!
//! **Reference** — a link on a line of its own, to a part of a change or
//! to a file uploaded to the document ([`Reference`]). The document page
//! shows it as that part. References point at changes. No change points
//! at a document.
//!
//! **Writer** — the side that made an edit ([`Writer`]).
//!
//! **Run** — one version in the history of a document: a sequence of
//! edits by one writer ([`Run`]).
//!
//! **Edit** — the lines that differ between two versions of the text,
//! with the writers that changed them ([`Edit`]).

mod document;
#[cfg(all(test, feature = "ts"))]
mod export;
mod reference;
#[cfg(test)]
mod tests;
pub mod wire;

pub use document::{
    Document, DocumentThread, Edit, Editor, LoadError, MergeError, PlacedThread, ReplaceError, Run,
    SpliceError, TextPosition, TextRange, ThreadAnchor, ThreadError, ThreadId, ThreadIdError,
    UnknownVersion, Update, Version, VersionError,
};
pub use nit_types::domain::Writer;
pub use reference::{
    LineRange, LineRangeError, PlacedReference, Reference, ReferenceError, references,
};
