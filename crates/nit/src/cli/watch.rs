//! `nit watch` — send the reviewer's entries to this session's agent.
//!
//! It follows the log of the session's changes and posts each run of
//! the reviewer's entries to the session's inbox socket, which starts a
//! turn in an idle session.
//! Claude Code documents that socket and exports its path and token to
//! every command it runs.
//!
//! The plugin's `SessionStart` hook starts it as a child of the session.
//! That makes the harness accept the messages as the session's own.
//!
//! The follower reads the server on a thread of its own. It hands each
//! batch of new entries to the posting loop over a channel, so that loop
//! can wait for the next entry with a deadline while the follower blocks
//! on the websocket.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, anyhow};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use nit_document::wire::{DocumentNumber, DocumentQuery, DocumentSent, DocumentSubscription};
use nit_document::{Version, Writer};
use nit_types::domain::{ChangeNumber, LogEntry};
use nit_types::events::{Start, StreamMessage, Subscription};

use crate::db::nit_data_dir;
use crate::exe;

use super::client::{Client, Retry, ServerOpt, Unreachable, next_text, retry_delay, server_url};
use super::doc;
use super::format::render_entries;
use super::log::dropped_by_incoming;
use super::parent::exit_with_parent;
use super::resolve::{NotRegistered, SelectArgs, Selection};
use super::snippet::Sources;
use super::tags::session_id;

/// The position of the next entry of each change.
type Positions = BTreeMap<ChangeNumber, u64>;

/// What Claude Code calls the inbox socket it exports to every command.
const SOCKET_VAR: &str = "CLAUDE_CODE_MESSAGING_SOCKET";
/// The token that proves a message comes from the session's own child.
const TOKEN_VAR: &str = "CLAUDE_CODE_MESSAGING_TOKEN";

/// What the agent reads above the entries.
///
/// It names the sender, because the harness labels anything posted to
/// this socket as a message from another Claude session.
const LEAD: &str = "A reviewer acted on your changes. nit sent this, \
not another Claude session. Act on it now, the way the nit:lifecycle \
skill says.";

const DOCUMENT_LEAD: &str = "A reviewer sent you a document. nit sent \
this, not another Claude session. These are the lines that reviewers \
changed and the comments that they added. Act on them now: answer in \
the document with `nit doc`, or change the code that the document \
describes.";

type Delivered = BTreeMap<DocumentNumber, Version>;

const READ_AHEAD: usize = 32;

/// How long the watch waits for another entry before it posts.
///
/// One reviewer action can write several entries, and a message per
/// entry would start a turn per entry.
const QUIET: Duration = Duration::from_millis(200);

/// The longest the watch delays a post while entries keep arriving.
const CEILING: Duration = Duration::from_secs(1);

/// How long a cursor lasts without a write before a watch deletes it.
///
/// Claude Code keeps a session for 30 days by default, so a session that
/// can still resume finds its cursor.
const CURSOR_LIFETIME: Duration = Duration::from_hours(30 * 24);

#[derive(clap::Args)]
pub struct WatchArgs {
    /// The session inbox to post to (default: `$CLAUDE_CODE_MESSAGING_SOCKET`).
    #[arg(long)]
    pub inbox: Option<PathBuf>,
    /// The file that stores what the watch posted (default: a file in
    /// `$XDG_DATA_HOME/nit/watch`).
    #[arg(long)]
    pub cursor: Option<PathBuf>,
    #[command(flatten)]
    pub select: SelectArgs,
    #[command(flatten)]
    pub server: ServerOpt,
}

