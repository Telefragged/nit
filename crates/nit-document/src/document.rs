use std::cell::LazyCell;
use std::collections::HashMap;
use std::ops::Range;

use loro::cursor::{Cursor, Side};
use loro::{
    ContainerID, ContainerTrait, Counter, ExpandType, ExportMode, Frontiers, ID, Lamport, LoroDoc,
    LoroList, LoroMap, LoroText, LoroValue, PeerID, StyleConfig, TextDelta, ValueOrContainer,
    VersionVector,
};
use nit_types::diff::Line;
use nit_types::domain::{Comment, LineKind, Thread, Writer};
use serde::{Deserialize, Serialize};
use similar::{ChangeTag, DiffTag, TextDiff};

const TEXT: &str = "text";
const WRITERS: &str = "writers";
const THREADS: &str = "threads";
const START: &str = "start";
const END: &str = "end";
const VERSION: &str = "version";
const MARKED: &str = "marked";
const RESOLVED: &str = "resolved";
const COMMENTS: &str = "comments";
const BODY: &str = "body";

/// One replica of a document.
///
/// Writers edit a replica through [`Document::editor`]. Replicas
/// exchange what they lack with [`Document::updates_since`] and
/// [`Document::merge`], in any order and any number of times, and then
/// have equal texts.
pub struct Document {
    doc: LoroDoc,
}

/// A replica with the writer that edits it.
pub struct Editor<'a> {
    document: &'a mut Document,
    writer: Writer,
}

impl Default for Document {
    fn default() -> Document {
        Document::new()
    }
}

/// A point in the history of a document: the edits that a replica
/// contains. Its text form is the last edit of each concurrent branch,
/// for example `41@7`, or `-` for a document with no edit.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(type = "string"))]
pub struct Version(Frontiers);

/// A string that is not a [`Version`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0:?} is not a document version")]
pub struct VersionError(String);

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut ids: Vec<ID> = self.0.iter().collect();
        if ids.is_empty() {
            return f.write_str("-");
        }
        ids.sort();
        let ids: Vec<String> = ids
            .iter()
            .map(|id| format!("{}@{}", id.counter, id.peer))
            .collect();
        f.write_str(&ids.join(","))
    }
}

impl std::str::FromStr for Version {
    type Err = VersionError;

    fn from_str(s: &str) -> Result<Version, VersionError> {
        if s == "-" {
            return Ok(Version(Frontiers::default()));
        }
        s.split(',')
            .map(|id| {
                let (counter, peer) = id.split_once('@')?;
                Some(ID::new(peer.parse().ok()?, counter.parse().ok()?))
            })
            .collect::<Option<Vec<ID>>>()
            .map(|ids| Version(Frontiers::from(ids)))
            .ok_or_else(|| VersionError(s.to_owned()))
    }
}

impl TryFrom<String> for Version {
    type Error = VersionError;

    fn try_from(s: String) -> Result<Version, VersionError> {
        s.parse()
    }
}

impl Serialize for Version {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

/// The edits that one replica has and another lacks, as bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Update(Vec<u8>);

impl Update {
    #[must_use]
    pub fn from_bytes(bytes: Vec<u8>) -> Update {
        Update(bytes)
    }

    #[must_use]
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

/// The bytes are not a snapshot of a document.
#[derive(Debug, thiserror::Error)]
#[error("the bytes are not a document snapshot: {0}")]
pub struct LoadError(String);

/// The bytes are not an update of a document.
#[derive(Debug, thiserror::Error)]
#[error("the bytes are not a document update: {0}")]
pub struct MergeError(String);

/// The version is not a version of this document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the version is not a version of this document")]
pub struct UnknownVersion;

/// The range of a splice ends after the text, which has `len`
/// characters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the range ends after the text, which has {len} characters")]
pub struct SpliceError {
    pub len: usize,
}

/// Why [`Editor::replace`] changed nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ReplaceError {
    #[error("the text to replace is empty")]
    Empty,
    #[error("the text to replace does not occur in the document")]
    NotFound,
    #[error("the text to replace occurs {0} times in the document")]
    Ambiguous(usize),
}

/// Why an edit of the threads changed nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ThreadError {
    #[error("the range is empty")]
    EmptyRange,
    #[error("the range is outside the text")]
    RangeOutsideText,
    #[error("the comment is empty")]
    EmptyComment,
    #[error("the document has no such thread")]
    UnknownThread,
    #[error("the version is not a version of this document")]
    UnknownVersion,
}

/// The identity of a [`DocumentThread`] in its document. Its text form is the
/// edit that started the thread, for example `41@7`.
///
/// ```rust
/// use nit_document::ThreadId;
///
/// let id: ThreadId = "41@7".parse().unwrap();
/// assert_eq!(id.to_string(), "41@7");
/// assert!("41".parse::<ThreadId>().is_err());
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(try_from = "String")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(type = "string"))]
pub struct ThreadId(ID);

/// A string that is not a [`ThreadId`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0:?} is not the id of a thread")]
pub struct ThreadIdError(String);

impl std::fmt::Display for ThreadId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}@{}", self.0.counter, self.0.peer)
    }
}

impl std::str::FromStr for ThreadId {
    type Err = ThreadIdError;

