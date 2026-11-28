//! Drift guard for `web/src/api/types.gen.ts`: with the `ts` feature this test
//! concatenates every web-facing wire type's ts-rs declaration, and the wire's
//! constants, into one module. It writes the module to the path in the
//! `TYPES_GEN_OUT` env var, which the `gen-types` app and the `types-drift`
//! check set. The exact TS shapes come from the types' own `ts`/`serde`
//! attributes and their doc-comments, so a term defined on a wire type reaches
//! the web with it; this file only fixes their order. Without
//! `TYPES_GEN_OUT` the test is a no-op, so `cargo nextest run --features ts`
//! stays read-only.

use std::fmt::Write as _;

use ts_rs::{Config, TS};

const HEADER: &str = "// @generated from crates/nit-types by `nix run .#gen-types` — DO NOT EDIT.\n\
         // Change the Rust wire types, then regenerate.\n\n\
         /**\n * A thread of a change (`ChangeThread`).\n */\n\
         export type ChangeThread = Thread<number, Anchor>;\n\n";

#[test]
fn write_wire_types() {
    let Some(path) = std::env::var_os("TYPES_GEN_OUT") else {
        return;
    };
    let config = Config::from_env();
    let mut out = String::from(HEADER);
    macro_rules! emit {
        ($($t:ty),* $(,)?) => {$({
            if let Some(docs) = <$t as TS>::docs() {
                out.push_str(&docs);
            }
            out.push_str("export ");
            out.push_str(&<$t as TS>::decl(&config));
            out.push_str("\n\n");
        })*};
    }
    emit!(
        crate::domain::ChangeId,
        crate::domain::Sha,
        crate::domain::RevisionNumber,
        crate::domain::ChangeVersion,
        crate::domain::ChangeNumber,
        crate::domain::Side,
        crate::domain::Verdict,
        crate::domain::Decision,
        crate::domain::ChangeStatus,
        crate::domain::GraphSection,
        crate::domain::FileStatus,
        crate::domain::LineKind,
        crate::domain::Whitespace,
        crate::domain::LifecycleAction,
        crate::domain::Tags,
        crate::health::Health,
        crate::repos::Repo,
        crate::repos::RepoList,
        crate::graph::ChangeGraph,
        crate::graph::GraphNode,
        crate::graph::HistoryCommit,
        crate::graph::RepoHistory,
        crate::changes::ChangeList,
        crate::changes::ChangeQuery,
        crate::changes::ChangeDetail,
        crate::changes::ChangeDrafts,
        crate::changes::Revision,
        crate::domain::DraftDecision,
        crate::domain::PortedComment,
        crate::domain::CommentRange,
        crate::domain::Draft,
        crate::comments::NewDraft,
        crate::comments::EditDraft,
        crate::diff::Diff,
        crate::diff::DiffFile,
        crate::diff::FileLines,
        crate::diff::Hunk,
        crate::diff::Line,
        crate::decisions::BatchSubmitResult,
        crate::decisions::SubmitError,
        crate::changes::TagList,
        crate::domain::RevisionPayload,
        crate::domain::TagsPayload,
        crate::domain::ReviewPayload,
        crate::domain::CommentInput,
        crate::domain::LifecyclePayload,
        crate::domain::AttachPayload,
        crate::domain::LogPayload,
        crate::domain::LogEntry,
        crate::events::Subscription,
        crate::events::StreamMessage,
        crate::events::Start,
        crate::domain::Lifecycle,
        crate::domain::Writer,
        crate::domain::Anchor,
        crate::domain::LogAnchor,
        crate::domain::FileAnchor,
        crate::domain::Shape,
        crate::domain::Rect,
        crate::domain::ElementPath,
        crate::domain::AttachmentHash,
        crate::domain::AttachmentName,
        crate::domain::AttachmentProjection,
        crate::domain::EffectiveAttachment,
        crate::domain::RevisionProjection,
        crate::domain::Comment,
        crate::domain::Thread<(), ()>,
        crate::domain::ReviewProjection,
        crate::domain::ChangeProjection,
    );
    for (name, value) in [
        ("diff::COMMIT_MSG_PATH", crate::diff::COMMIT_MSG_PATH),
        ("diff::ATTACHMENT_PREFIX", crate::diff::ATTACHMENT_PREFIX),
    ] {
        let short = name.rsplit("::").next().unwrap_or(name);
        write!(
            out,
            "/** `crate::{name}`. */\nexport const {short} = {value:?};\n\n"
        )
        .unwrap();
    }
    std::fs::write(path, out).expect("write types.gen.ts");
}
