//! End-to-end CLI: the real `nit` binary (`CARGO_BIN_EXE`) run from inside a
//! fixture repo against a real server. The author drives push / status /
//! log / comment / reopen one-shot (the live follower lives in
//! `cli_watch.rs`).
//!
//! `nit push` walks the change-centric model: oldest-first, upsert each change
//! by its `Change-Id`, append a revision iff the sha moved. `nit status`
//! reads the changes that carry the checkout's branch tag, and `nit log`
//! reads a change by its number.

use crate::common;

use std::io::Write;
use std::process::Command;

use common::{
    GitRepo, TestServer, change_tags, first_repo_id, get_changes, msg, nit, nit_env, nit_register,
};

const IX: &str = "I7800000000000000000000000000000000000000";
const IA: &str = "Ia000000000000000000000000000000000000000";
const IB: &str = "Ib000000000000000000000000000000000000000";
const IC: &str = "Ic000000000000000000000000000000000000000";

/// The change number of the only change on the server.
fn only_change(server: &TestServer) -> String {
    get_changes(server, "")[0]["id"]
        .as_u64()
        .expect("the registered change")
        .to_string()
}

/// `nit push` registers the changes it walks and prints their digest;
/// `nit status` then reads the change back by the worktree it was pushed
/// from, and `nit log` by its number.
#[test]
fn push_prints_digest_then_status_and_log_read_it_back() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\nb\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap(); // the author's checkout
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let (ok, push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");
    // push prints the digest of the changes that have its tags, one line
    // each (number change_id status rN Nu subject).
    let push = push.as_str().expect("push prints text");
    assert!(push.contains("tag branch=feat"), "{push}");
    assert!(
        push.contains("Ia") && push.contains("pending") && push.contains("r0"),
        "{push}"
    );

    // status reads by the worktree's tag (the harness clears the session
    // id) and prints one line per change that has it.
    let (ok, status, stderr) = nit(&server, &g, &["status"]);
    assert!(ok, "{stderr}");
    let status = status.as_str().expect("status prints text");
    assert!(status.starts_with("tag worktree="), "{status}");
    assert!(
        status.contains("Ia") && status.contains("pending") && status.contains("r0"),
        "{status}"
    );

    let (ok, log, stderr) = nit(&server, &g, &["log", &only_change(&server)]);
    assert!(ok, "{stderr}");
    let log = log.as_str().expect("log prints text");
    assert!(
        log.contains("revision "),
        "one revision entry rendered: {log}"
    );
}