    fn from_str(s: &str) -> Result<ThreadId, ThreadIdError> {
        s.split_once('@')
            .and_then(|(counter, peer)| Some(ID::new(peer.parse().ok()?, counter.parse().ok()?)))
            .map(ThreadId)
            .ok_or_else(|| ThreadIdError(s.to_owned()))
    }
}

impl TryFrom<String> for ThreadId {
    type Error = ThreadIdError;

    fn try_from(s: String) -> Result<ThreadId, ThreadIdError> {
        s.parse()
    }
}

impl Serialize for ThreadId {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

/// A place in a text: a line, and a character in that line. Both count
/// from 0, and a character is a Unicode scalar value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TextPosition {
    pub line: usize,
    pub character: usize,
}

/// A range of a text, from `start` to `end`, without the character
/// at `end`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TextRange {
    pub start: TextPosition,
    pub end: TextPosition,
}

/// The place of a thread: a range of the text at one version of the
/// document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ThreadAnchor {
    /// A version of the document. A replica with the thread contains it.
    pub version: Version,
    pub range: TextRange,
}

/// A thread of a document: comments on a range of its text.
///
/// A thread is part of the document: a replica stores it with the text,
/// and an update contains it.
pub type DocumentThread = Thread<ThreadId, ThreadAnchor>;

/// A thread with its range in one text of its document. The range
/// contains the characters of the thread that the text has. It is
/// `None` when the text has none of them.
pub type PlacedThread = Thread<ThreadId, Option<TextRange>>;

impl TextRange {
    /// The range of the characters from `start` to `end` of `text`. An
    /// offset counts Unicode scalar values.
    #[must_use]
    pub fn of(text: &str, start: usize, end: usize) -> TextRange {
        TextRange {
            start: TextPosition::of(text, start),
            end: TextPosition::of(text, end),
        }
    }

    /// The offsets of the start and the end of this range in `text`, or
    /// `None` when `text` has no such place.
    #[must_use]
    pub fn offsets_in(self, text: &str) -> Option<(usize, usize)> {
        Some((self.start.offset_in(text)?, self.end.offset_in(text)?))
    }
}

impl TextPosition {
    /// The place of the character at `offset` in `text`, or of the end
    /// of `text`. An offset counts Unicode scalar values.
    #[must_use]
    pub fn of(text: &str, offset: usize) -> TextPosition {
        text.chars().take(offset).fold(
            TextPosition {
                line: 0,
                character: 0,
            },
            |at, c| {
                if c == '\n' {
                    TextPosition {
                        line: at.line + 1,
                        character: 0,
                    }
                } else {
                    TextPosition {
                        character: at.character + 1,
                        ..at
                    }
                }
            },
        )
    }

    /// The offset of this place in `text`, or `None` when `text` has no
    /// such place.
    #[must_use]
    pub fn offset_in(self, text: &str) -> Option<usize> {
        let mut offset = 0;
        for (n, line) in text.split('\n').enumerate() {
            let len = line.chars().count();
            if n == self.line {
                return (self.character <= len).then_some(offset + self.character);
            }
            offset += len + 1;
        }
        None
    }
}

/// One run of lines that differs between two versions of the text.
///
/// Lines count from 0, and each line includes its line break.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edit {
    /// The line of the old text where `removed` starts.
    pub old_line: usize,
    pub removed: Vec<String>,
    /// The line of the new text where `added` starts.
    pub new_line: usize,
    pub added: Vec<String>,
}

/// The edits of one run: the runs of lines that differ between the text
/// before the run and the text after it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunEdits {
    pub writer: Writer,
    pub edits: Vec<Edit>,
}

/// One version in the history of a document: a sequence of edits by one
/// writer, with no edit of the other writer between them.
///
/// [`Document::runs`] puts every edit of a document in one order, in
/// which each edit follows the edits that its writer had seen. Concurrent
/// edits take the order of their logical clocks, so every replica with
/// the same edits has the same runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Run {
    pub writer: Writer,
    /// The version after the last edit of the run. It contains every
    /// edit of this run and of the runs before it.
    pub version: Version,
    /// The time of the last edit of the run, in RFC 3339, from the clock
    /// of its replica.
    pub at: String,
}

impl Document {
    /// A replica of an empty document.
    #[must_use]
    pub fn new() -> Document {
        let doc = LoroDoc::new();
        doc.set_record_timestamp(true);
        doc.set_change_merge_interval(0);
        doc.config_default_text_style(Some(StyleConfig {
            expand: ExpandType::None,
        }));
        Document { doc }
    }