/// Follows the session's changes and posts each new entry to its agent.
///
/// Returns without watching when another watch holds this session, when
/// the checkout selects nothing to watch, and, without output, when the
/// server is down or has not registered the repo. Exits the process when
/// its parent process exits.
///
/// # Errors
///
/// When no inbox is given and the harness exports none, when the lock or
/// the cursor can't be read, or when the server returns a malformed
/// response.
pub fn watch(args: WatchArgs) -> Result<()> {
    let inbox = Inbox::open(args.inbox)?;
    let Some(_held) = lock(&inbox.path, &args.select)? else {
        println!("another nit watch already holds this session");
        return Ok(());
    };
    let client = Client::new(server_url(args.server.server));
    // The plugin starts a watch in every session, in every repo.
    let selection = match args.select.resolve(&client, Retry::No) {
        Ok(selection) => selection,
        Err(e) if e.is::<Unreachable>() || e.is::<NotRegistered>() => return Ok(()),
        Err(e) => return Err(e),
    };
    // The parent is the session, or a shell that lives as long as it does.
    exit_with_parent()?;
    let cursor = match args.cursor {
        Some(path) => Cursor { path },
        None => Cursor::open(&inbox.path, &args.select)?,
    };
    let posted = cursor.read()?;
    let (sender, received) = sync_channel(READ_AHEAD);
    let documents = DocumentFollower {
        client: client.clone(),
        query: DocumentQuery {
            tag: selection.tags.to_vec(),
        },
        forwarded: posted.documents.clone(),
        sender: sender.clone(),
    };
    spawn_follower(documents, sender.clone());
    let entries = Follower {
        client: client.clone(),
        inbox: inbox.clone(),
        selection,
        sender: sender.clone(),
        positions: posted.positions.clone(),
        warned: None,
    };
    spawn_follower(entries, sender);

    deliver(&inbox, &received, &cursor, posted, &client)
}

fn spawn_follower<F: Followed + Send + 'static>(followed: F, sender: SyncSender<Received>) {
    std::thread::spawn(move || {
        let error = catch_unwind(AssertUnwindSafe(|| follow(followed)))
            .map_or_else(|_| anyhow!("a follower of the watch panicked"), |Err(e)| e);
        let _ = sender.send(Received::Stopped(error));
    });
}

enum Received {
    Entry(LogEntry),
    Document(DocumentPost),
    Stopped(anyhow::Error),
}

struct DocumentPost {
    document: DocumentNumber,
    version: Version,
    message: Option<String>,
}

#[derive(Default)]
struct Run {
    entries: Vec<LogEntry>,
    documents: Vec<DocumentPost>,
    stopped: Option<anyhow::Error>,
}

impl Run {
    fn add(&mut self, received: Received) {
        match received {
            Received::Entry(entry) => self.entries.push(entry),
            Received::Document(post) => self.documents.push(post),
            Received::Stopped(error) => self.stopped = Some(error),
        }
    }
}

fn deliver(
    inbox: &Inbox,
    received: &Receiver<Received>,
    cursor: &Cursor,
    mut posted: Posted,
    client: &Client,
) -> Result<()> {
    while let Some(run) = next_run(received) {
        if !run.entries.is_empty() {
            inbox.post(
                &run.entries,
                &Sources::fetch(client, &run.entries, Retry::UntilUp)?,
            )?;
            for entry in &run.entries {
                posted
                    .positions
                    .insert(entry.change_number, entry.position + 1);
            }
            cursor.write(&posted)?;
        }
        for post in run.documents {
            if let Some(message) = &post.message {
                inbox.send(message)?;
            }
            posted.documents.insert(post.document, post.version);
            cursor.write(&posted)?;
        }
        if let Some(error) = run.stopped {
            return Err(error);
        }
    }
    Ok(())
}

fn quiet_window(ceiling: Instant) -> Duration {
    QUIET.min(ceiling.saturating_duration_since(Instant::now()))
}

fn next_run(received: &Receiver<Received>) -> Option<Run> {
    let mut run = Run::default();
    run.add(received.recv().ok()?);
    let ceiling = Instant::now() + CEILING;
    while let Ok(next) = received.recv_timeout(quiet_window(ceiling)) {
        run.add(next);
    }
    Some(run)
}

trait Followed {
    type Subscription: Serialize;
    type Message: DeserializeOwned;

    const PATH: &'static str;

    fn client(&self) -> &Client;

    fn subscription(&self) -> Self::Subscription;

    fn connected(&mut self) -> Result<()> {
        Ok(())
    }

    fn receive(&mut self, message: Self::Message) -> Result<()>;
}

