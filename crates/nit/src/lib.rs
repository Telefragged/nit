//! nit — commit-level code review for AI coding agents.
//!
//! Library surface for the `nit` binary and its tests:
//!
//! - [`nit_types::domain`] — the domain model: every term defined once, on
//!   the thing it names.
//! - [`db`] — `SQLite` persistence: open/migrate, typed rows, query helpers;
//!   its own doc-comments are the schema contract.
//! - [`review`] — the per-change fold: a change's reviewable state is the
//!   replay of its append-only log.
//! - [`gitscan`] — the git layer: the push walk, merged detection,
//!   and GC-safety keep refs ([`gitscan::keep_refs`]).
//! - [`hunks`] — line-level diffing: the hunks of one file's two versions.
//! - [`api`] — the axum HTTP layer (wire contract: the `nit_types`
//!   crate) plus the `nit serve` wiring.
//! - [`cli`] — `nit push`/`status`/`log`/`comment`, thin clients of the API.
//! - [`server`] — `nit serve`: the axum app on a listener and a database.
//! - [`command`] — the `nit` command line and its dispatch.

#![deny(clippy::unwrap_used)]

/// The build's version: crate semver plus `+<sha>[.dirty]` metadata.
///
/// The build metadata is there when built from a git tree (`build.rs`
/// sets `NIT_GIT_SUFFIX`, empty for a tarball build). The single source
/// for `nit --version` and `/api/health`.
pub const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), env!("NIT_GIT_SUFFIX"));

pub mod api;
pub mod cli;
pub mod command;
#[cfg(test)]
mod contract;
pub mod db;
pub(crate) mod exe;
pub mod gitscan;
pub mod hunks;
pub mod review;
pub mod server;
