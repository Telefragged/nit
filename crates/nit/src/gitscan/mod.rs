//! The git layer: the push walk and merged detection.
//!
//! The detection serves the background timer; [`walk_push`] and
//! [`detect_merges`] carry the contract.
//!
//! Everything here is pure with respect to the database: it reads git and
//! returns values the caller (the api layer) folds into the per-change logs.
//! Keep refs (GC safety) are an idempotent side effect.
//!
//! - [`identity`] — `Change-Id:` trailer extraction and validation.

pub mod identity;
pub mod keep_refs;

use std::collections::HashMap;

use git2::{Commit, Oid, Repository, Sort};

use nit_types::domain::subject_of;
use nit_types::domain::{ChangeId, ChangeNumber, Sha};
use nit_types::graph;

use nit_types::domain::ChangeProjection;

pub const MERGE_COMMIT_ERROR: &str =
    "the push contains merge commits — rebase onto the base instead";

/// The name git knows an object by.
///
/// # Panics
///
/// If git spells the object name in other than 40 hex characters, as a
/// repository with SHA-256 object names does.
#[must_use]
pub fn sha_of(oid: Oid) -> Sha {
    Sha::new(oid.to_string()).expect("git spells an object name as 40 hex characters")
}

/// A commit sha truncated to 12 chars — the canonical short form for display.
#[must_use]
pub fn short_sha(sha: &Sha) -> String {
    sha.as_str().chars().take(12).collect()
}

/// One commit the push walk recorded, oldest-first.
///
/// `parent_sha` is its first parent — the previous member, or the fork for
/// the first.
#[derive(Debug, Clone)]
pub struct WalkedCommit {
    pub change_id: ChangeId,
    pub commit_sha: Sha,
    pub parent_sha: Sha,
    pub message: String,
}

/// A push walk's fork point and the commits between it and the tip.
///
/// The fork point is on the canonical ref; the commits are
/// oldest-first.
#[derive(Debug, Clone)]
pub struct PushWalk {
    pub fork_sha: Sha,
    pub commits: Vec<WalkedCommit>,
}

fn resolve_commit(repo: &Repository, refish: &str) -> Result<Oid, String> {
    repo.revparse_single(refish)
        .and_then(|o| o.peel_to_commit())
        .map(|c| c.id())
        .map_err(|e| format!("cannot resolve '{refish}': {}", e.message()))
}

/// Walks `merge-base(base, tip)..tip` oldest-first and validates it.
///
/// The whole walk is all-or-nothing: any structural fault is an
/// `Err(message)` the caller maps to a 400.
///
/// # Errors
///
/// When the repo/base/tip can't be resolved, there is no merge base, or the
/// walk contains a merge/root commit, a missing/duplicate `Change-Id`, or a
/// `fixup!`/`squash!` subject.
pub fn walk_push(git_dir: &str, base: &str, tip: &str) -> Result<PushWalk, String> {
    let repo = Repository::open(git_dir)
        .map_err(|e| format!("cannot open repository {git_dir}: {}", e.message()))?;
    let base_oid = resolve_commit(&repo, base)?;
    let tip_oid = resolve_commit(&repo, tip)?;
    let fork = repo.merge_base(base_oid, tip_oid).map_err(|e| {
        format!(
            "no merge base between '{base}' and '{tip}': {}",
            e.message()
        )
    })?;

    let commits = walk_linear(&repo, fork, tip_oid)?;
    let messages: Vec<String> = commits
        .iter()
        .map(|c| String::from_utf8_lossy(c.message_bytes()).into_owned())
        .collect();
    let short_shas: Vec<String> = commits.iter().map(|c| short_sha(&sha_of(c.id()))).collect();
    let change_ids = identity::require_change_ids(&messages, &short_shas)?;

    let mut walked = Vec::with_capacity(commits.len());
    let mut prev = sha_of(fork);
    for (i, commit) in commits.iter().enumerate() {
        let sha = sha_of(commit.id());
        walked.push(WalkedCommit {
            change_id: change_ids[i].clone(),
            commit_sha: sha.clone(),
            parent_sha: prev.clone(),
            message: messages[i].clone(),
        });
        prev = sha;
    }
    Ok(PushWalk {
        fork_sha: sha_of(fork),
        commits: walked,
    })
}