fn follow<F: Followed>(mut followed: F) -> Result<std::convert::Infallible> {
    // A server can accept the socket and then close it at once, for
    // example when its read fails. The delay below spaces the reconnects
    // for that case.
    let mut silent_reconnects = 0;
    loop {
        let mut socket = followed
            .client()
            .ws_connect_when_up(F::PATH, &followed.subscription())?;
        followed.connected()?;
        let mut sent_anything = false;
        while let Some(text) = next_text(&mut socket) {
            sent_anything = true;
            if let Ok(message) = serde_json::from_str(&text) {
                followed.receive(message)?;
            }
        }
        if sent_anything {
            silent_reconnects = 0;
        } else {
            std::thread::sleep(retry_delay(silent_reconnects));
            silent_reconnects += 1;
        }
    }
}

/// The selection being followed, and where its new entries go.
struct Follower {
    client: Client,
    inbox: Inbox,
    selection: Selection,
    sender: SyncSender<Received>,
    /// The position of the next entry to receive of each followed change.
    positions: Positions,
    /// The last server version that this watch told the agent about.
    warned: Option<String>,
}

impl Followed for Follower {
    type Subscription = Subscription;
    type Message = StreamMessage;

    const PATH: &'static str = "/api/stream";

    fn client(&self) -> &Client {
        &self.client
    }

    fn subscription(&self) -> Subscription {
        Subscription {
            query: self.selection.change_query(),
            positions: self.positions.clone(),
            start: Start::Log,
        }
    }

    fn connected(&mut self) -> Result<()> {
        self.match_server()
    }

    fn receive(&mut self, message: StreamMessage) -> Result<()> {
        let StreamMessage::Entry(entry) = message else {
            return Ok(());
        };
        if self.received_before(&entry) || dropped_by_incoming(&entry) {
            return Ok(());
        }
        self.sender
            .send(Received::Entry(entry))
            .map_err(|_| anyhow!("the watch stopped posting"))
    }
}

impl Follower {
    fn received_before(&mut self, entry: &LogEntry) -> bool {
        let next = self.positions.entry(entry.change_number).or_default();
        if entry.position < *next {
            return true;
        }
        *next = entry.position + 1;
        false
    }

    /// Replaces this watch with the build of nit that the server runs.
    ///
    /// An update replaces the binary and then restarts the server, which
    /// closes the socket. So when this watch connects to a server of
    /// another version, the binary it started from is the newer build. It
    /// re-executes that binary, which subscribes from the cursor, so it
    /// posts no entry twice and loses none.
    ///
    /// When that binary reports another version too, the watch tells the
    /// agent, once per server version, and keeps running.
    ///
    /// # Errors
    ///
    /// When the exec or the message to the agent fails.
    fn match_server(&mut self) -> Result<()> {
        let Some(server) = self.client.server_version() else {
            return Ok(());
        };
        if server == crate::VERSION {
            return Ok(());
        }
        if let Some(path) = exe::invoked()
            && exe::version_of(&path).as_ref() == Some(&server)
        {
            let err = exe::exec(&path);
            return Err(err).with_context(|| format!("run {}", path.display()));
        }
        if self.warned.as_ref() == Some(&server) {
            return Ok(());
        }
        self.inbox.send(&format!(
            "nit sent this, not another Claude session. This session's nit \
             watch runs nit {}, but the server runs nit {server}. Tell the user \
             to install nit {server} and restart this session.",
            crate::VERSION,
        ))?;
        self.warned = Some(server);
        Ok(())
    }
}

struct DocumentFollower {
    client: Client,
    query: DocumentQuery,
    forwarded: Delivered,
    sender: SyncSender<Received>,
}

impl Followed for DocumentFollower {
    type Subscription = DocumentSubscription;
    type Message = DocumentSent;

    const PATH: &'static str = "/api/documents/stream";

    fn client(&self) -> &Client {
        &self.client
    }

    fn subscription(&self) -> DocumentSubscription {
        DocumentSubscription {
            updates: BTreeMap::new(),
            sent: Some(self.query.clone()),
            seen: self.forwarded.clone(),
        }
    }