/// An amend (same Change-Id, new sha) appends a second revision (revision 1); a
/// re-push with nothing moved is idempotent and adds no entry.
#[test]
fn amend_appends_a_revision_idempotent_repush_does_not() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\nb\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let (ok, _push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");

    let c1b = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\nB\n")]);
    g.branch("feat", c1b);
    let (ok, push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");
    assert!(
        push.as_str().is_some_and(|d| d.contains("r1")),
        "amend is revision 1: {push}"
    );

    let (ok, log, stderr) = nit(&server, &g, &["log", &only_change(&server)]);
    assert!(ok, "{stderr}");
    let log = log.as_str().expect("log prints text");
    assert_eq!(
        log.matches("revision ").count(),
        2,
        "two revision entries: {log}"
    );
    let (ok, log, stderr) = nit(&server, &g, &["log", &only_change(&server), "1.."]);
    assert!(ok, "{stderr}");
    assert_eq!(
        log.as_str().unwrap().matches("revision ").count(),
        1,
        "a range reads the entries from its start on: {log}"
    );

    let (ok, push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");
    assert!(push.as_str().is_some_and(|d| d.contains("r1")), "{push}");
    let (_ok, log, _) = nit(&server, &g, &["log", &only_change(&server)]);
    assert_eq!(
        log.as_str().unwrap().matches("revision ").count(),
        2,
        "{log}"
    );
}

/// `nit comment --change-id` opens a thread; `--thread … --resolve` replies and
/// resolves it; `--change <numeric>` targets the same change by id.
#[test]
fn comment_opens_replies_resolves() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\nb\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);
    let (ok, _push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");

    // Open a new thread on the change, resolved by the cwd's Change-Id. The
    // confirmation names the thread, its anchor, and its state.
    let (ok, opened, stderr) = nit(
        &server,
        &g,
        &[
            "comment",
            "--change-id",
            IA,
            "--file",
            "a.txt",
            "--line",
            "1",
            "-m",
            "is this right?",
        ],
    );
    assert!(ok, "{stderr}");
    let opened = opened.as_str().expect("comment prints text");
    assert!(opened.contains("opened thread"), "{opened}");
    assert!(opened.contains("a.txt:1"), "anchor shown: {opened}");
    assert!(
        opened.trim_end().ends_with("open"),
        "born unresolved: {opened}"
    );
    let thread_id = field_after(opened, "thread ");
    let change_num = field_after(opened, "on change ");

    let (ok, reply, stderr) = nit(
        &server,
        &g,
        &[
            "comment",
            "--change-id",
            IA,
            "--thread",
            &thread_id.to_string(),
            "-m",
            "fixed it",
            "--resolve",
        ],
    );
    assert!(ok, "{stderr}");
    let reply = reply.as_str().expect("comment prints text");
    assert!(
        reply.contains(&format!("replied on thread {thread_id}")),
        "{reply}"
    );
    assert!(reply.trim_end().ends_with("resolved"), "{reply}");

    // `--change <number>` targets the same change as `--change-id Ia`.
    let (ok, by_num, stderr) = nit(
        &server,
        &g,
        &[
            "comment",
            "--change",
            &change_num.to_string(),
            "-m",
            "by number",
        ],
    );
    assert!(ok, "{stderr}");
    let by_num = by_num.as_str().expect("comment prints text");
    assert!(
        by_num.contains(&format!("on change {change_num}")),
        "{by_num}"
    );

    // `--file` without `--line` or `--range` opens a thread on the file.
    let (ok, on_file, stderr) = nit(
        &server,
        &g,
        &[
            "comment",
            "--change-id",
            IA,
            "--file",
            "a.txt",
            "-m",
            "split this file",
        ],
    );
    assert!(ok, "{stderr}");
    let on_file = on_file.as_str().expect("comment prints text");
    assert!(on_file.contains("a.txt"), "anchor shown: {on_file}");
    assert!(!on_file.contains("a.txt:"), "no line: {on_file}");
}

#[test]
fn comment_on_a_rect_and_an_element() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\nb\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);
    let (ok, _push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");
    for (flag, value, label) in [
        ("--rect", "10,20,40,30", "a.txt@10,20 40x30"),
        ("--element", "/html/body/div[2]", "a.txt#/html/body/div[2]"),
    ] {
        let (ok, out, stderr) = nit(
            &server,
            &g,
            &[
                "comment",
                "--change-id",
                IA,
                "--file",
                "a.txt",
                flag,
                value,
                "-m",
                "here",
            ],
        );
        assert!(ok, "{stderr}");
        let out = out.as_str().expect("comment prints text");
        assert!(out.contains(label), "anchor shown: {out}");
    }
    let (ok, _, stderr) = nit(
        &server,
        &g,
        &[
            "comment",
            "--change-id",
            IA,
            "--file",
            "a.txt",
            "--rect",
            "1,2,0,4",
            "-m",
            "x",
        ],
    );
    assert!(!ok, "an empty rect is refused");
    assert!(stderr.contains("one pixel"), "{stderr}");
}

/// `-F` reads the body from a file; `-F -` reads stdin. `nit log` shows
/// both bodies back.
#[test]
fn comment_body_from_file_and_stdin() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\nb\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);
    let (ok, _push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");

    let body_path = g.dir.path().join("body.md");
    std::fs::write(&body_path, "a body from a **file**\n").unwrap();
    let (ok, opened, stderr) = nit(
        &server,
        &g,
        &[
            "comment",
            "--change-id",
            IA,
            "-F",
            body_path.to_str().unwrap(),
        ],
    );
    assert!(ok, "{stderr}");
    assert!(
        opened.as_str().is_some_and(|o| o.contains("opened thread")),
        "{opened}"
    );

    let mut child = Command::new(env!("CARGO_BIN_EXE_nit"))
        .args(["comment", "--change-id", IA, "-F", "-"])
        .current_dir(g.workdir())
        .env("NIT_SERVER", &server.base)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("running nit");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"a body from stdin\n")
        .unwrap();
    let out = child.wait_with_output().expect("nit exits");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );

    let (ok, log, stderr) = nit(&server, &g, &["log", &only_change(&server)]);
    assert!(ok, "{stderr}");
    let log = log.as_str().expect("log prints text");
    assert!(log.contains("a body from a **file**"), "{log}");
    assert!(log.contains("a body from stdin"), "{log}");
}