/// Walks `base..tip` oldest-first, rejecting merge and root commits.
///
/// The diff/identity model needs a single first parent everywhere.
fn walk_linear(repo: &Repository, base: Oid, tip: Oid) -> Result<Vec<Commit<'_>>, String> {
    let mut walk = repo.revwalk().map_err(|e| e.to_string())?;
    walk.push(tip).map_err(|e| e.to_string())?;
    walk.hide(base).map_err(|e| e.to_string())?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::REVERSE)
        .map_err(|e| e.to_string())?;
    let mut commits = Vec::new();
    for oid in walk {
        let oid = oid.map_err(|e| e.to_string())?;
        let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
        match commit.parent_count() {
            0 => {
                return Err(
                    "the push contains a root commit — the base must be an ancestor of the branch"
                        .to_string(),
                );
            }
            1 => {}
            _ => return Err(MERGE_COMMIT_ERROR.to_string()),
        }
        commits.push(commit);
    }
    Ok(commits)
}

/// True when a revision differs from its predecessor only by a rebase.
///
/// That is an unchanged message, and a tree that equals the old commit
/// replayed onto the new parent. Unverifiable objects make it false.
#[must_use]
pub fn pure_rebase(
    repo: &Repository,
    old_sha: &Sha,
    old_msg: &str,
    new_sha: &Sha,
    new_msg: &str,
) -> bool {
    old_msg == new_msg && replays(repo, old_sha, new_sha).unwrap_or(false)
}

fn replays(repo: &Repository, old: &Sha, new: &Sha) -> Result<bool, git2::Error> {
    let old = repo.find_commit(Oid::from_str(old.as_str())?)?;
    let new = repo.find_commit(Oid::from_str(new.as_str())?)?;
    if old.parent(0)?.tree_id() == new.parent(0)?.tree_id() {
        return Ok(old.tree_id() == new.tree_id());
    }
    let scratch = Repository::open(repo.path())?;
    // libgit2 writes to the backend of the highest priority. The disk
    // backends have priority 1 and 2.
    scratch.odb()?.add_new_mempack_backend(1000)?;
    let new = scratch.find_commit(new.id())?;
    let mut picked =
        scratch.cherrypick_commit(&scratch.find_commit(old.id())?, &new.parent(0)?, 0, None)?;
    Ok(!picked.has_conflicts() && picked.write_tree_to(&scratch)? == new.tree_id())
}

/// The canonical ref's current HEAD sha.
///
/// `None` when it can't be resolved (the merge timer's per-sweep baseline
/// check).
#[must_use]
pub fn resolve_head(repo: &Repository, canonical_ref: &str) -> Option<Sha> {
    Some(sha_of(resolve_commit(repo, canonical_ref).ok()?))
}

/// Landings observed on the canonical ref in `since..head`.
///
/// That window is the commits added since the last sweep: each open
/// change whose `Change-Id` appears on a new single-parent commit, paired
/// with the merged commit's sha. One walk covers every change; `open`
/// maps `change_id →` the change. At most one merge per change.
///
/// A merge that *stripped* its Change-Id is not detected. nit's own approve
/// action preserves the trailer through rebase and fast-forward, and
/// detecting a keyless landing would require a diff per open change on every
/// sweep.
#[must_use]
pub fn detect_merges<S: std::hash::BuildHasher>(
    repo: &Repository,
    since: &Sha,
    head: &Sha,
    open: &HashMap<ChangeId, &ChangeProjection, S>,
) -> Vec<(ChangeNumber, Sha)> {
    let (Ok(since), Ok(head)) = (Oid::from_str(since.as_str()), Oid::from_str(head.as_str()))
    else {
        return Vec::new();
    };
    let Ok(mut walk) = repo.revwalk() else {
        return Vec::new();
    };
    // A baseline that no longer resolves (a rewritten branch, a gc'd commit)
    // makes the delta undefined — re-baseline and detect nothing this sweep.
    if walk.push(head).is_err() || walk.hide(since).is_err() {
        return Vec::new();
    }

    let mut landings: HashMap<ChangeNumber, Sha> = HashMap::new();
    for oid in walk.flatten() {
        let Ok(commit) = repo.find_commit(oid) else {
            continue;
        };
        if commit.parent_count() != 1 {
            continue;
        }
        let Some(key) =
            identity::change_id_trailer(&String::from_utf8_lossy(commit.message_bytes()))
        else {
            continue;
        };
        let Some(change) = open.get(&key) else {
            continue;
        };
        // First seen wins: the unsorted walk is newest-first, so a key
        // appearing on several new commits records the newest merge.
        landings.entry(change.id).or_insert_with(|| sha_of(oid));
    }
    landings.into_iter().collect()
}

