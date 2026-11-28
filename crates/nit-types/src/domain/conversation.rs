//! The review conversation: threads, where they anchor, and the
//! reviewer's unpublished drafts.

use serde::{Deserialize, Serialize};

use super::ChangeNumber;
use super::ChangeVersion;
use super::CommentInput;
use super::Decision;
use super::RevisionNumber;

/// Which version of a revision a file comment is anchored to.
///
/// `new` is the revision: its commit tree and attachments. `old` is its
/// base: the parent tree and the base attachments. An unspecified side is
/// `new`.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, utoipa::ToSchema,
)]
#[cfg_attr(feature = "clap", derive(clap::ValueEnum))]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Old,
    #[default]
    New,
}

impl Side {
    /// The change version that this side of revision `revision` shows, in
    /// the diff of the revision against its base.
    #[must_use]
    pub fn version(self, revision: RevisionNumber) -> ChangeVersion {
        match self {
            Side::Old => ChangeVersion::Base(revision),
            Side::New => ChangeVersion::Revision(revision),
        }
    }
}

impl std::str::FromStr for Side {
    type Err = String;

    fn from_str(s: &str) -> Result<Side, String> {
        match s {
            "old" => Ok(Side::Old),
            "new" => Ok(Side::New),
            other => Err(format!(
                "invalid side {other:?} (expected \"old\" or \"new\")"
            )),
        }
    }
}

/// The party that wrote a comment or an edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
pub enum Writer {
    Author,
    Reviewer,
}

impl Writer {
    pub const ALL: [Writer; 2] = [Writer::Author, Writer::Reviewer];

    /// The name of the writer, as the wire spells it.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Writer::Author => "author",
            Writer::Reviewer => "reviewer",
        }
    }
}

/// Where a comment is anchored: the change, or a place in a file.
///
/// A file anchor sits in one version of the change: a revision, or the
/// base of a revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Anchor {
    /// The change as a whole.
    Change { revision: RevisionNumber },
    /// A place in a file of one version.
    File {
        version: ChangeVersion,
        path: String,
        anchor: FileAnchor,
    },
}

/// Where inside a file an anchor sits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FileAnchor {
    /// The whole file.
    File,
    /// One whole line, 1-based.
    Line(u64),
    /// A run of characters.
    Range(CommentRange),
    /// An area of the file rendered as an image.
    Region(Shape),
    /// An element of the file rendered as an HTML page.
    Element(ElementPath),
}

impl FileAnchor {
    /// Returns the anchor on `range` when it is set, else on `line`, else
    /// on the whole file.
    #[must_use]
    pub fn from_parts(range: Option<CommentRange>, line: Option<u64>) -> FileAnchor {
        match (range, line) {
            (Some(range), _) => FileAnchor::Range(range),
            (None, Some(line)) => FileAnchor::Line(line),
            (None, None) => FileAnchor::File,
        }
    }

    /// The line that a line or range anchor ends on.
    #[must_use]
    pub fn end_line(&self) -> Option<u64> {
        match self {
            FileAnchor::File | FileAnchor::Region(_) | FileAnchor::Element(_) => None,
            FileAnchor::Line(line) => Some(*line),
            FileAnchor::Range(range) => Some(range.end_line()),
        }
    }
}

/// The outline of an area of an image.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Shape {
    Rect(Rect),
}

