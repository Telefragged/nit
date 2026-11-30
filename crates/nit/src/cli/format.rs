//! Display helpers shared by 2+ commands.
//!
//! One-line digests of log entries and tag selections, plus the
//! `--change` / `--change-id` selector flattened into every change-scoped
//! Args struct.

use anyhow::{Result, bail};

use nit_types::domain::ChangeId;
use nit_types::domain::ChangeNumber;
use nit_types::domain::ChangeProjection;
use nit_types::domain::FileAnchor;
use nit_types::domain::LogAnchor;
use nit_types::domain::Shape;
use nit_types::domain::Tags;
use nit_types::domain::Thread;
use nit_types::domain::{CommentInput, CommentTarget, LogEntry, LogPayload};

use crate::gitscan::short_sha;
use nit_types::domain::subject_of;

use super::client::Client;
use super::resolve::resolve_change;
use super::snippet::Sources;

/// The shared `--change` / `--change-id` selector for change-scoped commands.
#[derive(clap::Args)]
pub struct ChangeTarget {
    /// The change, by its number.
    #[arg(
        long,
        conflicts_with = "change_id",
        required_unless_present = "change_id"
    )]
    pub change: Option<ChangeNumber>,
    /// The change, by its `Change-Id:` trailer.
    #[arg(long)]
    pub change_id: Option<String>,
}

impl ChangeTarget {
    /// Resolves to a change number, querying the server for a `Change-Id:`.
    pub(crate) fn resolve(&self, client: &Client) -> Result<ChangeNumber> {
        match (self.change, self.change_id.as_deref()) {
            (Some(number), _) => Ok(number),
            (None, Some(id)) => resolve_change(client, id),
            (None, None) => bail!("pass --change <number> or --change-id <Change-Id>"),
        }
    }
}

/// The opt-in terse form (`--oneline`).
///
/// One whitespace-separated line per entry keyed by its `position`.
pub(crate) fn print_oneline_entries(entries: &[LogEntry]) {
    for e in entries {
        println!(
            "position {}  {}  {}",
            e.position,
            e.payload.kind().as_str(),
            entry_summary(e)
        );
    }
}

/// One-line digest of a log entry.
fn entry_summary(entry: &LogEntry) -> String {
    let change = entry.change_number;
    match &entry.payload {
        LogPayload::Revision(p) => {
            format!("change {change} new revision {}", short_sha(&p.commit_sha))
        }
        LogPayload::Review(p) => format!(
            "reviewer {} on change {change} r{} ({} comment(s))",
            p.verdict.as_str(),
            p.revision,
            p.comments.len()
        ),
        LogPayload::Comment(c) => match c.thread_id() {
            Some(thread) => format!("author commented on thread {thread} (change {change})"),
            None => format!("author opened a thread on change {change}"),
        },
        LogPayload::Lifecycle(p) => format!("change {change} {}", p.action.as_str()),
        LogPayload::Tags(p) => format!("change {change} tagged ({})", p.tags.len()),
        LogPayload::Attach(p) => format!("change {change} {} attached {}", p.version, p.name),
    }
}

/// The digest of the changes a tag selects.
///
/// Prints one `tag key=value` line per selecting tag, then one aligned
/// line per change: `number change_id status rN Nu subject`. The changes stay in
/// the server's order, ascending by change number. The number is the one
/// `nit comment --change` takes. `status` is the change's status at its
/// latest revision and `Nu` its unresolved threads over every revision.
pub(crate) fn tagged_digest(tags: &Tags, changes: &[ChangeProjection]) -> String {
    use std::fmt::Write;
    let (cells, subjects): (Vec<[String; 5]>, Vec<String>) = changes
        .iter()
        .map(|c| {
            let revision = c.latest_revision_number();
            let cells = [
                c.id.to_string(),
                short_change_id(&c.change_id),
                c.current_status().as_str().to_string(),
                format!("r{revision}"),
                format!("{}u", c.unresolved()),
            ];
            (cells, c.subject_at(revision))
        })
        .unzip();
    let inf = "write to String is infallible";
    let mut out = String::new();
    for tag in tags.spelled() {
        writeln!(out, "tag {tag}").expect(inf);
    }
    let widths = column_widths(&cells);
    for (cols, subject) in cells.iter().zip(&subjects) {
        writeln!(out, "{}", aligned_row(cols, widths, subject)).expect(inf);
    }
    out
}

/// The max display width of each column across `rows`, for space alignment.
pub(crate) fn column_widths<const N: usize>(rows: &[[String; N]]) -> [usize; N] {
    let mut widths = [0usize; N];
    for row in rows {
        for (width, cell) in widths.iter_mut().zip(row) {
            *width = (*width).max(cell.chars().count());
        }
    }
    widths
}