    /// This replica, for `writer` to edit.
    #[must_use]
    pub fn editor(&mut self, writer: Writer) -> Editor<'_> {
        Editor {
            document: self,
            writer,
        }
    }

    /// A replica of the document in `snapshot`, which
    /// [`Document::save`] wrote.
    ///
    /// # Errors
    ///
    /// [`LoadError`] if the bytes are not a snapshot.
    ///
    /// # Panics
    ///
    /// If the snapshot contains an edit of no writer.
    pub fn load(snapshot: &[u8]) -> Result<Document, LoadError> {
        let document = Document::new();
        document
            .doc
            .import(snapshot)
            .map_err(|error| LoadError(error.to_string()))?;
        document.assert_writers();
        Ok(document)
    }

    /// The whole document with its history, as bytes for
    /// [`Document::load`].
    ///
    /// # Panics
    ///
    /// If Loro returns an error when it encodes the snapshot, for example
    /// because a block of the history that [`Document::load`] or
    /// [`Document::merge`] took in is corrupt.
    #[must_use]
    pub fn save(&self) -> Vec<u8> {
        self.doc
            .export(ExportMode::Snapshot)
            .expect("Loro encodes a snapshot of every document")
    }

    /// The Markdown text of the document.
    #[must_use]
    pub fn text(&self) -> String {
        self.content().to_string()
    }

    /// The edits that this replica contains.
    #[must_use]
    pub fn version(&self) -> Version {
        Version(self.doc.oplog_frontiers())
    }

    /// The edits that this replica has and a replica at `version` lacks.
    /// For a version with an edit that this replica lacks, the update
    /// contains every edit of this replica.
    ///
    /// # Panics
    ///
    /// If Loro returns an error when it encodes the update, for example
    /// because a block of the history that [`Document::load`] or
    /// [`Document::merge`] took in is corrupt.
    #[must_use]
    pub fn updates_since(&self, version: &Version) -> Update {
        Update(
            self.doc
                .export(ExportMode::updates_owned(
                    self.vector(version).unwrap_or_default(),
                ))
                .expect("Loro encodes the updates of every document"),
        )
    }

    /// Takes in the edits of another replica. A merge of edits that this
    /// replica already has changes nothing.
    ///
    /// # Errors
    ///
    /// [`MergeError`] if the bytes are not an update.
    ///
    /// # Panics
    ///
    /// If the update contains an edit of no writer. Merge into a replica
    /// that is safe to drop.
    pub fn merge(&mut self, update: &Update) -> Result<(), MergeError> {
        self.doc
            .import(&update.0)
            .map_err(|error| MergeError(error.to_string()))?;
        self.assert_writers();
        Ok(())
    }

    /// The version that contains the edits of `writer` and the edits
    /// that those depend on, and no other edit.
    ///
    /// # Panics
    ///
    /// If Loro returns no version vector for the last edits of the
    /// replica, which its own version vector lists.
    #[must_use]
    pub fn last_edit_by(&self, writer: Writer) -> Version {
        let writers = self.writers();
        let ids: Vec<ID> = self
            .doc
            .oplog_vv()
            .iter()
            .filter(|(peer, counter)| **counter > 0 && writers.get(*peer) == Some(&writer))
            .map(|(peer, counter)| ID::new(*peer, counter - 1))
            .collect();
        let vector = self
            .doc
            .frontiers_to_vv(&Frontiers::from(ids))
            .expect("the replica has these edits");
        Version(self.doc.vv_to_frontiers(&vector))
    }

    /// The history of the document as runs, the oldest first. The text
    /// before the first run is the empty text, at version `-`. The
    /// version of the last run is [`Document::version`].
    ///
    /// # Panics
    ///
    /// If the replica contains an edit of no writer, or an edit with a
    /// time outside the range of [`jiff::Timestamp`], or if Loro returns
    /// no change for an edit that its version vector lists.
    #[must_use]
    pub fn runs(&self) -> Vec<Run> {
        let writers = self.writers();
        let run = |writer: Writer, reached: &VersionVector, at: i64| Run {
            writer,
            version: Version(self.doc.vv_to_frontiers(reached)),
            at: time(at),
        };
        let mut runs = Vec::new();
        let mut reached = VersionVector::default();
        let mut open: Option<(Writer, i64)> = None;
        for span in self.spans_in_causal_order() {
            let writer = writers[&span.peer];
            let mut at = span.at;
            match open {
                Some((last, before)) if last == writer => at = at.max(before),
                Some((last, before)) => runs.push(run(last, &reached, before)),
                None => {}
            }
            reached.insert(span.peer, span.end);
            open = Some((writer, at));
        }
        runs.extend(open.map(|(writer, at)| run(writer, &reached, at)));
        runs
    }

    /// The threads of the document, the oldest first.
    #[must_use]
    pub fn threads(&self) -> Vec<DocumentThread> {
        self.threads_where(
            |_| true,
            |id, map| self.stored_anchor(id, map),
            |_| true,
            |_| false,
        )
    }

    /// The open threads on the text at `version`, with their ranges in
    /// that text, in the order of the ranges. The threads with no range
    /// are last. The current state of a thread selects it, for every
    /// `version`, and each thread has its current comments. A thread on
    /// text that a writer inserted after `version` is absent.
    ///
    /// # Errors
    ///
    /// [`UnknownVersion`] if this replica lacks an edit of `version`.
    pub fn open_threads_at(&self, version: &Version) -> Result<Vec<PlacedThread>, UnknownVersion> {
        let on = self.at(version)?;
        let content = on.get_text(TEXT);
        let text = content.to_string();
        let place = places(&text);
        let current = *version == self.version();
        let marks = LazyCell::new(|| marks(&content));
        let mut threads = self.threads_where(
            |map| !resolved_of(map),
            |id, map| {
                let (start, end) = if current && is_set(map, MARKED) {
                    marks
                        .get(&mark_key(id))
                        .map_or((0, 0), |mark| cut_to_cursors(&content, map, mark))
                } else {
                    positions(&on, map)?
                };
                Some((start < end).then(|| TextRange {
                    start: place(start),
                    end: place(end),
                }))
            },
            |_| true,
            |_| false,
        );
        threads.sort_by_key(|thread| {
            let range = thread.anchor.map(|range| (range.start, range.end));
            (range.is_none(), range, thread.id.0)
        });
        Ok(threads)
    }

    /// The threads that `writer` changed after `version`, in the order
    /// of their ranges: each thread to which `writer` added a comment,
    /// and each thread whose state differs from its state at `version`
    /// and was last set by `writer`. Each thread contains only the
    /// comments that `writer` added after `version`.
    ///
    /// # Errors
    ///
    /// [`UnknownVersion`] if this replica lacks an edit of `version`.
    pub fn threads_since(
        &self,
        version: &Version,
        writer: Writer,
    ) -> Result<Vec<DocumentThread>, UnknownVersion> {
        let then = self.at(version)?;
        let seen = self.vector(version).ok_or(UnknownVersion)?;
        let writer_of = self.writers();
        let by_writer = |peer: &PeerID| writer_of.get(peer) == Some(&writer);
        let added = |id: ID| by_writer(&id.peer) && !seen.includes_id(id);
        Ok(self.threads_where(
            |_| true,
            |id, map| self.stored_anchor(id, map),
            added,
            |map| {
                resolved_of(map)
                    != then
                        .try_get_map(map.id())
                        .is_some_and(|old| resolved_of(&old))
                    && map
                        .get_last_editor(RESOLVED)
                        .is_some_and(|peer| by_writer(&peer))
            },
        ))
    }

    /// The anchor on the one occurrence of `of` in the text.
    ///
    /// # Errors
    ///
    /// [`ReplaceError`] if `of` is empty or does not occur exactly once.
    pub fn anchor_on(&self, of: &str) -> Result<ThreadAnchor, ReplaceError> {
        let text = self.text();
        let start = position_of(&text, of)?;
        Ok(ThreadAnchor {
            version: self.version(),
            range: TextRange::of(&text, start, start + of.chars().count()),
        })
    }

    /// Every line of the text at `to`, and every line that the text at
    /// `from` has and the text at `to` lacks, in the order of a diff.
    /// Line numbers count from 1.
    ///
    /// # Errors
    ///
    /// [`UnknownVersion`] if this replica lacks an edit of `from` or of
    /// `to`.
    pub fn lines_between(&self, from: &Version, to: &Version) -> Result<Vec<Line>, UnknownVersion> {
        let (old, new) = (self.text_at(from)?, self.text_at(to)?);
        let diff = TextDiff::from_lines(&old, &new);
        let (mut old_line, mut new_line) = (0, 0);
        Ok(diff
            .iter_all_changes()
            .map(|change| {
                let (kind, in_old, in_new) = match change.tag() {
                    ChangeTag::Equal => (LineKind::Context, true, true),
                    ChangeTag::Insert => (LineKind::Add, false, true),
                    ChangeTag::Delete => (LineKind::Del, true, false),
                };
                old_line += u64::from(in_old);
                new_line += u64::from(in_new);
                Line {
                    kind,
                    old: in_old.then_some(old_line),
                    new: in_new.then_some(new_line),
                    drift: false,
                    text: change.value().trim_end_matches('\n').to_owned(),
                }
            })
            .collect())
    }

    /// Whether this replica has every edit of `version`.
    #[must_use]
    pub fn contains(&self, version: &Version) -> bool {
        self.vector(version).is_some()
    }

    /// The text of the document at `version`.
    ///
    /// # Errors
    ///
    /// [`UnknownVersion`] if this replica lacks an edit of `version`.
    ///
    /// # Panics
    ///
    /// If Loro cannot fork the replica at `version`, for example because
    /// a block of the history is corrupt.
    pub fn text_at(&self, version: &Version) -> Result<String, UnknownVersion> {
        Ok(self.at(version)?.get_text(TEXT).to_string())
    }

    /// The edits of each run after `version` that changed the text, the
    /// oldest run first. The edits of all the runs, applied in order to
    /// the text at `version`, give the current text.
    ///
    /// # Errors
    ///
    /// [`UnknownVersion`] if this replica lacks an edit of `version`.
    ///
    /// # Panics
    ///
    /// If Loro cannot check the replica out at `version` or at a later
    /// version, for example because a block of the history is corrupt,
    /// or because the replica comes from a shallow snapshot that starts
    /// after `version`. It also panics when [`Document::runs`] does.
    pub fn edits_since(&self, version: &Version) -> Result<Vec<RunEdits>, UnknownVersion> {
        let mut reached = self.vector(version).ok_or(UnknownVersion)?;
        let then = self.doc.fork();
        let text_at = |reached: &VersionVector| {
            then.checkout(&self.doc.vv_to_frontiers(reached))
                .expect("the document keeps its full history");
            then.get_text(TEXT).to_string()
        };
        let mut before = text_at(&reached);
        let mut runs = Vec::new();
        for run in self.runs() {
            let of_run = self.vector(&run.version).ok_or(UnknownVersion)?;
            if reached.includes_vv(&of_run) {
                continue;
            }
            reached.merge(&of_run);
            let after = text_at(&reached);
            let edits = edits(&before, &after);
            if !edits.is_empty() {
                runs.push(RunEdits {
                    writer: run.writer,
                    edits,
                });
            }
            before = after;
        }
        Ok(runs)
    }
}