/// A rectangle in the pixels of an image.
///
/// `x` and `y` are its top left corner, 0-based from the top left corner
/// of the image. It spans `width` pixels to the right and `height` pixels
/// down.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(try_from = "RectParts")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Rect {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Rect {
    /// A rectangle of at least one pixel, in the coordinates above.
    ///
    /// # Errors
    ///
    /// [`RectError`], which identifies the rule the rectangle broke.
    ///
    /// # Examples
    ///
    /// ```rust
    /// use nit_types::domain::Rect;
    ///
    /// assert!(Rect::new(10, 20, 40, 30).is_ok());
    /// assert!(Rect::new(10, 20, 0, 30).is_err());
    /// assert!(Rect::new(u32::MAX, 0, 1, 1).is_err());
    /// ```
    pub fn new(x: u32, y: u32, width: u32, height: u32) -> Result<Rect, RectError> {
        if width == 0 || height == 0 {
            return Err(RectError::Empty);
        }
        if x.checked_add(width).is_none() || y.checked_add(height).is_none() {
            return Err(RectError::OutOfRange);
        }
        Ok(Rect {
            x,
            y,
            width,
            height,
        })
    }

    #[must_use]
    pub fn x(self) -> u32 {
        self.x
    }

    #[must_use]
    pub fn y(self) -> u32 {
        self.y
    }

    #[must_use]
    pub fn width(self) -> u32 {
        self.width
    }

    #[must_use]
    pub fn height(self) -> u32 {
        self.height
    }
}

/// Why four numbers are not a [`Rect`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RectError {
    #[error("a rectangle is at least one pixel wide and one pixel high")]
    Empty,
    #[error("a rectangle ends before pixel 4294967296")]
    OutOfRange,
}

#[derive(Deserialize)]
struct RectParts {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl TryFrom<RectParts> for Rect {
    type Error = RectError;

    fn try_from(r: RectParts) -> Result<Rect, RectError> {
        Rect::new(r.x, r.y, r.width, r.height)
    }
}

/// The absolute path of an element in an HTML page, such as
/// `/html/body/div[2]/p`.
///
/// It has one step per element, from the root element down. A step is the
/// tag name of the element. When the element has siblings with the same
/// tag name, a step can add `[n]`, the 1-based position of the element
/// among them, as an `XPath` step does. A step without `[n]` is the first of them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(try_from = "String")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ElementPath(String);

impl ElementPath {
    /// An element path in the form above.
    ///
    /// # Errors
    ///
    /// [`ElementPathError`], which identifies the rule the path broke.
    ///
    /// # Examples
    ///
    /// ```rust
    /// use nit_types::domain::ElementPath;
    ///
    /// assert!(ElementPath::new("/html/body/div[2]/p").is_ok());
    /// assert!(ElementPath::new("body/div").is_err());
    /// assert!(ElementPath::new("/html/body/div[0]").is_err());
    /// ```
    pub fn new(path: impl Into<String>) -> Result<ElementPath, ElementPathError> {
        let path = path.into();
        let Some(steps) = path.strip_prefix('/') else {
            return Err(ElementPathError::Relative);
        };
        if let Some(step) = steps.split('/').find(|step| !is_step(step)) {
            return Err(ElementPathError::Step(step.to_owned()));
        }
        Ok(ElementPath(path))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

fn is_step(step: &str) -> bool {
    let (tag, position) = match step.strip_suffix(']').and_then(|s| s.split_once('[')) {
        Some((tag, n)) => (tag, Some(n)),
        None => (step, None),
    };
    let mut chars = tag.chars();
    let tag_ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-');
    let position_ok = position.is_none_or(|n| {
        !n.starts_with('0') && !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())
    });
    tag_ok && position_ok
}

/// Why a string is not an [`ElementPath`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ElementPathError {
    #[error("an element path starts with '/'")]
    Relative,
    #[error("an element path step is a tag name with an optional [n] from 1, and {0:?} is not")]
    Step(String),
}

impl TryFrom<String> for ElementPath {
    type Error = ElementPathError;