/// The number following `marker` in a confirmation line (e.g. the id in
/// `opened thread 5 …` via `"thread "`).
fn field_after(text: &str, marker: &str) -> u64 {
    text.split(marker)
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|tok| tok.parse().ok())
        .unwrap_or_else(|| panic!("no number after {marker:?} in {text:?}"))
}

/// `nit reopen` clears an abandoned change back to its retained status so a new
/// revision can be pushed.
#[test]
fn reopen_an_abandoned_change() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let (ok, _push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");

    let (ok, detail, stderr) = nit(&server, &g, &["abandon", "--change-id", IA]);
    assert!(ok, "{stderr}");
    assert!(
        detail
            .as_str()
            .is_some_and(|d| d.contains("Ia") && d.contains("abandoned")),
        "{detail}"
    );

    let (ok, detail, stderr) = nit(&server, &g, &["reopen", "--change-id", IA]);
    assert!(ok, "{stderr}");
    assert!(
        detail
            .as_str()
            .is_some_and(|d| d.contains("Ia") && d.contains("reopened")),
        "{detail}"
    );

    // No 409 gate after reopen — the change accepts a new push.
    let (ok, push, stderr) = nit_register(&server, &g);
    assert!(ok, "reopened change accepts a push: {stderr}");
    assert!(push.as_str().is_some_and(|d| d.contains("Ia")), "{push}");
}

/// `nit gc` prints what the server deleted. A change closed within the
/// retention is not deleted.
#[test]
fn gc_prints_what_it_deleted() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);
    let (ok, _push, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");
    let (ok, _, stderr) = nit(&server, &g, &["abandon", "--change-id", IA]);
    assert!(ok, "{stderr}");

    let (ok, report, stderr) = nit(&server, &g, &["gc", "--retention-days", "1"]);

    assert!(ok, "{stderr}");
    assert_eq!(
        report.as_str(),
        Some("closed changes deleted: 0\nattachments deleted: 0 (0 B)"),
        "{report}"
    );
    assert_eq!(
        get_changes(&server, "").len(),
        1,
        "the change is not deleted"
    );
}

/// Push fails when any commit lacks a `Change-Id` — the all-or-nothing walk rejects the branch.
#[test]
fn push_without_change_number_fails_with_a_helpful_message() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], "core: add a\n", &[("a.txt", "a\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let (ok, _json, stderr) = nit_register(&server, &g);
    assert!(!ok, "a missing Change-Id must fail the push");
    assert!(
        stderr.contains("Change-Id trailer"),
        "the error names the missing trailer: {stderr}"
    );
}

/// Without `--tag`, `nit status` selects by the harness session, else
/// the worktree, else the branch. `--tag` replaces that with any tag.
#[test]
fn status_selects_by_the_session_worktree_or_branch_or_an_explicit_tag() {
    let g = GitRepo::new();
    let a = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\n")]);
    let b = g.commit(&[a], &msg("core: add b", IB), &[("b.txt", "b\n")]);
    g.branch("feat", b);
    let c = g.commit(&[g.root], &msg("core: add c", IC), &[("c.txt", "c\n")]);
    g.branch("other", c);
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    g.repo.set_head("refs/heads/feat").unwrap();
    let (ok, _, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");
    g.repo.set_head("refs/heads/other").unwrap();
    let (ok, _, stderr) = nit_register(&server, &g);
    assert!(ok, "{stderr}");
    g.repo.set_head("refs/heads/feat").unwrap();

    // The harness clears the session id, so the worktree comes first, and
    // both branches were pushed from it.
    let (ok, status, stderr) = nit(&server, &g, &["status"]);
    assert!(ok, "{stderr}");
    let status = status.as_str().expect("status prints text");
    let lines: Vec<&str> = status.lines().collect();
    assert_eq!(
        lines[0],
        format!("tag worktree={}", g.canonical_workdir()),
        "{status}"
    );
    assert_eq!(
        lines.len(),
        4,
        "one line per change in the worktree: {status}"
    );
    assert!(
        lines[1].contains("Ia") && lines[2].contains("Ib") && lines[3].contains("Ic"),
        "{status}"
    );

    // A session id comes before the worktree. No change carries this one.
    let (ok, status, stderr) = nit_env(
        &server,
        &g,
        &["status"],
        &[("CLAUDE_CODE_SESSION_ID", "sess-9")],
    );
    assert!(ok, "{stderr}");
    let status = status.as_str().expect("status prints text");
    assert_eq!(status.trim_end(), "tag session-id=sess-9", "{status}");

    let (ok, status, stderr) = nit(&server, &g, &["status", "--tag", "branch=other"]);
    assert!(ok, "{stderr}");
    let status = status.as_str().expect("status prints text");
    assert!(status.starts_with("tag branch=other\n"), "{status}");
    assert!(status.contains("Ic") && !status.contains("Ia"), "{status}");
}

#[test]
fn status_before_any_push_says_run_nit_push_first() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: x", IX), &[("x.txt", "x\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let out = Command::new(env!("CARGO_BIN_EXE_nit"))
        .args(["status"])
        .current_dir(g.workdir())
        .env("NIT_SERVER", &server.base)
        .output()
        .unwrap();
    assert!(!out.status.success(), "status before push must fail");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("run 'nit push' first"), "{stderr}");
}