fn edits(old: &str, new: &str) -> Vec<Edit> {
    let diff = TextDiff::from_lines(old, new);
    let (old_lines, new_lines) = (diff.old_slices(), diff.new_slices());
    let lines =
        |lines: &[&str]| -> Vec<String> { lines.iter().map(|line| (*line).to_owned()).collect() };
    let mut edits: Vec<Edit> = Vec::new();
    let mut adjoins = false;
    // similar returns a wrong index for the side of an operation that
    // has no lines, so each range comes from the lengths.
    let (mut old_line, mut new_line) = (0, 0);
    for op in diff.ops() {
        let removed = old_line..old_line + op.old_range().len();
        let added = new_line..new_line + op.new_range().len();
        (old_line, new_line) = (removed.end, added.end);
        if op.tag() == DiffTag::Equal {
            adjoins = false;
            continue;
        }
        match edits.last_mut().filter(|_| adjoins) {
            Some(edit) => {
                edit.removed.extend(lines(&old_lines[removed]));
                edit.added.extend(lines(&new_lines[added]));
            }
            None => edits.push(Edit {
                old_line: removed.start,
                removed: lines(&old_lines[removed]),
                new_line: added.start,
                added: lines(&new_lines[added]),
            }),
        }
        adjoins = true;
    }
    edits
}