    fn try_from(path: String) -> Result<ElementPath, ElementPathError> {
        ElementPath::new(path)
    }
}

// serde rejects `#[serde(transparent)]` together with `try_from`, so
// this impl serializes by hand.
impl Serialize for ElementPath {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl std::fmt::Display for ElementPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Where a logged comment is anchored within its revision.
///
/// The log records the revision of a comment beside this anchor. A file
/// anchor records the version as a [`Side`] of that revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
#[serde(rename_all = "snake_case", from = "StoredAnchor")]
pub enum LogAnchor {
    /// The change as a whole.
    Change,
    /// A place in a file, on one side of the revision.
    File {
        path: String,
        #[serde(default)]
        side: Side,
        anchor: FileAnchor,
    },
}

/// An anchor in any of its spellings, before it is a [`LogAnchor`].
///
/// The log is append-only, so an entry keeps the spelling it was written
/// with. Parsing resolves every spelling into the same anchor.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum StoredAnchor {
    Change,
    File {
        #[serde(alias = "file")]
        path: String,
        #[serde(default)]
        side: Side,
        #[serde(default)]
        anchor: Option<FileAnchor>,
    },
    Line {
        file: String,
        #[serde(default)]
        side: Side,
        #[serde(default)]
        at: Option<StoredLine>,
        #[serde(default)]
        line: Option<u64>,
        #[serde(default)]
        range: Option<CommentRange>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum StoredLine {
    Whole(u64),
    Selection(CommentRange),
}

impl From<StoredAnchor> for LogAnchor {
    fn from(stored: StoredAnchor) -> LogAnchor {
        match stored {
            StoredAnchor::Change => LogAnchor::Change,
            StoredAnchor::File { path, side, anchor } => LogAnchor::File {
                path,
                side,
                anchor: anchor.unwrap_or(FileAnchor::File),
            },
            StoredAnchor::Line {
                file,
                side,
                at,
                line,
                range,
            } => {
                let (range, line) = match at {
                    Some(StoredLine::Whole(line)) => (None, Some(line)),
                    Some(StoredLine::Selection(range)) => (Some(range), None),
                    // The oldest spelling stored the selection in `range`,
                    // and the line it ends on in `line`.
                    None => (range, line),
                };
                LogAnchor::File {
                    path: file,
                    side,
                    anchor: FileAnchor::from_parts(range, line),
                }
            }
        }
    }
}

impl Anchor {
    /// Returns the anchor of a comment that the log records on `revision`.
    #[must_use]
    pub fn from_log(revision: RevisionNumber, anchor: LogAnchor) -> Anchor {
        match anchor {
            LogAnchor::Change => Anchor::Change { revision },
            LogAnchor::File { path, side, anchor } => Anchor::File {
                version: side.version(revision),
                path,
                anchor,
            },
        }
    }

    /// Returns the revision and the anchor that the log records for this
    /// anchor. The inverse of [`Anchor::from_log`].
    #[must_use]
    pub fn into_log(self) -> (RevisionNumber, LogAnchor) {
        let (revision, side) = (self.revision(), self.side());
        let anchor = match self {
            Anchor::Change { .. } => LogAnchor::Change,
            Anchor::File { path, anchor, .. } => LogAnchor::File { path, side, anchor },
        };
        (revision, anchor)
    }

    /// The revision that the anchor sits on, or that its version is the
    /// base of.
    #[must_use]
    pub fn revision(&self) -> RevisionNumber {
        match self {
            Anchor::Change { revision } => *revision,
            Anchor::File { version, .. } => version.revision(),
        }
    }

    /// The side of its revision that a file anchor is on, and `new` for
    /// a change anchor.
    #[must_use]
    pub fn side(&self) -> Side {
        match self {
            Anchor::File {
                version: ChangeVersion::Base(_),
                ..
            } => Side::Old,
            _ => Side::New,
        }
    }

    /// The path of the file of the anchor, if it has one.
    #[must_use]
    pub fn path(&self) -> Option<&str> {
        match self {
            Anchor::Change { .. } => None,
            Anchor::File { path, .. } => Some(path),
        }
    }

    /// The place inside the file of a file anchor.
    #[must_use]
    pub fn file_anchor(&self) -> Option<&FileAnchor> {
        match self {
            Anchor::Change { .. } => None,
            Anchor::File { anchor, .. } => Some(anchor),
        }
    }
}

/// Comments on one place, with one state: open or resolved.
///
/// The anchor `A` is the place of the thread, and the id `I` identifies
/// it among the threads that are stored with it. Every other part is the
/// same for every thread, whatever it is on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
pub struct Thread<I, A> {
    #[schema(inline)]
    pub id: I,
    pub anchor: A,
    pub resolved: bool,
    /// The comments, the oldest first. The first one started the thread.
    pub comments: Vec<Comment>,
}

/// One comment of a [`Thread`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
pub struct Comment {
    pub writer: Writer,
    pub created_at: String,
    pub body: String,
}

/// A thread of a change. The fold assigns its id by creation order, and
/// no entry stores it.
pub type ChangeThread = Thread<u64, Anchor>;

/// Selected-text anchor of a range comment.
///
/// 1-based lines on the comment's side, 0-based chars, `end_char`
/// exclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(try_from = "Selection")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct CommentRange {
    start_line: u64,
    start_char: u64,
    end_line: u64,
    end_char: u64,
}

impl CommentRange {
    /// A selection over the reviewed side, in the coordinates above.
    ///
    /// # Errors
    ///
    /// [`CommentRangeError`], which identifies the rule the selection broke.
    ///
    /// # Examples
    ///
    /// ```rust
    /// use nit_types::domain::CommentRange;
    ///
    /// assert!(CommentRange::new(1, 0, 1, 4).is_ok());
    /// assert!(CommentRange::new(1, 4, 1, 4).is_err());
    /// assert!(CommentRange::new(1, 0, 2, 0).is_err());
    /// ```
    pub fn new(
        start_line: u64,
        start_char: u64,
        end_line: u64,
        end_char: u64,
    ) -> Result<CommentRange, CommentRangeError> {
        if start_line < 1 {
            return Err(CommentRangeError::LineBefore1);
        }
        let forward = start_line < end_line || (start_line == end_line && start_char < end_char);
        if !forward {
            return Err(CommentRangeError::Empty);
        }
        if end_char < 1 {
            return Err(CommentRangeError::EndsBeforeItsAnchor);
        }
        Ok(CommentRange {
            start_line,
            start_char,
            end_line,
            end_char,
        })
    }