/// One walked commit of the canonical ref.
///
/// `trailer` is the commit's raw `Change-Id:` trailer when present; the api
/// layer resolves it to the change it names when building the wire shape.
#[derive(Debug, Clone)]
pub struct HistoryCommit {
    pub sha: Sha,
    pub parents: Vec<Sha>,
    pub subject: String,
    pub trailer: Option<ChangeId>,
}

/// Walks the canonical ref from its HEAD, newest-first.
///
/// The HEAD commit (the graph anchor) followed by up to `window`
/// ancestor commits, the merged history that descends below HEAD. The
/// window holds the newest of those ancestors by commit date. The order
/// is topological, so every commit precedes its parents. A merge keeps
/// both parents, and the client draws edges only to the parents inside
/// the window. The returned bool is `truncated`: the branch has at
/// least one more merged commit below the window (the client shows an
/// "earlier history hidden" marker and dangles deep forks to it).
///
/// # Errors
///
/// When the canonical ref can't be resolved or the walk fails.
pub fn canonical_history(
    repo: &Repository,
    canonical_ref: &str,
    window: u64,
) -> Result<(Vec<HistoryCommit>, bool), String> {
    let head = resolve_commit(repo, canonical_ref)?;
    // Any explicit libgit2 sort mode walks the whole reachable graph
    // before it yields the first commit. The default walk holds its
    // pending commits in date order, and it stops where this loop stops.
    let mut walk = repo.revwalk().map_err(|e| e.to_string())?;
    walk.push(head).map_err(|e| e.to_string())?;
    let take = usize::try_from(window)
        .unwrap_or(usize::MAX)
        .saturating_add(1);
    let mut out = Vec::new();
    let mut truncated = false;
    for oid in walk {
        let oid = oid.map_err(|e| e.to_string())?;
        if out.len() >= take {
            truncated = true;
            break;
        }
        let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
        let message = String::from_utf8_lossy(commit.message_bytes());
        out.push(HistoryCommit {
            sha: sha_of(oid),
            parents: commit.parent_ids().map(sha_of).collect(),
            subject: subject_of(&message),
            trailer: identity::change_id_trailer(&message),
        });
    }
    // The walk orders by date, so a commit dated before its own parent
    // arrives after that parent. The client places the rows in the order
    // they arrive, and a parent above its child draws that edge upward.
    let nodes: Vec<(Sha, Vec<Sha>)> = out
        .iter()
        .map(|c| (c.sha.clone(), c.parents.clone()))
        .collect();
    let row: HashMap<Sha, usize> = graph::row_order(&nodes)
        .into_iter()
        .enumerate()
        .map(|(i, sha)| (sha, i))
        .collect();
    out.sort_by_key(|c| row[&c.sha]);
    Ok((out, truncated))
}

/// The keep-ref maintenance for one change's revisions — idempotent.
pub fn maintain_keep_refs(repo: &Repository, change: &ChangeProjection) {
    for revision in &change.revisions {
        keep_refs::ensure_keep_ref(repo, change.id, revision.number, &revision.commit_sha);
    }
}

#[cfg(test)]
mod tests {
    use nit_types::domain::RevisionNumber;
    use std::collections::HashMap;

    use git2::{Oid, Repository, Signature};

    use super::{canonical_history, detect_merges, pure_rebase, sha_of};
    use nit_types::domain::{ChangeId, ChangeNumber, Sha};
    use nit_types::domain::{ChangeProjection, RevisionProjection};

    /// Flat paths only.
    fn commit(
        repo: &Repository,
        parents: &[Oid],
        seconds: i64,
        message: &str,
        files: &[(&str, &str)],
    ) -> Oid {
        let parent_commits: Vec<git2::Commit> = parents
            .iter()
            .map(|p| repo.find_commit(*p).expect("find parent"))
            .collect();
        let base_tree = parent_commits
            .first()
            .map(|c| c.tree().expect("parent tree"));
        let mut builder = repo.treebuilder(base_tree.as_ref()).expect("treebuilder");
        for (path, content) in files {
            let blob = repo.blob(content.as_bytes()).expect("write blob");
            builder.insert(path, blob, 0o100_644).expect("insert");
        }
        let tree = repo
            .find_tree(builder.write().expect("write tree"))
            .expect("find tree");
        let sig = Signature::new("t", "t@e", &git2::Time::new(seconds, 0)).expect("signature");
        let parent_refs: Vec<&git2::Commit> = parent_commits.iter().collect();
        repo.commit(None, &sig, &sig, message, &tree, &parent_refs)
            .expect("commit")
    }