impl Document {
    #[cfg(test)]
    pub(crate) fn with_peer(self, peer: PeerID) -> Document {
        self.doc
            .set_peer_id(peer)
            .expect("the replica has no edits");
        self
    }

    fn spans_in_causal_order(&self) -> Vec<Span> {
        let mut spans: Vec<Span> = Vec::new();
        for (&peer, &end) in self.doc.oplog_vv().iter() {
            let mut counter = 0;
            while counter < end {
                let change = self
                    .doc
                    .get_change(ID::new(peer, counter))
                    .expect("the replica has every edit that it lists");
                let follows_own = change.deps.as_single() == Some(ID::new(peer, counter - 1));
                counter += Counter::try_from(change.len).expect("a counter fits its type");
                match spans.last_mut().filter(|_| follows_own) {
                    Some(span) => (span.end, span.at) = (counter, change.timestamp),
                    None => spans.push(Span {
                        lamport: change.lamport,
                        peer,
                        end: counter,
                        at: change.timestamp,
                    }),
                }
            }
        }
        spans.sort_by_key(|span| (span.lamport, span.peer));
        spans
    }

    #[cfg(test)]
    pub(crate) fn comment_0_4_0(&mut self, start: usize, end: usize, body: &str) {
        let content = self.content();
        let thread = self
            .doc
            .get_list(THREADS)
            .push_container(LoroMap::new())
            .unwrap();
        let first = content.get_cursor(start, Side::Left).unwrap().encode();
        let last = content.get_cursor(end - 1, Side::Right).unwrap().encode();
        thread.insert(START, first).unwrap();
        thread.insert(END, last).unwrap();
        let comments = thread.insert_container(COMMENTS, LoroList::new()).unwrap();
        add_comment(&comments, body);
        self.record_writer(Writer::Reviewer);
        self.doc.commit();
    }

    #[cfg(test)]
    pub(crate) fn set_time_of_next_edit(&self, seconds: i64) {
        self.doc.set_next_commit_timestamp(seconds);
    }

    fn thread_maps(&self) -> impl Iterator<Item = (ThreadId, LoroMap)> {
        let threads = self.doc.get_list(THREADS);
        (0..threads.len()).filter_map(move |n| {
            let map = threads.get(n)?.into_container().ok()?.into_map().ok()?;
            Some((ThreadId(edit_of(&map.id())?), map))
        })
    }

    fn threads_where<A>(
        &self,
        keeps: impl Fn(&LoroMap) -> bool,
        anchor_of: impl Fn(ThreadId, &LoroMap) -> Option<A>,
        keeps_comment: impl Fn(ID) -> bool,
        keeps_without_comments: impl Fn(&LoroMap) -> bool,
    ) -> Vec<Thread<ThreadId, A>> {
        let writers = self.writers();
        self.thread_maps()
            .filter(|(_, map)| keeps(map))
            .filter_map(|(id, map)| {
                let list = comments_of(&map)?;
                let comments: Vec<Comment> = (0..list.len())
                    .filter_map(|n| self.comment_of(&writers, list.get(n)?, &keeps_comment))
                    .collect();
                if comments.is_empty() && !keeps_without_comments(&map) {
                    return None;
                }
                Some(Thread {
                    id,
                    anchor: anchor_of(id, &map)?,
                    resolved: resolved_of(&map),
                    comments,
                })
            })
            .collect()
    }