/// One aligned row: the fixed cells, then the free-form `tail` field.
///
/// Each fixed cell is padded to its column width and two-space separated.
pub(crate) fn aligned_row<const N: usize>(
    cells: &[String; N],
    widths: [usize; N],
    tail: &str,
) -> String {
    let body = cells
        .iter()
        .zip(widths)
        .map(|(cell, width)| format!("{cell:<width$}"))
        .collect::<Vec<_>>()
        .join("  ");
    format!("{body}  {tail}")
}

pub(crate) fn short_change_id(change_id: &ChangeId) -> String {
    change_id.as_str().chars().take(8).collect()
}

pub(crate) fn print_opened<I: std::fmt::Display, A>(thread: &Thread<I, A>, on: &str, place: &str) {
    let state = thread_state(thread.resolved);
    println!("opened thread {} on {on}  {place}  {state}", thread.id);
}

pub(crate) fn print_replied<I: std::fmt::Display, A>(thread: &Thread<I, A>, on: &str) {
    let state = thread_state(thread.resolved);
    println!("replied on thread {} ({on})  {state}", thread.id);
}

pub(crate) fn thread_state(resolved: bool) -> &'static str {
    if resolved { "resolved" } else { "open" }
}

/// The multi-line rendering of one log entry (no trailing blank line).
///
/// A pure function of that entry and the `sources` it quotes, so it
/// reconstructs nothing the entry does not carry: a `revision` entry shows
/// no revision number, and a reply specifies only its thread.
fn render_entry(entry: &LogEntry, sources: &Sources) -> String {
    let position = entry.position;
    let change = entry.change_number;
    match &entry.payload {
        LogPayload::Revision(p) => format!(
            "change {change}  position {position}  revision {}  {}",
            short_sha(&p.commit_sha),
            subject_of(&p.message),
        ),
        LogPayload::Tags(p) => {
            let mut out = format!("change {change}  position {position}  tags");
            for (key, value) in p.tags.iter() {
                out.push('\n');
                out.push_str(&indent(&format!("{key}: {value}"), 4));
            }
            out
        }
        LogPayload::Attach(p) => format!(
            "change {change}  position {position}  {}  attach {}  {}",
            p.version, p.name, p.hash,
        ),
        LogPayload::Review(p) => {
            let mut out = format!(
                "change {change}  position {position}  r{}  reviewer: {}",
                p.revision,
                p.verdict.as_str()
            );
            if !p.message.is_empty() {
                out.push('\n');
                out.push_str(&indent(&p.message, 4));
            }
            for c in &p.comments {
                out.push('\n');
                out.push_str(&render_comment(c, sources.quote(change, c)));
            }
            out
        }
        LogPayload::Comment(c) => {
            let (anchor, body) = shown(c, sources.quote(change, c));
            let head = match comment_target(c.thread_id(), anchor) {
                Some(target) => {
                    format!("change {change}  position {position}  comment on {target}")
                }
                None => format!("change {change}  position {position}  comment"),
            };
            format!("{head}\n{}", indent(&body, 4))
        }
        LogPayload::Lifecycle(p) => match &p.message {
            Some(m) if !m.is_empty() => {
                format!(
                    "change {change}  position {position}  {}: {m}",
                    p.action.as_str()
                )
            }
            _ => format!(
                "change {change}  position {position}  {}",
                p.action.as_str()
            ),
        },
    }
}

/// One comment inside a `review`: `t<id>  <anchor>  [resolved]`.
///
/// The body follows on its own line indented one level deeper. The anchor
/// shows only when this entry opened the thread; a reply carries none.
fn render_comment(c: &CommentInput, quote: Option<String>) -> String {
    let resolved = if c.resolved() == Some(true) {
        "  [resolved]"
    } else {
        ""
    };
    let (anchor, body) = shown(c, quote);
    let thread = c.thread_id();
    comment_block(
        thread.as_ref().map(|id| id as &dyn std::fmt::Display),
        anchor.map(anchor_label).as_deref(),
        resolved,
        &body,
    )
}

pub(crate) fn comment_block(
    thread: Option<&dyn std::fmt::Display>,
    label: Option<&str>,
    state: &str,
    body: &str,
) -> String {
    let thread = thread.map_or(String::new(), |id| format!("t{id}"));
    let label = label.map_or(String::new(), |label| format!("  {label}"));
    format!("    {thread}{label}{state}\n{}", indent(body, 8))
}

/// The anchor label and the body that a comment shows.
///
/// A `quote` of the anchored lines contains both, so it replaces the label
/// and the body.
fn shown(c: &CommentInput, quote: Option<String>) -> (Option<&LogAnchor>, String) {
    if let Some(quote) = quote {
        return (None, quote);
    }
    let anchor = match c.target() {
        CommentTarget::Open { anchor, .. } => Some(anchor),
        CommentTarget::Reply { .. } => None,
    };
    (anchor, c.body().to_owned())
}