/// An unreachable server is reported as a connection error.
#[test]
fn push_to_a_dead_server_reports_unreachable() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: x", IX), &[("x.txt", "x\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();

    // A socket that is bound but never listens: the kernel refuses every
    // connection to its port, and no other socket can bind the port while
    // this one is open.
    let refusing = tokio::net::TcpSocket::new_v4().unwrap();
    refusing.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let base = format!("http://{}", refusing.local_addr().unwrap());

    let out = Command::new(env!("CARGO_BIN_EXE_nit"))
        .args(["push", "feat"])
        .current_dir(g.workdir())
        .env("NIT_SERVER", &base)
        .output()
        .unwrap();
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("is 'nit serve' running?"), "{stderr}");
}

/// Bare `nit push` (no args) resolves the cwd's checked-out commit.
#[test]
fn bare_push_resolves_head() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: a", IA), &[("a.txt", "a\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let (ok, _, stderr) = nit(&server, &g, &["repo", "create", "--canonical-ref", "main"]);
    assert!(ok, "repo create: {stderr}");
    let (ok, push, stderr) = nit(&server, &g, &["push"]);
    assert!(ok, "bare push resolves HEAD: {stderr}");
    assert!(push.as_str().is_some_and(|d| d.contains("Ia")), "{push}");
}

/// A detached HEAD has no branch name, yet bare `nit push` resolves the
/// checked-out commit just the same.
#[test]
fn push_resolves_detached_head() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: a", IA), &[("a.txt", "a\n")]);
    g.repo.set_head_detached(c1).unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let (ok, _, stderr) = nit(&server, &g, &["repo", "create", "--canonical-ref", "main"]);
    assert!(ok, "repo create: {stderr}");
    let (ok, push, stderr) = nit(&server, &g, &["push"]);
    assert!(ok, "detached HEAD resolves: {stderr}");
    assert!(push.as_str().is_some_and(|d| d.contains("Ia")), "{push}");
}

/// `nit push` tags what it observes about the checkout: the branch,
/// the worktree, and the harness session. It adds whatever `--tag` names.
/// An explicit rev drops `branch`.
#[test]
fn push_tags_derived_and_explicit_values() {
    let g = GitRepo::new();
    let c1 = g.commit(&[g.root], &msg("core: add a", IA), &[("a.txt", "a\n")]);
    g.branch("feat", c1);
    g.repo.set_head("refs/heads/feat").unwrap();
    let server = TestServer::start(g.dir.path().join("nit.sqlite3"), None);

    let (ok, _, stderr) = nit(&server, &g, &["repo", "create", "--canonical-ref", "main"]);
    assert!(ok, "repo create: {stderr}");
    let (ok, _, stderr) = nit_env(
        &server,
        &g,
        &["push", "--tag", "feature=epic-saga"],
        &[("CLAUDE_CODE_SESSION_ID", "sess-1")],
    );
    assert!(ok, "{stderr}");

    let repo_id = first_repo_id(&server);
    let tags = change_tags(&server, repo_id, IA);
    assert_eq!(tags["branch"], "feat");
    assert_eq!(tags["worktree"], g.canonical_workdir());
    assert_eq!(tags["session-id"], "sess-1");
    assert_eq!(tags["feature"], "epic-saga");

    let c2 = g.commit(&[c1], &msg("core: add b", IB), &[("b.txt", "b\n")]);
    g.branch("feat", c2);
    let (ok, _, stderr) = nit(&server, &g, &["push", "feat"]);
    assert!(ok, "{stderr}");
    let tags = change_tags(&server, repo_id, IB);
    assert!(
        tags.get("branch").is_none(),
        "no branch for an explicit rev: {tags}"
    );
    assert_eq!(tags["worktree"], g.canonical_workdir());
    assert!(
        tags.get("session-id").is_none(),
        "the harness clears the ambient session id: {tags}"
    );
}