    /// Puts the mark of `thread` on the characters between its cursors
    /// that the text has. From then on, the mark gives the range of the
    /// thread in the text, and no lookup of a cursor is necessary. Loro
    /// processes the history of the text again for each cursor on a
    /// deleted character, and a mark has no such cost.
    fn mark(&self, id: ThreadId, thread: &LoroMap) {
        let Some((start, end)) = positions(&self.doc, thread) else {
            return;
        };
        if start < end {
            self.content()
                .mark(start..end, &mark_key(id), true)
                .expect("the range is inside the text");
        }
        thread.insert(MARKED, true).expect("a map accepts a value");
    }

    fn mark_open_threads_without_mark(&self) {
        for (id, thread) in self.thread_maps() {
            if !resolved_of(&thread) && !is_set(&thread, MARKED) {
                self.mark(id, &thread);
            }
        }
    }

    fn record_writer(&self, writer: Writer) {
        let (writers, peer) = (self.doc.get_map(WRITERS), self.doc.peer_id().to_string());
        if writers.get(&peer).is_none() {
            writers
                .insert(&peer, writer.as_str())
                .expect("a map accepts a value");
        }
    }

    fn stored_anchor(&self, id: ThreadId, map: &LoroMap) -> Option<ThreadAnchor> {
        let version = match value_of(map, VERSION) {
            Some(LoroValue::String(version)) => version.parse().ok()?,
            _ => self.version_0_4_0(id)?,
        };
        let then = self.at(&version).ok()?;
        let (start, end) = positions(&then, map)?;
        let range = TextRange::of(&then.get_text(TEXT).to_string(), start, end.max(start));
        Some(ThreadAnchor { version, range })
    }

    /// The version of a thread that nit 0.4.0 wrote: the version before
    /// the edit that started the thread.
    fn version_0_4_0(&self, id: ThreadId) -> Option<Version> {
        let started = self.doc.get_change(id.0)?;
        Some(if started.id == id.0 {
            Version(started.deps.clone())
        } else {
            Version(Frontiers::from(ID::new(id.0.peer, id.0.counter - 1)))
        })
    }

    fn at(&self, version: &Version) -> Result<LoroDoc, UnknownVersion> {
        let vector = self.vector(version).ok_or(UnknownVersion)?;
        if vector == self.doc.oplog_vv() {
            return Ok(self.doc.clone());
        }
        Ok(self
            .doc
            .fork_at(&version.0)
            .expect("the document keeps its full history"))
    }

    fn comment_of(
        &self,
        writers: &HashMap<PeerID, Writer>,
        comment: ValueOrContainer,
        keeps: impl Fn(ID) -> bool,
    ) -> Option<Comment> {
        let comment = comment.into_container().ok()?.into_map().ok()?;
        let id = edit_of(&comment.id()).filter(|id| keeps(*id))?;
        let LoroValue::String(body) = comment.get(BODY)?.into_value().ok()? else {
            return None;
        };
        let at = self
            .doc
            .get_change(id)
            .expect("the replica has every edit that it lists")
            .timestamp;
        Some(Comment {
            writer: writers[&id.peer],
            created_at: time(at),
            body: body.to_string(),
        })
    }

    fn thread_map(&self, thread: ThreadId) -> Option<LoroMap> {
        self.thread_maps()
            .find_map(|(id, map)| (id == thread).then_some(map))
    }

    fn content(&self) -> LoroText {
        self.doc.get_text(TEXT)
    }

    fn vector(&self, version: &Version) -> Option<VersionVector> {
        self.doc.frontiers_to_vv(&version.0)
    }

    fn writers(&self) -> HashMap<PeerID, Writer> {
        let LoroValue::Map(map) = self.doc.get_map(WRITERS).get_value() else {
            return HashMap::new();
        };
        map.iter()
            .filter_map(|(peer, writer)| {
                let LoroValue::String(writer) = writer else {
                    return None;
                };
                let writer = Writer::ALL.into_iter().find(|w| *w.as_str() == **writer)?;
                Some((peer.parse().ok()?, writer))
            })
            .collect()
    }

    fn assert_writers(&self) {
        let writers = self.writers();
        for (peer, counter) in self.doc.oplog_vv().iter() {
            assert!(
                *counter == 0 || writers.contains_key(peer),
                "the document records no writer for replica {peer}"
            );
        }
    }
}

fn value_of(map: &LoroMap, key: &str) -> Option<LoroValue> {
    map.get(key)?.into_value().ok()
}

/// The offset in the text of `doc` of the cursor that `thread` stores
/// under `key`.
fn position(doc: &LoroDoc, thread: &LoroMap, key: &str) -> Option<usize> {
    let at = doc.get_cursor_pos(&cursor_of(thread, key)?).ok()?.current;
    let after = at.pos + usize::from(at.side == Side::Right);
    Some(after.min(doc.get_text(TEXT).len_unicode()))
}

fn positions(doc: &LoroDoc, thread: &LoroMap) -> Option<(usize, usize)> {
    Some((position(doc, thread, START)?, position(doc, thread, END)?))
}

fn cursor_of(thread: &LoroMap, key: &str) -> Option<Cursor> {
    let LoroValue::Binary(bytes) = value_of(thread, key)? else {
        return None;
    };
    Cursor::decode(&bytes).ok()
}

