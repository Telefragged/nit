//! A reviewer's replica of a document, for the browser.
//!
//! The browser runs the same `nit_document` code as the server and the
//! CLI, so the three agree on every merge.

use nit_document::{
    Document, Reference, TextPosition, TextRange, ThreadAnchor, ThreadId, Update, Version, Writer,
};
use nit_types::domain::{CommentRange, Thread};
use wasm_bindgen::prelude::*;

use crate::to_js;

/// One replica of a document, with `Writer::Reviewer` as its writer.
#[wasm_bindgen]
pub struct DocumentReplica {
    document: Document,
}

fn error(error: &impl std::fmt::Display) -> JsError {
    JsError::new(&error.to_string())
}

fn parsed(version: &str) -> Result<Version, JsError> {
    version.parse().map_err(|e| error(&e))
}

/// Each position of `text`, with its line, from 1, and its place in that
/// line. A position counts Unicode scalar values, and a place in a line
/// counts UTF-16 code units, as JavaScript does. The last item is the
/// position after the text.
fn places(text: &str) -> impl Iterator<Item = (u64, u64)> {
    let mut next = (1, 0);
    text.chars().map(Some).chain([None]).map(move |c| {
        let here = next;
        next = match c {
            Some('\n') => (here.0 + 1, 0),
            Some(c) => (here.0, here.1 + c.len_utf16() as u64),
            None => here,
        };
        here
    })
}

fn position(text: &str, line: u64, char: u64) -> usize {
    places(text)
        .position(|place| place >= (line, char))
        .unwrap_or(text.chars().count())
}

fn utf16_column(line: &str, characters: usize) -> u64 {
    let before = line.chars().take(characters);
    before.map(char::len_utf16).sum::<usize>() as u64
}

fn end_on_line_of_last_character(lines: &[&str], end: TextPosition) -> (usize, u64) {
    if end.character == 0 {
        let line_break = 1;
        let line = end.line - 1;
        (line, utf16_column(lines[line], usize::MAX) + line_break)
    } else {
        (end.line, utf16_column(lines[end.line], end.character))
    }
}

fn source_range(lines: &[&str], range: TextRange) -> Option<CommentRange> {
    let TextRange { start, end } = range;
    let (end_line, end_char) = end_on_line_of_last_character(lines, end);
    CommentRange::new(
        start.line as u64 + 1,
        utf16_column(lines[start.line], start.character),
        end_line as u64 + 1,
        end_char,
    )
    .ok()
}

#[wasm_bindgen]
impl DocumentReplica {
    /// A replica of the document in `snapshot`, the body of
    /// `GET /api/documents/{number}/snapshot`.
    ///
    /// # Errors
    ///
    /// When the bytes are not a snapshot.
    #[wasm_bindgen(constructor)]
    pub fn new(snapshot: &[u8]) -> Result<DocumentReplica, JsError> {
        let document = Document::load(snapshot).map_err(|e| error(&e))?;
        Ok(DocumentReplica { document })
    }

    /// The Markdown text of the document.
    #[must_use]
    pub fn text(&self) -> String {
        self.document.text()
    }

    /// The `Version` of this replica.
    #[must_use]
    pub fn version(&self) -> String {
        self.document.version().to_string()
    }

    /// The `Run[]` of the document: its versions, the oldest first.
    ///
    /// # Errors
    ///
    /// When the runs fail to serialize.
    pub fn runs(&self) -> Result<JsValue, JsValue> {
        to_js(&self.document.runs())
    }

    /// The `Line[]` of a diff from the text at version `from` to the
    /// text at version `to`: every line of both texts, as the lines
    /// route of a file returns them.
    ///
    /// # Errors
    ///
    /// When `from` or `to` is not a version of this replica.
    pub fn lines_between(&self, from: &str, to: &str) -> Result<JsValue, JsValue> {
        let lines = self
            .document
            .lines_between(&parsed(from)?, &parsed(to)?)
            .map_err(|e| error(&e))?;
        to_js(&lines)
    }

    /// Replaces the whole text with `text`, by one splice of the
    /// characters that differ. Equal texts make no edit.
    pub fn set_text(&mut self, text: &str) {
        self.document.editor(Writer::Reviewer).set_text(text);
    }