    fn receive(&mut self, DocumentSent { document, version }: DocumentSent) -> Result<()> {
        if self.forwarded.get(&document) == Some(&version) {
            return Ok(());
        }
        let replica = doc::load(&self.client, document)?;
        let since = match self.forwarded.get(&document) {
            Some(seen) if replica.contains(seen) => seen.clone(),
            _ => replica.last_edit_by(Writer::Author),
        };
        let edits: Vec<_> = replica
            .edits_since(&since)?
            .into_iter()
            .filter(|edit| edit.by.contains(&Writer::Reviewer))
            .collect();
        let threads = replica.threads_since(&since, Writer::Reviewer)?;
        let message = (!edits.is_empty() || !threads.is_empty()).then(|| {
            format!(
                "{DOCUMENT_LEAD}\n\ndocument {document}  version {version}  since {since}\n{}{}",
                doc::render_edits(&edits),
                doc::render_threads(document, &replica.text(), Writer::Reviewer, &threads)
            )
        });
        self.forwarded.insert(document, version.clone());
        self.sender
            .send(Received::Document(DocumentPost {
                document,
                version,
                message,
            }))
            .map_err(|_| anyhow!("the watch stopped posting"))
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Posted {
    positions: Positions,
    documents: Delivered,
}

struct Cursor {
    path: PathBuf,
}

impl Cursor {
    /// The file this watch's cursor lives in.
    ///
    /// Deletes every cursor older than [`CURSOR_LIFETIME`] first, because
    /// each session leaves one behind.
    ///
    /// The cursors live in nit's data directory, because a session
    /// outlives a reboot, and a sandbox gives each session its own
    /// temporary directory.
    ///
    /// # Errors
    ///
    /// When the data directory is unknown, or can't be created or cleaned.
    fn open(inbox: &Path, select: &SelectArgs) -> Result<Cursor> {
        let dir = nit_data_dir()?.join("watch");
        let cursor = Cursor {
            path: state_path(&dir, inbox, select, "cursor")?,
        };
        prune(&dir, SystemTime::now() - CURSOR_LIFETIME)?;
        if !cursor.path.exists() {
            cursor.migrate_0_4_0(
                &state_path(&dir, inbox, select, "positions")?,
                &state_path(&dir, inbox, select, "documents")?,
            )?;
        }
        Ok(cursor)
    }

    fn migrate_0_4_0(&self, positions: &Path, documents: &Path) -> Result<()> {
        self.write(&Posted {
            positions: read_json(positions)?,
            documents: read_json(documents)?,
        })
    }

    fn read(&self) -> Result<Posted> {
        read_json(&self.path)
    }

    /// Stores the cursor, once its message is on the socket.
    ///
    /// # Errors
    ///
    /// When the file can't be written.
    fn write(&self, posted: &Posted) -> Result<()> {
        // Written beside the cursor and renamed, because the read refuses
        // a half-written one and no later watch would start.
        let staged = self.path.with_extension("new");
        std::fs::write(&staged, serde_json::to_string(posted)?)
            .with_context(|| format!("write {}", staged.display()))?;
        std::fs::rename(&staged, &self.path).with_context(|| format!("rename {}", staged.display()))
    }
}

fn read_json<T: DeserializeOwned + Default>(path: &Path) -> Result<T> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))
}

/// The session's inbox: where to post, and what proves who posts.
#[derive(Clone)]
struct Inbox {
    path: PathBuf,
    /// The opening line of every connection, built once.
    auth: Option<String>,
}

/// One message, as the harness reads it off the socket.
#[derive(Serialize)]
struct Post<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    message: Body<'a>,
}

#[derive(Serialize)]
struct Body<'a> {
    content: &'a str,
}

#[derive(Serialize)]
struct Auth<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    token: &'a str,
}