fn places(text: &str) -> impl Fn(usize) -> TextPosition {
    let breaks = text.chars().enumerate().filter(|(_, c)| *c == '\n');
    let starts: Vec<usize> = std::iter::once(0)
        .chain(breaks.map(|(at, _)| at + 1))
        .collect();
    move |at| {
        let line = starts.partition_point(|start| *start <= at) - 1;
        TextPosition {
            line,
            character: at - starts[line],
        }
    }
}

fn mark_key(thread: ThreadId) -> String {
    format!("thread:{thread}")
}

fn is_set(thread: &LoroMap, key: &str) -> bool {
    matches!(value_of(thread, key), Some(LoroValue::Bool(true)))
}

fn marks(text: &LoroText) -> HashMap<String, Range<usize>> {
    let mut ranges: HashMap<String, Range<usize>> = HashMap::new();
    let mut at = 0;
    for delta in text.to_delta() {
        let TextDelta::Insert { insert, attributes } = delta else {
            continue;
        };
        let end = at + insert.chars().count();
        for key in attributes.into_iter().flat_map(HashMap::into_keys) {
            ranges.entry(key).or_insert(at..end).end = end;
        }
        at = end;
    }
    ranges
}

/// The part of the range `mark` of `text` from the character of the
/// start cursor of `thread` to the character of its end cursor. An end
/// of `mark` stays where the text lacks the character of that cursor.
///
/// A mark also contains the text that a writer inserted at one of its
/// ends before their replica had the mark.
fn cut_to_cursors(text: &LoroText, thread: &LoroMap, mark: &Range<usize>) -> (usize, usize) {
    let (start, end) = (mark.start, mark.end);
    let character_of = |key: &str| cursor_of(thread, key).and_then(|cursor| cursor.id);
    let is_at = |id: ID, at: &usize| {
        let here = text.get_cursor(*at, Side::Left);
        here.and_then(|cursor| cursor.id) == Some(id)
    };
    let first = character_of(START).and_then(|id| (start..end).find(|at| is_at(id, at)));
    let last = character_of(END).and_then(|id| (start..end).rev().find(|at| is_at(id, at)));
    (first.unwrap_or(start), last.map_or(end, |at| at + 1))
}

fn position_of(text: &str, of: &str) -> Result<usize, ReplaceError> {
    if of.is_empty() {
        return Err(ReplaceError::Empty);
    }
    let mut found = text.match_indices(of);
    match (found.next(), found.count()) {
        (None, _) => Err(ReplaceError::NotFound),
        (Some((at, _)), 0) => Ok(text[..at].chars().count()),
        (Some(_), more) => Err(ReplaceError::Ambiguous(more + 1)),
    }
}

fn edit_of(container: &ContainerID) -> Option<ID> {
    match container {
        ContainerID::Normal { peer, counter, .. } => Some(ID::new(*peer, *counter)),
        ContainerID::Root { .. } => None,
    }
}

fn time(seconds: i64) -> String {
    jiff::Timestamp::from_second(seconds)
        .expect("Loro records a valid time")
        .to_string()
}

fn resolved_of(thread: &LoroMap) -> bool {
    is_set(thread, RESOLVED)
}

fn comments_of(thread: &LoroMap) -> Option<LoroList> {
    match thread.get(COMMENTS)? {
        ValueOrContainer::Container(container) => container.into_list().ok(),
        ValueOrContainer::Value(_) => None,
    }
}

struct Span {
    lamport: Lamport,
    peer: PeerID,
    end: Counter,
    at: i64,
}