    #[must_use]
    pub fn start_line(self) -> u64 {
        self.start_line
    }

    #[must_use]
    pub fn start_char(self) -> u64 {
        self.start_char
    }

    /// The line the range ends on, and the line a ranged thread anchors to.
    #[must_use]
    pub fn end_line(self) -> u64 {
        self.end_line
    }

    #[must_use]
    pub fn end_char(self) -> u64 {
        self.end_char
    }
}

/// Why four coordinates are not a [`CommentRange`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CommentRangeError {
    #[error("a range starts on line 1 or later")]
    LineBefore1,
    #[error("a range runs forward and selects at least one character")]
    Empty,
    #[error("a range reaches at least one character into the line it anchors to")]
    EndsBeforeItsAnchor,
}

/// The four coordinates as they cross the wire, before they are a range.
#[derive(Deserialize)]
struct Selection {
    start_line: u64,
    start_char: u64,
    end_line: u64,
    end_char: u64,
}

impl TryFrom<Selection> for CommentRange {
    type Error = CommentRangeError;

    fn try_from(s: Selection) -> Result<CommentRange, CommentRangeError> {
        CommentRange::new(s.start_line, s.start_char, s.end_line, s.end_char)
    }
}

/// A reviewer's unpublished comment.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
pub struct Draft {
    pub id: u64,
    pub change_number: ChangeNumber,
    pub comment: CommentInput,
    pub created_at: String,
    pub updated_at: String,
}

/// A reviewer's draft decision plus its cover note/reason.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[derive(utoipa::ToSchema)]
pub struct DraftDecision {
    pub decision: Decision,
    #[serde(default)]
    pub message: String,
}
