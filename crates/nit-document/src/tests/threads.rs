use proptest::prelude::*;
use proptest::sample::Index;

use crate::tests::{fork, sync, written};
use crate::{Document, ThreadError, Writer};

#[derive(Debug, Clone)]
enum Step {
    Comment {
        at: Index,
        len: Index,
        body: String,
    },
    Reply {
        thread: Index,
        body: String,
    },
    Resolve {
        thread: Index,
        resolved: bool,
    },
    Splice {
        at: Index,
        delete: Index,
        insert: String,
    },
}

fn body() -> impl Strategy<Value = String> {
    "[a-c]{1,3}"
}

fn step() -> impl Strategy<Value = Step> {
    let index = any::<Index>;
    prop_oneof![
        3 => (index(), index(), body()).prop_map(|(at, len, body)| Step::Comment { at, len, body }),
        2 => (index(), body()).prop_map(|(thread, body)| Step::Reply { thread, body }),
        1 => (index(), any::<bool>()).prop_map(|(thread, resolved)| Step::Resolve { thread, resolved }),
        2 => (index(), index(), "[a-c\\n]{0,3}")
            .prop_map(|(at, delete, insert)| Step::Splice { at, delete, insert }),
    ]
}

fn apply(replica: &mut Document, writer: Writer, step: &Step) {
    let len = replica.text().chars().count();
    let threads = replica.threads();
    let mut editor = replica.editor(writer);
    match step {
        Step::Comment {
            at,
            len: count,
            body,
        } if len > 0 => {
            let start = at.index(len);
            let end = start + 1 + count.index(len - start);
            editor.comment(start, end, body).unwrap();
        }
        Step::Reply { thread, body } if !threads.is_empty() => {
            let id = threads[thread.index(threads.len())].id;
            editor.reply(id, body, None).unwrap();
        }
        Step::Resolve { thread, resolved } if !threads.is_empty() => {
            let id = threads[thread.index(threads.len())].id;
            editor.reply(id, "", Some(*resolved)).unwrap();
        }
        Step::Splice { at, delete, insert } => {
            let at = at.index(len + 1);
            editor
                .splice(at, delete.index(len - at + 1), insert)
                .unwrap();
        }
        Step::Comment { .. } | Step::Reply { .. } | Step::Resolve { .. } => {}
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 256, failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn threads_converge(
        base in "[a-c\\n ]{0,8}",
        first in proptest::collection::vec(step(), 0..8),
        second in proptest::collection::vec(step(), 0..8),
    ) {
        let author = written(&base);
        let mut replicas = [fork(&author, 2), fork(&author, 3)];
        for step in &first {
            apply(&mut replicas[0], Writer::Author, step);
        }
        for step in &second {
            apply(&mut replicas[1], Writer::Reviewer, step);
        }
        let [a, b] = &mut replicas;
        sync(a, b);
        sync(b, a);
        prop_assert_eq!(a.text(), b.text());
        prop_assert_eq!(a.threads(), b.threads());
        let len = a.text().chars().count();
        for thread in a.threads() {
            prop_assert!(thread.anchor.start <= thread.anchor.end && thread.anchor.end <= len);
            prop_assert!(!thread.comments.is_empty());
        }
        let reloaded = Document::load(&a.save()).unwrap();
        prop_assert_eq!(reloaded.threads(), a.threads());
    }

    #[test]
    fn a_thread_keeps_its_characters(
        (head, tail) in ("[a-c\\n]{0,6}", "[a-c\\n]{0,6}"),
        (new_head, new_tail) in ("[a-c\\n]{0,6}", "[a-c\\n]{0,6}"),
    ) {
        let author = written(&format!("{head}XYZ{tail}"));
        let mut replicas = [fork(&author, 2), fork(&author, 3)];
        let start = head.chars().count();
        let id = replicas[0].editor(Writer::Reviewer).comment(start, start + 3, "why").unwrap();
        let mut author = replicas[1].editor(Writer::Author);
        author.splice(start + 3, tail.chars().count(), &new_tail).unwrap();
        author.splice(0, start, &new_head).unwrap();
        let [a, b] = &mut replicas;
        sync(a, b);
        sync(b, a);
        let thread = a.threads().into_iter().find(|thread| thread.id == id).unwrap();
        let text: String = a.text().chars().skip(thread.anchor.start).take(thread.anchor.end - thread.anchor.start).collect();
        prop_assert_eq!(text, "XYZ");
    }
}

#[test]
fn a_thread_has_the_writer_and_the_time_of_each_comment() {
    let mut author = Document::new().with_peer(1);
    author
        .editor(Writer::Author)
        .splice(0, 0, "one two three\n")
        .unwrap();
    let id = author
        .editor(Writer::Author)
        .comment(4, 7, "why two?")
        .unwrap();
    author.set_time_of_next_edit(4_102_444_800);
    author
        .editor(Writer::Author)
        .reply(id, "because", None)
        .unwrap();
    let mut reviewer = fork(&author, 2);
    reviewer
        .editor(Writer::Reviewer)
        .reply(id, "fine", Some(true))
        .unwrap();

    let [thread] = reviewer.threads().try_into().unwrap();
    assert_eq!(
        (
            thread.id,
            thread.anchor.start,
            thread.anchor.end,
            thread.resolved
        ),
        (id, 4, 7, true)
    );
    let comments: Vec<(Writer, &str)> = thread
        .comments
        .iter()
        .map(|comment| (comment.writer, comment.body.as_str()))
        .collect();
    assert_eq!(
        comments,
        [
            (Writer::Author, "why two?"),
            (Writer::Author, "because"),
            (Writer::Reviewer, "fine")
        ]
    );
    assert_eq!(thread.comments[1].created_at, "2100-01-01T00:00:00Z");
}

#[test]
fn a_thread_of_an_older_version_is_on_the_text_of_that_version() {
    let mut replica = written("one two three\n");
    let old = replica.version();
    replica.editor(Writer::Author).splice(4, 4, "").unwrap();
    replica
        .editor(Writer::Author)
        .splice(0, 0, "zero ")
        .unwrap();
    let on_two = replica
        .editor(Writer::Reviewer)
        .comment_at(&old, 4, 7, "why was two here?")
        .unwrap();
    let on_zero = replica
        .editor(Writer::Reviewer)
        .comment(0, 4, "why zero?")
        .unwrap();

    let ranges = |threads: Vec<crate::DocumentThread>| -> Vec<_> {
        threads
            .into_iter()
            .map(|thread| (thread.id, thread.anchor.start, thread.anchor.end))
            .collect()
    };
    assert_eq!(replica.text(), "zero one three\n");
    assert_eq!(ranges(replica.threads()), [(on_zero, 0, 4), (on_two, 9, 9)]);
    assert_eq!(ranges(replica.threads_at(&old).unwrap()), [(on_two, 4, 7)]);

    let unknown: crate::Version = "9@9".parse().unwrap();
    assert!(replica.threads_at(&unknown).is_err());
    assert_eq!(
        replica
            .editor(Writer::Reviewer)
            .comment_at(&unknown, 0, 1, "x"),
        Err(ThreadError::UnknownVersion)
    );
}

#[test]
fn threads_since_has_the_comments_and_states_of_writers_after_a_version() {
    let mut author = written("one two three\n");
    let answered = author.editor(Writer::Author).comment(0, 3, "one?").unwrap();
    let resolved = author.editor(Writer::Author).comment(4, 7, "two?").unwrap();
    let untouched = author
        .editor(Writer::Author)
        .comment(8, 13, "three?")
        .unwrap();
    let mut reviewer = fork(&author, 2);
    reviewer
        .editor(Writer::Reviewer)
        .reply(answered, "seen before", None)
        .unwrap();
    let old = reviewer.version();
    reviewer
        .editor(Writer::Reviewer)
        .reply(answered, "yes", None)
        .unwrap();
    reviewer
        .editor(Writer::Reviewer)
        .reply(resolved, "", Some(true))
        .unwrap();
    let started = reviewer
        .editor(Writer::Reviewer)
        .comment(12, 13, "why e?")
        .unwrap();
    sync(&reviewer, &mut author);
    author
        .editor(Writer::Author)
        .reply(untouched, "three.", Some(true))
        .unwrap();

    let since = |writer| -> Vec<_> {
        author
            .threads_since(&old, writer)
            .unwrap()
            .into_iter()
            .map(|thread| {
                let bodies: Vec<String> = thread.comments.into_iter().map(|c| c.body).collect();
                (thread.id, thread.resolved, bodies)
            })
            .collect()
    };
    assert_eq!(
        since(Writer::Reviewer),
        [
            (answered, false, vec!["yes".to_string()]),
            (resolved, true, vec![]),
            (started, false, vec!["why e?".to_string()]),
        ]
    );
    assert_eq!(
        since(Writer::Author),
        [(untouched, true, vec!["three.".to_string()])]
    );
    assert_eq!(
        author.threads_since(&author.version(), Writer::Reviewer),
        Ok(vec![])
    );
    let unknown: crate::Version = "9@9".parse().unwrap();
    assert!(author.threads_since(&unknown, Writer::Reviewer).is_err());
}

#[test]
fn a_thread_on_removed_text_has_an_empty_range() {
    let mut replica = written("one two three\n");
    replica
        .editor(Writer::Reviewer)
        .comment(4, 7, "why two?")
        .unwrap();
    replica.editor(Writer::Author).splice(3, 5, "").unwrap();
    let [thread] = replica.threads().try_into().unwrap();
    assert_eq!(
        (
            replica.text().as_str(),
            thread.anchor.start,
            thread.anchor.end
        ),
        ("onethree\n", 3, 3)
    );
}

#[test]
fn a_failed_edit_of_the_threads_changes_nothing() {
    let mut replica = written("one");
    let id = replica
        .editor(Writer::Reviewer)
        .comment(0, 3, "why")
        .unwrap();
    let other = written("other text")
        .editor(Writer::Reviewer)
        .comment(6, 10, "x")
        .unwrap();
    let version = replica.version();
    let mut editor = replica.editor(Writer::Reviewer);
    assert_eq!(editor.comment(1, 1, "x"), Err(ThreadError::EmptyRange));
    assert_eq!(
        editor.comment(1, 4, "x"),
        Err(ThreadError::RangeAfterText { len: 3 })
    );
    assert_eq!(editor.comment(0, 1, " \n"), Err(ThreadError::EmptyComment));
    assert_eq!(editor.reply(id, "", None), Err(ThreadError::EmptyComment));
    assert_eq!(
        editor.reply(other, "x", None),
        Err(ThreadError::UnknownThread)
    );
    assert_eq!(
        editor.reply(other, "", Some(true)),
        Err(ThreadError::UnknownThread)
    );
    assert_eq!(editor.reply(id, "", Some(false)), Ok(()));
    assert_eq!(replica.version(), version);
}