    /// The open threads of the document, in the order of their ranges:
    /// a `Thread<ThreadId, CommentRange | null>[]`. The anchor of each
    /// is the range of its text in the source, or null when the text is
    /// gone. With `version`, the open threads on the text at that
    /// version.
    ///
    /// # Errors
    ///
    /// When `version` is not a version of this replica, or the threads
    /// fail to serialize.
    pub fn open_threads(&self, version: Option<String>) -> Result<JsValue, JsValue> {
        let version = match version {
            Some(version) => parsed(&version)?,
            None => self.document.version(),
        };
        let text = self.document.text_at(&version).map_err(|e| error(&e))?;
        let lines: Vec<&str> = text.split('\n').collect();
        let threads = self
            .document
            .open_threads_at(&version)
            .map_err(|e| error(&e))?;
        let threads: Vec<Thread<ThreadId, Option<CommentRange>>> = threads
            .into_iter()
            .map(|thread| Thread {
                id: thread.id,
                anchor: thread.anchor.and_then(|range| source_range(&lines, range)),
                resolved: thread.resolved,
                comments: thread.comments,
            })
            .collect();
        to_js(&threads)
    }

    /// Starts a thread with the comment `body` on `range`, a
    /// `CommentRange` of the source of the text, or of the text at
    /// `version`. Returns the `ThreadId`.
    ///
    /// # Errors
    ///
    /// When `range` is not a range of the text, `body` is only
    /// whitespace, or `version` is not a version of this replica.
    pub fn comment(
        &mut self,
        range: JsValue,
        body: &str,
        version: Option<String>,
    ) -> Result<String, JsError> {
        let range: CommentRange = serde_wasm_bindgen::from_value(range).map_err(|e| error(&e))?;
        let version = match version {
            Some(version) => parsed(&version)?,
            None => self.document.version(),
        };
        let text = self.document.text_at(&version).map_err(|e| error(&e))?;
        let start = position(&text, range.start_line(), range.start_char());
        let end = position(&text, range.end_line(), range.end_char());
        let anchor = ThreadAnchor {
            version,
            range: TextRange::of(&text, start, end),
        };
        self.document
            .editor(Writer::Reviewer)
            .comment(&anchor, body)
            .map(|id| id.to_string())
            .map_err(|e| error(&e))
    }

    /// Adds the comment `body` to the thread `thread`, marks it as
    /// resolved or as open again, or both.
    ///
    /// # Errors
    ///
    /// When the document has no such thread, or `body` is only
    /// whitespace and `resolved` is absent.
    pub fn reply(
        &mut self,
        thread: &str,
        body: &str,
        resolved: Option<bool>,
    ) -> Result<(), JsError> {
        let thread: ThreadId = thread.parse().map_err(|e| error(&e))?;
        self.document
            .editor(Writer::Reviewer)
            .reply(thread, body, resolved)
            .map_err(|e| error(&e))
    }

    /// The bytes of the edits that this replica has and a replica at
    /// `version` lacks: the body of `POST /api/documents/{number}/updates`.
    ///
    /// # Errors
    ///
    /// When `version` is not a version.
    pub fn updates_since(&self, version: &str) -> Result<Vec<u8>, JsError> {
        let version = parsed(version)?;
        Ok(self.document.updates_since(&version).as_bytes().to_vec())
    }

    /// Takes in the bytes of an update from the document stream.
    ///
    /// # Errors
    ///
    /// When the bytes are not an update.
    pub fn merge(&mut self, update: Vec<u8>) -> Result<(), JsError> {
        self.document
            .merge(&Update::from_bytes(update))
            .map_err(|e| error(&e))
    }
}

/// The `PlacedReference[]` of the Markdown `text`: each reference with
/// the first line of its paragraph.
///
/// # Errors
///
/// When the references fail to serialize.
#[wasm_bindgen]
pub fn references(text: &str) -> Result<JsValue, JsValue> {
    to_js(&nit_document::references(text))
}

/// The address of a `Reference`.
///
/// # Errors
///
/// When `reference` is not a reference.
#[wasm_bindgen]
pub fn reference_address(reference: JsValue) -> Result<String, JsValue> {
    let reference: Reference = serde_wasm_bindgen::from_value(reference)?;
    Ok(reference.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "# Title\n\nFirst 😀 paragraph.\n";

    #[test]
    fn a_source_range_gives_its_positions() {
        let range = TextRange::of(TEXT, 15, 17);
        let lines: Vec<&str> = TEXT.split('\n').collect();
        let source = source_range(&lines, range).expect("the range has text");
        assert_eq!(
            (source.start_line(), source.start_char()),
            (3, 6),
            "the place before the character outside the BMP"
        );
        assert_eq!((source.end_line(), source.end_char()), (3, 9));
        assert_eq!(
            (
                position(TEXT, source.start_line(), source.start_char()),
                position(TEXT, source.end_line(), source.end_char())
            ),
            (15, 17)
        );
        let line = source_range(&lines, TextRange::of(TEXT, 0, 8)).expect("the range has text");
        assert_eq!(
            (line.end_line(), line.end_char()),
            (1, 8),
            "the line break is on its line"
        );
    }
}