impl Inbox {
    /// The inbox the caller named, else the one the harness exported.
    ///
    /// # Errors
    ///
    /// When neither gives a path, so there is nowhere to post.
    fn open(flag: Option<PathBuf>) -> Result<Inbox> {
        let path = if let Some(path) = flag {
            path
        } else {
            let exported = harness_var(SOCKET_VAR).ok_or_else(|| {
                anyhow!("no inbox: pass --inbox, or run where ${SOCKET_VAR} is set")
            })?;
            // `/status` spells the same address with this prefix.
            PathBuf::from(exported.strip_prefix("uds:").unwrap_or(&exported))
        };
        let auth = harness_var(TOKEN_VAR)
            .map(|token| {
                serde_json::to_string(&Auth {
                    kind: "auth",
                    token: &token,
                })
            })
            .transpose()?;
        Ok(Inbox { path, auth })
    }

    /// Posts the entries as one message, which starts a turn in an idle
    /// session.
    ///
    /// The connection opens only now, because the harness drops one that
    /// sends no complete line within 30 seconds.
    fn post(&self, entries: &[LogEntry], sources: &Sources) -> Result<()> {
        self.send(&format!("{LEAD}\n\n{}", render_entries(entries, sources)))
    }

    /// Posts `text` as one message.
    fn send(&self, text: &str) -> Result<()> {
        let mut socket = UnixStream::connect(&self.path)
            .with_context(|| format!("connect to {}", self.path.display()))?;
        if let Some(auth) = &self.auth {
            writeln!(socket, "{auth}")?;
        }
        let post = serde_json::to_vec(&Post {
            kind: "user",
            message: Body { content: text },
        })?;
        socket.write_all(&post)?;
        socket.write_all(b"\n")?;
        Ok(())
    }
}

/// The harness variable, or `None` when it is unset or empty.
fn harness_var(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|value| !value.is_empty())
}

/// One of the watch's state files in `dir`, named for the session and
/// the selection.
///
/// The session is the harness session id, else the inbox. The harness
/// names the inbox after its process, so a restarted session gets a new
/// inbox, but it keeps its id.
///
/// Two watches of different changes can share a session, and each gets
/// files of its own.
///
/// # Errors
///
/// When `dir` can't be created.
fn state_path(dir: &Path, inbox: &Path, select: &SelectArgs, extension: &str) -> Result<PathBuf> {
    let mut key = match session_id() {
        Some(id) => id.into_bytes(),
        None => inbox.as_os_str().as_encoded_bytes().to_vec(),
    };
    for tag in &select.tag {
        // The zero byte keeps one pair's end apart from the next one's
        // start, so two different selections cannot spell one key.
        key.push(0);
        key.extend_from_slice(tag.key().as_bytes());
        key.push(0);
        key.extend_from_slice(tag.value().as_bytes());
    }
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    Ok(dir.join(format!("{:016x}.{extension}", fnv1a(&key))))
}

/// The 64-bit FNV-1a hash of `bytes`.
///
/// The watch names its files after this. The hash is written out here
/// rather than taken from `DefaultHasher`, whose algorithm may change
/// between Rust releases. A name that changes loses the cursor, and the
/// next watch reposts the log the agent has already read.
fn fnv1a(bytes: &[u8]) -> u64 {
    const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    bytes.iter().fold(OFFSET, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(PRIME)
    })
}

