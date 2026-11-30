//! `nit comment` — open a new thread on a change or reply to an existing one.

use anyhow::{Context, Result, anyhow};

use nit_types::comments::NewComment;
use nit_types::domain::ChangeThread;
use nit_types::domain::CommentRange;
use nit_types::domain::ElementPath;
use nit_types::domain::FileAnchor;
use nit_types::domain::LogAnchor;
use nit_types::domain::Rect;
use nit_types::domain::RevisionNumber;
use nit_types::domain::Shape;
use nit_types::domain::Side;

use super::client::{Client, ServerOpt, server_url};
use super::doc::read_text;
use super::format::{ChangeTarget, anchor_label, print_opened, print_replied};

#[derive(clap::Args)]
pub struct CommentArgs {
    #[command(flatten)]
    pub target: ChangeTarget,
    /// Reply to an existing thread on the change (by id) instead of opening
    /// a new one.
    #[arg(long)]
    pub thread: Option<u64>,
    /// New thread: file to anchor to. Without `--line`, `--range`, `--rect`
    /// or `--element`, the thread is on the whole file.
    #[arg(long, conflicts_with = "thread")]
    pub file: Option<String>,
    /// New thread: line to anchor to (1-based).
    #[arg(long, conflicts_with = "thread", requires = "file")]
    pub line: Option<u64>,
    /// New thread: side — `new` (default) or `old`.
    #[arg(long, conflicts_with = "thread", value_enum)]
    pub side: Option<Side>,
    /// New thread: selected-text range `START-END`, each `line:char`;
    /// anchors the thread under END's line (mutually exclusive with
    /// `--line`).
    #[arg(long, conflicts_with_all = ["thread", "line"], requires = "file")]
    pub range: Option<String>,
    /// New thread: rectangle of an image to anchor to, `X,Y,WIDTH,HEIGHT`
    /// in pixels, from the top left corner of the image.
    #[arg(long, conflicts_with_all = ["thread", "line", "range"], requires = "file", value_parser = parse_rect)]
    pub rect: Option<Rect>,
    /// New thread: element of an HTML page to anchor to, an absolute path
    /// such as `/html/body/div[2]/p`.
    #[arg(long, conflicts_with_all = ["thread", "line", "range", "rect"], requires = "file", value_parser = parse_element)]
    pub element: Option<ElementPath>,
    /// New thread: revision to anchor to (defaults to the change's latest).
    #[arg(long, conflicts_with = "thread")]
    pub revision: Option<RevisionNumber>,
    #[command(flatten)]
    pub comment: CommentBody,
    #[command(flatten)]
    pub server: ServerOpt,
}

#[derive(clap::Args)]
pub struct CommentBody {
    /// Comment body, markdown (optional only for a `--thread` reply that
    /// just resolves/reopens).
    #[arg(short = 'm', long = "message")]
    pub message: Option<String>,
    /// Read the body from a file, or stdin for `-` — multi-line markdown
    /// without shell escaping.
    #[arg(short = 'F', long = "message-file", conflicts_with = "message")]
    pub message_file: Option<String>,
    /// Mark the thread resolved (a new thread is born resolved).
    #[arg(long)]
    pub resolve: bool,
    /// Reopen the thread
    #[arg(long, conflicts_with = "resolve")]
    pub unresolve: bool,
}

impl CommentBody {
    pub(super) fn body(&self) -> Result<String> {
        match &self.message_file {
            Some(path) => read_body(path),
            None => Ok(self.message.clone().unwrap_or_default()),
        }
    }

    pub(super) fn resolved(&self) -> Option<bool> {
        match (self.resolve, self.unresolve) {
            (true, _) => Some(true),
            (_, true) => Some(false),
            (false, false) => None,
        }
    }
}

/// Comment on a change: open a new thread or reply to one.
///
/// # Errors
///
/// When the server can't be reached or the arguments name no change.
pub fn comment(args: CommentArgs) -> Result<()> {
    let client = Client::new(server_url(args.server.server));
    let change_number = args.target.resolve(&client)?;
    let anchor = match args.file {
        Some(path) => {
            let range = args
                .range
                .map(|spec| parse_comment_range(&spec))
                .transpose()?;
            LogAnchor::File {
                path,
                side: args.side.unwrap_or_default(),
                anchor: match (args.rect, args.element) {
                    (Some(rect), _) => FileAnchor::Region(Shape::Rect(rect)),
                    (None, Some(element)) => FileAnchor::Element(element),
                    (None, None) => FileAnchor::from_parts(range, args.line),
                },
            }
        }
        None => LogAnchor::Change,
    };
    let replied = args.thread.is_some();
    let req = NewComment {
        thread_id: args.thread,
        revision: args.revision,
        anchor: Some(anchor),
        body: args.comment.body()?,
        resolved: args.comment.resolved(),
    };
    let thread: ChangeThread =
        client.post(&format!("/api/changes/{change_number}/comments"), &req)?;
    let on = format!("change {change_number}");
    if replied {
        print_replied(&thread, &on);
    } else {
        print_opened(
            &thread,
            &on,
            &anchor_label(&thread.anchor.clone().into_log().1),
        );
    }
    Ok(())
}

/// Reads a `-F` body: a file path, or stdin for `-`.
///
/// Trailing newlines are trimmed — a heredoc or editor always appends one,
/// and it would read as a trailing hard break in the rendered markdown.
pub(super) fn read_body(path: &str) -> Result<String> {
    let mut text = read_text(path)?;
    text.truncate(text.trim_end_matches(['\n', '\r']).len());
    Ok(text)
}

fn parse_rect(spec: &str) -> Result<Rect> {
    let numbers = spec
        .split(',')
        .map(|n| {
            n.trim()
                .parse::<u32>()
                .with_context(|| format!("bad number {n:?} in {spec:?}"))
        })
        .collect::<Result<Vec<_>>>()?;
    let [x, y, width, height] = numbers[..] else {
        return Err(anyhow!(
            "rect must be X,Y,WIDTH,HEIGHT (e.g. 10,20,40,30), got {spec:?}"
        ));
    };
    Ok(Rect::new(x, y, width, height)?)
}

fn parse_element(path: &str) -> Result<ElementPath> {
    Ok(ElementPath::new(path)?)
}

/// Parses a `--range` spec `START-END`, each endpoint `line:char`.
fn parse_comment_range(spec: &str) -> Result<CommentRange> {
    let (start, end) = spec
        .split_once('-')
        .ok_or_else(|| anyhow!("range must be START-END (e.g. 12:4-14:7), got {spec:?}"))?;
    let point = |s: &str| -> Result<(u64, u64)> {
        let (line, ch) = s
            .split_once(':')
            .ok_or_else(|| anyhow!("range endpoint must be line:char, got {s:?}"))?;
        Ok((
            line.trim()
                .parse()
                .with_context(|| format!("bad line in {s:?}"))?,
            ch.trim()
                .parse()
                .with_context(|| format!("bad char in {s:?}"))?,
        ))
    };
    let (start_line, start_char) = point(start)?;
    let (end_line, end_char) = point(end)?;
    Ok(CommentRange::new(
        start_line, start_char, end_line, end_char,
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_comment_range_forms_and_rejections() {
        assert_eq!(
            parse_comment_range("12:4-14:7").expect("ok"),
            CommentRange::new(12, 4, 14, 7).expect("a forward range")
        );
        assert!(parse_comment_range("12:4").is_err());
        assert!(parse_comment_range("12-14").is_err());
        assert!(parse_comment_range("a:4-14:7").is_err());
    }
}