/// The `thread N (location)` target of an author `comment` entry.
fn comment_target(thread_id: Option<u64>, anchor: Option<&LogAnchor>) -> Option<String> {
    let tid = thread_id?;
    Some(match anchor {
        Some(anchor) => format!("thread {tid} ({})", anchor_label(anchor)),
        None => format!("thread {tid}"),
    })
}

/// The anchor label.
pub(crate) fn anchor_label(anchor: &LogAnchor) -> String {
    match anchor {
        LogAnchor::Change => "(change-level)".to_string(),
        LogAnchor::File { path, anchor, .. } => match anchor {
            FileAnchor::File => path.clone(),
            FileAnchor::Line(line) => format!("{path}:{line}"),
            FileAnchor::Range(r) => format!(
                "{path}:{}:{}-{}:{}",
                r.start_line(),
                r.start_char(),
                r.end_line(),
                r.end_char()
            ),
            FileAnchor::Region(Shape::Rect(r)) => {
                format!("{path}@{},{} {}x{}", r.x(), r.y(), r.width(), r.height())
            }
            FileAnchor::Element(element) => format!("{path}#{element}"),
        },
    }
}

/// Prefix every line of `text` with `n` spaces.
fn indent(text: &str, n: usize) -> String {
    let pad = " ".repeat(n);
    text.lines()
        .map(|line| format!("{pad}{line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Prints each entry's rich rendering, a blank line between entries.
pub(crate) fn print_entries(entries: &[LogEntry], sources: &Sources) {
    let text = render_entries(entries, sources);
    if !text.is_empty() {
        println!("{text}");
    }
}

/// The full rendering of the entries, one blank line between them.
pub(crate) fn render_entries(entries: &[LogEntry], sources: &Sources) -> String {
    entries
        .iter()
        .map(|entry| render_entry(entry, sources))
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use nit_types::domain::RevisionNumber;

    use nit_types::domain::CommentRange;
    use nit_types::domain::{Sha, Tag};

    #[test]
    fn anchor_label_spells_a_region_and_an_element() {
        use nit_types::domain::{ElementPath, Rect, Side};
        let file = |path: &str, anchor| LogAnchor::File {
            path: path.into(),
            side: Side::New,
            anchor,
        };
        let rect = Rect::new(10, 20, 40, 30).expect("a rectangle");
        let element = ElementPath::new("/html/body/div[2]").expect("an element path");
        assert_eq!(
            anchor_label(&file("ui.png", FileAnchor::Region(Shape::Rect(rect)))),
            "ui.png@10,20 40x30"
        );
        assert_eq!(
            anchor_label(&file("page.html", FileAnchor::Element(element))),
            "page.html#/html/body/div[2]"
        );
    }

    #[test]
    fn entry_summary_digests_each_kind() {
        use nit_types::domain::{CommentInput, ReviewPayload, RevisionPayload};
        use nit_types::domain::{LifecycleAction, Verdict};
        let entry = |payload| LogEntry {
            change_number: ChangeNumber::new(7),
            position: 0,
            created_at: String::new(),
            payload,
        };
        let comment = || {
            CommentInput::open(RevisionNumber::new(0), LogAnchor::Change, "x".into(), None)
                .expect("a comment with a body")
        };
        let revision = entry(LogPayload::Revision(RevisionPayload {
            commit_sha: Sha::new("abcdef0123456789000000000000000000000000").expect("valid sha"),
            parent_sha: Sha::new("0000000000000000000000000000000000000000").expect("valid sha"),
            fork_sha: Sha::new("0000000000000000000000000000000000000000").expect("valid sha"),
            message: String::new(),
            resets_status: true,
        }));
        assert_eq!(
            entry_summary(&revision),
            "change 7 new revision abcdef012345"
        );
        let review = entry(LogPayload::Review(ReviewPayload {
            revision: RevisionNumber::new(2),
            verdict: Verdict::RequestChanges,
            message: String::new(),
            comments: vec![comment(), comment()],
        }));
        assert_eq!(
            entry_summary(&review),
            "reviewer request_changes on change 7 r2 (2 comment(s))"
        );
        let opened = entry(LogPayload::Comment(comment()));
        assert_eq!(entry_summary(&opened), "author opened a thread on change 7");
        let life = entry(LogPayload::lifecycle(LifecycleAction::Merged, None, None));
        assert_eq!(entry_summary(&life), "change 7 merged");
    }

    #[test]
    fn log_render_review_and_revision() {
        use nit_types::domain::{CommentInput, ReviewPayload, RevisionPayload};
        use nit_types::domain::{Side, Verdict};
        let entry = |change_number, position, payload| LogEntry {
            change_number,
            position,
            created_at: String::new(),
            payload,
        };
        let opening = |tid, anchor, resolved, body: &str| {
            let mut comment =
                CommentInput::open(RevisionNumber::new(2), anchor, body.to_string(), resolved)
                    .expect("a comment with a body");
            comment.assign_thread_id(tid);
            comment
        };
        let queue = |anchor| LogAnchor::File {
            path: "src/queue.rs".into(),
            side: Side::New,
            anchor,
        };
        let review = entry(
            ChangeNumber::new(42),
            5,
            LogPayload::Review(ReviewPayload {
                revision: RevisionNumber::new(2),
                verdict: Verdict::RequestChanges,
                message: "Cover one.\nCover two.".to_string(),
                comments: vec![
                    opening(3, LogAnchor::Change, None, "Change-level question?"),
                    opening(4, queue(FileAnchor::Line(42)), None, "Bounded channel."),
                    opening(
                        5,
                        queue(FileAnchor::Range(
                            CommentRange::new(42, 8, 42, 30).expect("a forward range"),
                        )),
                        Some(true),
                        "Overflow on 32-bit.",
                    ),
                ],
            }),
        );
        assert_eq!(
            render_entry(&review, &Sources::default()),
            "change 42  position 5  r2  reviewer: request_changes\n\
             \x20   Cover one.\n\
             \x20   Cover two.\n\
             \x20   t3  (change-level)\n\
             \x20       Change-level question?\n\
             \x20   t4  src/queue.rs:42\n\
             \x20       Bounded channel.\n\
             \x20   t5  src/queue.rs:42:8-42:30  [resolved]\n\
             \x20       Overflow on 32-bit."
        );

        let revision = |position, sha: &str, msg: &str| {
            entry(
                ChangeNumber::new(42),
                position,
                LogPayload::Revision(RevisionPayload {
                    commit_sha: Sha::new(sha).expect("valid sha"),
                    parent_sha: Sha::new("0000000000000000000000000000000000000000")
                        .expect("valid sha"),
                    fork_sha: Sha::new("0000000000000000000000000000000000000000")
                        .expect("valid sha"),
                    message: msg.to_string(),
                    resets_status: true,
                }),
            )
        };
        assert_eq!(
            render_entry(
                &revision(
                    0,
                    "abcdef0123456789000000000000000000000000",
                    "queue: first\n\nbody"
                ),
                &Sources::default()
            ),
            "change 42  position 0  revision abcdef012345  queue: first"
        );
        assert_eq!(
            render_entry(
                &revision(
                    6,
                    "1234567890abcdef000000000000000000000000",
                    "queue: second"
                ),
                &Sources::default()
            ),
            "change 42  position 6  revision 1234567890ab  queue: second"
        );
    }

    #[test]
    fn tagged_digest_lists_changes_by_number_at_their_latest_revision() {
        use nit_types::domain::{Anchor, ChangeThread, Lifecycle, RevisionProjection};
        let revision = |number: u64, message: &str| RevisionProjection {
            number: RevisionNumber::new(number),
            commit_sha: Sha::new("0000000000000000000000000000000000000000").expect("valid sha"),
            parent_sha: Sha::new("0000000000000000000000000000000000000000").expect("valid sha"),
            fork_sha: Sha::new("0000000000000000000000000000000000000000").expect("valid sha"),
            message: message.to_string(),
            resets_status: true,
            created_at: String::new(),
            attachments: vec![],
            base_attachments: vec![],
        };
        let thread = |revision: u64, resolved: bool| ChangeThread {
            id: 0,
            anchor: Anchor::Change {
                revision: RevisionNumber::new(revision),
            },
            resolved,
            comments: vec![],
        };
        let change = |id: u64, key: &str, revisions: Vec<RevisionProjection>, threads| {
            let mut c = ChangeProjection::new(
                ChangeNumber::new(id),
                1,
                ChangeId::new(key).expect("valid change id"),
            );
            c.revisions = revisions;
            c.threads = threads;
            c
        };
        let mut merged = change(
            2,
            "Iabcdef0123456000000000000000000000000000",
            vec![revision(0, "web: render")],
            vec![],
        );
        merged.lifecycle = Lifecycle::Merged;
        let changes = vec![
            merged,
            change(
                12,
                "I0123456789abc000000000000000000000000000",
                vec![
                    revision(0, "old"),
                    revision(1, "server: add health\n\nbody"),
                ],
                vec![thread(0, false), thread(1, false), thread(1, true)],
            ),
        ];
        // The count spans every revision: the open thread on revision 0
        // counts with the one on revision 1.
        let tags: Tags = [Tag::new("branch", "track/a").expect("valid tag")]
            .into_iter()
            .collect();
        assert_eq!(
            tagged_digest(&tags, &changes),
            "tag branch=track/a\n\
             2   Iabcdef0  merged   r0  0u  web: render\n\
             12  I0123456  pending  r1  2u  server: add health\n"
        );
    }
}