    fn keyed(subject: &str, key: &str) -> String {
        let key = ChangeId::new(key).expect("valid change id");
        format!("{subject}\n\nChange-Id: {key}\n")
    }

    fn change_proj(id: u64, key: &str, commit: Oid, base: Oid) -> ChangeProjection {
        let mut proj = ChangeProjection::new(
            ChangeNumber::new(id),
            1,
            ChangeId::new(key).expect("valid change id"),
        );
        proj.revisions.push(RevisionProjection {
            number: RevisionNumber::new(0),
            commit_sha: sha_of(commit),
            parent_sha: sha_of(base),
            fork_sha: sha_of(base),
            message: keyed("subject", key),
            resets_status: true,
            created_at: "t0".to_string(),
            attachments: vec![],
            base_attachments: vec![],
        });
        proj
    }

    fn repo() -> (tempfile::TempDir, Repository, Oid) {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = Repository::init(dir.path()).expect("init repo");
        let root = commit(&repo, &[], 0, "init\n", &[("README", "hello\n")]);
        (dir, repo, root)
    }

    fn open<'a>(changes: &[&'a ChangeProjection]) -> HashMap<ChangeId, &'a ChangeProjection> {
        changes.iter().map(|c| (c.change_id.clone(), *c)).collect()
    }

    /// The merge rebase may adapt the diff, so the merged content can
    /// match no pushed revision; the Change-Id still identifies the merge
    /// and the merged commit's sha is recorded.
    #[test]
    fn drifted_landing_is_detected() {
        let (_dir, repo, root) = repo();
        let feat = commit(
            &repo,
            &[root],
            0,
            &keyed("feat", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a\n")],
        );
        let change = change_proj(1, "I1111111111111111111111111111111111111111", feat, root);
        let merged = commit(
            &repo,
            &[root],
            0,
            &keyed("feat", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a adapted\n")],
        );
        let got = detect_merges(&repo, &sha_of(root), &sha_of(merged), &open(&[&change]));
        assert_eq!(got, vec![(ChangeNumber::new(1), sha_of(merged))]);
    }

    #[test]
    fn a_fork_point_comes_after_both_its_children() {
        let (_dir, repo, root) = repo();
        let fork = commit(&repo, &[root], 300, "fork point\n", &[]);
        let old = commit(&repo, &[fork], 100, "old child\n", &[]);
        let new = commit(&repo, &[fork], 500, "new child\n", &[]);
        let tip = commit(&repo, &[new, old], 900, "tip\n", &[]);

        let (walked, _) = canonical_history(&repo, sha_of(tip).as_str(), 5).expect("history");
        let subjects: Vec<&str> = walked.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(
            subjects,
            ["tip", "new child", "old child", "fork point", "init"]
        );
    }

    #[test]
    fn keyless_landing_is_not_detected() {
        let (_dir, repo, root) = repo();
        let feat = commit(
            &repo,
            &[root],
            0,
            &keyed("feat", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a\n")],
        );
        let change = change_proj(1, "I1111111111111111111111111111111111111111", feat, root);
        let merged = commit(
            &repo,
            &[root],
            0,
            "merged without a trailer\n",
            &[("a.txt", "a\n")],
        );
        let got = detect_merges(&repo, &sha_of(root), &sha_of(merged), &open(&[&change]));
        assert_eq!(got, vec![]);
    }

    /// One delta walk detects every member that merged, here a stacked
    /// prefix where A and B merge, each at its own revision.
    #[test]
    fn stacked_prefix_detects_each_member() {
        let (_dir, repo, root) = repo();
        let a_feat = commit(
            &repo,
            &[root],
            0,
            &keyed("a", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a\n")],
        );
        let b_feat = commit(
            &repo,
            &[a_feat],
            0,
            &keyed("b", "I2222222222222222222222222222222222222222"),
            &[("b.txt", "b\n")],
        );
        let a = change_proj(1, "I1111111111111111111111111111111111111111", a_feat, root);
        let b = change_proj(
            2,
            "I2222222222222222222222222222222222222222",
            b_feat,
            a_feat,
        );
        let landed_a = commit(
            &repo,
            &[root],
            0,
            &keyed("a", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a\n")],
        );
        let landed_b = commit(
            &repo,
            &[landed_a],
            0,
            &keyed("b", "I2222222222222222222222222222222222222222"),
            &[("b.txt", "b\n")],
        );
        let mut got = detect_merges(&repo, &sha_of(root), &sha_of(landed_b), &open(&[&a, &b]));
        got.sort_unstable();
        assert_eq!(
            got,
            vec![
                (ChangeNumber::new(1), sha_of(landed_a)),
                (ChangeNumber::new(2), sha_of(landed_b))
            ]
        );
    }

    #[test]
    fn commit_outside_the_open_set_is_ignored() {
        let (_dir, repo, root) = repo();
        let feat = commit(
            &repo,
            &[root],
            0,
            &keyed("feat", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a\n")],
        );
        let change = change_proj(1, "I1111111111111111111111111111111111111111", feat, root);
        let merged = commit(
            &repo,
            &[root],
            0,
            &keyed("other", "I9999999999999999999999999999999999999999"),
            &[("z.txt", "z\n")],
        );
        let got = detect_merges(&repo, &sha_of(root), &sha_of(merged), &open(&[&change]));
        assert_eq!(got, vec![]);
    }

    #[test]
    fn unresolvable_baseline_detects_nothing() {
        let (_dir, repo, root) = repo();
        let feat = commit(
            &repo,
            &[root],
            0,
            &keyed("feat", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a\n")],
        );
        let change = change_proj(1, "I1111111111111111111111111111111111111111", feat, root);
        let merged = commit(
            &repo,
            &[root],
            0,
            &keyed("feat", "I1111111111111111111111111111111111111111"),
            &[("a.txt", "a\n")],
        );
        let absent = Sha::new("0".repeat(40)).expect("40 zeroes name no object");
        let got = detect_merges(&repo, &absent, &sha_of(merged), &open(&[&change]));
        assert_eq!(got, vec![]);
    }

    fn object_count(repo: &Repository) -> usize {
        let mut count = 0;
        repo.odb()
            .expect("odb")
            .foreach(|_| {
                count += 1;
                true
            })
            .expect("list objects");
        count
    }

    const BASE: &str = "1\n2\n3\n4\n5\n6\n7\n8\n";
    const EDIT_LINE_4: &str = "1\n2\n3\nX\n5\n6\n7\n8\n";
    const EDIT_CONTEXT_LINE_7: &str = "1\n2\n3\n4\n5\n6\nY\n8\n";
    const EDIT_LINES_4_AND_7: &str = "1\n2\n3\nX\n5\n6\nY\n8\n";
    const EDIT_LINES_1_4_AND_7: &str = "Z\n2\n3\nX\n5\n6\nY\n8\n";

    fn rebase_of(rebased: &str) -> (tempfile::TempDir, Repository, Sha, Sha) {
        let (dir, repo, root) = repo();
        let base = commit(&repo, &[root], 0, "base\n", &[("a.txt", BASE)]);
        let old = commit(&repo, &[base], 0, "m\n", &[("a.txt", EDIT_LINE_4)]);
        let moved = commit(
            &repo,
            &[base],
            0,
            "main\n",
            &[("a.txt", EDIT_CONTEXT_LINE_7)],
        );
        let new = commit(&repo, &[moved], 0, "m\n", &[("a.txt", rebased)]);
        (dir, repo, sha_of(old), sha_of(new))
    }

    #[test]
    fn a_base_edit_in_the_context_is_a_pure_rebase() {
        let (_dir, repo, old, new) = rebase_of(EDIT_LINES_4_AND_7);
        assert!(pure_rebase(&repo, &old, "m\n", &new, "m\n"));
    }

    #[test]
    fn an_edit_on_top_of_the_rebase_is_not_pure_and_writes_nothing() {
        let (_dir, repo, old, new) = rebase_of(EDIT_LINES_1_4_AND_7);
        let before = object_count(&repo);
        assert!(!pure_rebase(&repo, &old, "m\n", &new, "m\n"));
        assert_eq!(object_count(&repo), before);
    }

    #[test]
    fn a_message_edit_is_not_pure() {
        let (_dir, repo, root) = repo();
        let old = commit(&repo, &[root], 0, "m\n", &[("a.txt", "a\n")]);
        let new = commit(&repo, &[root], 0, "n\n", &[("a.txt", "a\n")]);
        assert!(!pure_rebase(
            &repo,
            &sha_of(old),
            "m\n",
            &sha_of(new),
            "n\n"
        ));
    }
}