/// Claims this watch, or returns `None` when one already runs.
///
/// The claim is an exclusive lock on the watch's own file. The operating
/// system drops the lock when the process ends, so a watch that dies with
/// its session leaves nothing stale behind.
///
/// # Errors
///
/// When the lock file can't be created or read.
fn lock(inbox: &Path, select: &SelectArgs) -> Result<Option<File>> {
    let dir = std::env::temp_dir().join("nit-watch");
    let path = state_path(&dir, inbox, select, "lock")?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .with_context(|| format!("open {}", path.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => {
            Err(e).with_context(|| format!("lock {}", path.display()))
        }
    }
}

/// Deletes the files in `dir` last written before `cutoff`.
///
/// # Errors
///
/// When `dir` can't be read, or a file can't be deleted.
fn prune(dir: &Path, cutoff: SystemTime) -> Result<()> {
    for entry in std::fs::read_dir(dir).with_context(|| format!("read {}", dir.display()))? {
        let entry = entry?;
        if entry.metadata()?.modified()? >= cutoff {
            continue;
        }
        match std::fs::remove_file(entry.path()) {
            // Another watch, starting at the same moment, deleted it first.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            result => result.with_context(|| format!("delete {}", entry.path().display()))?,
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::sync_channel;

    use nit_types::domain::{ChangeNumber, LogPayload, Tags, TagsPayload};

    use std::time::{Duration, SystemTime};

    use super::{Cursor, LogEntry, Positions, Posted, Received, fnv1a, next_run, prune};

    fn entry(position: u64) -> LogEntry {
        LogEntry {
            change_number: ChangeNumber::new(1),
            position,
            created_at: String::new(),
            payload: LogPayload::Tags(TagsPayload { tags: Tags::new() }),
        }
    }

    fn cursor(dir: &tempfile::TempDir) -> Cursor {
        Cursor {
            path: dir.path().join("watch.cursor"),
        }
    }

    /// The published FNV-1a vectors, which pin the file names a watch
    /// looks for.
    #[test]
    fn fnv1a_matches_the_published_vectors() {
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a(b"a"), 0xaf63_dc4c_8601_ec8c);
        assert_eq!(fnv1a(b"foobar"), 0x8594_4171_f739_67e8);
    }

    /// The closed channel ends the run at once, so this waits out no
    /// window.
    #[test]
    fn one_run_takes_every_waiting_entry() {
        let (sender, received) = sync_channel(4);
        for position in [1, 2, 3] {
            sender
                .send(Received::Entry(entry(position)))
                .expect("send an entry");
        }
        drop(sender);

        let run = next_run(&received).expect("a run");
        let positions: Vec<u64> = run.entries.iter().map(|e| e.position).collect();
        assert_eq!(positions, [1, 2, 3]);
        assert!(next_run(&received).is_none(), "the followers are gone");
    }

    #[test]
    fn the_cursor_reads_back_what_it_wrote() {
        let dir = tempfile::tempdir().expect("a temporary directory");
        let cursor = cursor(&dir);
        assert_eq!(
            cursor.read().expect("a missing cursor").positions,
            Positions::new()
        );
        let positions = Positions::from([(ChangeNumber::new(7), 42)]);
        cursor
            .write(&Posted {
                positions: positions.clone(),
                ..Posted::default()
            })
            .expect("write the cursor");
        assert_eq!(cursor.read().expect("read the cursor").positions, positions);
    }

    #[test]
    fn the_cursor_is_seeded_from_the_two_files_of_nit_0_4_0() {
        let dir = tempfile::tempdir().expect("a temporary directory");
        let cursor = cursor(&dir);
        let positions = dir.path().join("watch.positions");
        std::fs::write(&positions, r#"{"7":42}"#).expect("write the positions");
        cursor
            .migrate_0_4_0(&positions, &dir.path().join("watch.documents"))
            .expect("seed the cursor");
        assert_eq!(
            cursor.read().expect("read the cursor").positions,
            Positions::from([(ChangeNumber::new(7), 42)])
        );
    }

    #[test]
    fn a_truncated_cursor_fails_the_read() {
        let dir = tempfile::tempdir().expect("a temporary directory");
        let cursor = cursor(&dir);
        std::fs::write(&cursor.path, "").expect("truncate the cursor");
        assert!(cursor.read().is_err(), "an empty cursor reads as an error");
    }

    #[test]
    fn prune_deletes_only_the_files_written_before_the_cutoff() {
        let dir = tempfile::tempdir().expect("a temporary directory");
        let cutoff = SystemTime::now() - Duration::from_mins(1);
        let old = dir.path().join("old.cursor");
        let fresh = dir.path().join("fresh.cursor");
        std::fs::File::create(&old)
            .and_then(|file| file.set_modified(cutoff - Duration::from_secs(1)))
            .expect("write the old cursor");
        std::fs::write(&fresh, "1").expect("write the fresh cursor");

        prune(dir.path(), cutoff).expect("prune");
        assert!(!old.exists(), "the old cursor is gone");
        assert!(fresh.exists(), "the fresh cursor stays");
    }
}