impl Editor<'_> {
    /// Removes `delete` characters at `at` and inserts `insert` there.
    /// A position counts Unicode scalar values.
    ///
    /// # Errors
    ///
    /// [`SpliceError`] if the range ends after the text. The replica is
    /// then unchanged.
    ///
    /// # Panics
    ///
    /// If the text after the edit is not the text before it with the
    /// splice applied.
    pub fn splice(&mut self, at: usize, delete: usize, insert: &str) -> Result<(), SpliceError> {
        let content = self.document.content();
        let len = content.len_unicode();
        if at.checked_add(delete).is_none_or(|end| end > len) {
            return Err(SpliceError { len });
        }
        if delete == 0 && insert.is_empty() {
            return Ok(());
        }
        let before = content.to_string();
        content
            .splice(at, delete, insert)
            .expect("the range is inside the text");
        self.commit();

        let mut expected: String = before.chars().take(at).collect();
        expected.push_str(insert);
        expected.extend(before.chars().skip(at + delete));
        assert_eq!(
            content.to_string(),
            expected,
            "a splice changes only its range"
        );
        Ok(())
    }

    /// Replaces `old`, which must occur exactly once in the text, with
    /// `new`. The edit is one splice of the characters that differ, so a
    /// concurrent edit of the characters that stay remains.
    ///
    /// # Errors
    ///
    /// [`ReplaceError`] if `old` is empty or does not occur exactly
    /// once. The replica is then unchanged.
    ///
    /// # Panics
    ///
    /// As [`Editor::splice`].
    pub fn replace(&mut self, old: &str, new: &str) -> Result<(), ReplaceError> {
        let at = position_of(&self.document.text(), old)?;
        self.splice_difference(at, old, new);
        Ok(())
    }

    /// Replaces the whole text with `text`. The edit is one splice of
    /// the characters between the common prefix and the common suffix
    /// of the two texts, so a concurrent edit of the characters that
    /// stay remains. Equal texts make no edit.
    ///
    /// # Panics
    ///
    /// As [`Editor::splice`].
    pub fn set_text(&mut self, text: &str) {
        let old = self.document.text();
        self.splice_difference(0, &old, text);
    }

    /// Starts a thread on `anchor` with one comment.
    ///
    /// # Errors
    ///
    /// [`ThreadError`] if this replica lacks an edit of the version of
    /// `anchor`, if the range is empty or outside the text at that
    /// version, or if `body` is only whitespace. The replica is then
    /// unchanged.
    ///
    /// # Panics
    ///
    /// If Loro returns no cursor for a position of the range in the text
    /// at the version of `anchor`, or returns an error when it stores the
    /// thread.
    pub fn comment(&mut self, anchor: &ThreadAnchor, body: &str) -> Result<ThreadId, ThreadError> {
        let content = self
            .document
            .at(&anchor.version)
            .map_err(|UnknownVersion| ThreadError::UnknownVersion)?
            .get_text(TEXT);
        let text = content.to_string();
        let (start, end) = anchor
            .range
            .offsets_in(&text)
            .ok_or(ThreadError::RangeOutsideText)?;
        if end <= start {
            return Err(ThreadError::EmptyRange);
        }
        if body.trim().is_empty() {
            return Err(ThreadError::EmptyComment);
        }
        let cursor = |at: usize, side: Side| {
            content
                .get_cursor(at, side)
                .expect("the position is inside the text")
                .encode()
        };
        let (first, last) = (cursor(start, Side::Left), cursor(end - 1, Side::Right));
        let thread = self
            .document
            .doc
            .get_list(THREADS)
            .push_container(LoroMap::new())
            .expect("a list accepts a container");
        thread
            .insert(VERSION, anchor.version.to_string())
            .expect("a map accepts a value");
        thread.insert(START, first).expect("a map accepts a value");
        thread.insert(END, last).expect("a map accepts a value");
        let comments = thread
            .insert_container(COMMENTS, LoroList::new())
            .expect("a map accepts a container");
        add_comment(&comments, body);
        self.commit();
        Ok(ThreadId(
            edit_of(&thread.id()).expect("an attached map has an edit"),
        ))
    }

    /// Adds a comment to `thread`, marks it as resolved or as open
    /// again, or both, as one edit. An empty `body` adds no comment,
    /// and a `resolved` that is the state of the thread changes nothing.
    ///
    /// # Errors
    ///
    /// [`ThreadError`] if the document has no such thread, or if `body`
    /// is only whitespace and `resolved` is `None`. The replica is then
    /// unchanged.
    ///
    /// # Panics
    ///
    /// As [`Editor::splice`].
    pub fn reply(
        &mut self,
        thread: ThreadId,
        body: &str,
        resolved: Option<bool>,
    ) -> Result<(), ThreadError> {
        let map = self
            .document
            .thread_map(thread)
            .ok_or(ThreadError::UnknownThread)?;
        let comments = comments_of(&map).ok_or(ThreadError::UnknownThread)?;
        let has_body = !body.trim().is_empty();
        if !has_body && resolved.is_none() {
            return Err(ThreadError::EmptyComment);
        }
        let state = resolved.filter(|state| *state != resolved_of(&map));
        if has_body {
            add_comment(&comments, body);
        }
        if let Some(state) = state {
            map.insert(RESOLVED, state).expect("a map accepts a value");
        }
        if has_body || state.is_some() {
            self.commit();
        }
        Ok(())
    }

    /// Adds `text` at the end as a block of its own: one empty line
    /// separates it from a text before it, and one line break ends it.
    /// The line breaks at the end of the document and around `text` do
    /// not count. A `text` of line breaks only makes no edit.
    ///
    /// # Panics
    ///
    /// As [`Editor::splice`].
    pub fn append(&mut self, text: &str) {
        const BREAKS: [char; 2] = ['\n', '\r'];
        let block = text.trim_matches(BREAKS);
        if block.is_empty() {
            return;
        }
        let old = self.document.text();
        let kept = old.trim_end_matches(BREAKS);
        let gap = if kept.is_empty() { "" } else { "\n\n" };
        self.splice_difference(
            kept.chars().count(),
            &old[kept.len()..],
            &format!("{gap}{block}\n"),
        );
    }
}

impl Editor<'_> {
    fn commit(&mut self) {
        self.document.record_writer(self.writer);
        self.document.mark_open_threads_without_mark();
        self.document.doc.commit();
        self.document.assert_writers();
    }

    fn splice_difference(&mut self, at: usize, old: &str, new: &str) {
        let (from, to): (Vec<char>, Vec<char>) = (old.chars().collect(), new.chars().collect());
        let prefix = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
        let suffix = from[prefix..]
            .iter()
            .rev()
            .zip(to[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        let insert: String = to[prefix..to.len() - suffix].iter().collect();
        self.splice(at + prefix, from.len() - prefix - suffix, &insert)
            .expect("the range is inside the text");
    }
}

fn add_comment(comments: &LoroList, body: &str) {
    comments
        .push_container(LoroMap::new())
        .expect("a list accepts a container")
        .insert(BODY, body)
        .expect("a map accepts a value");
}
