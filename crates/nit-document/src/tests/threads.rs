use proptest::prelude::*;
use proptest::sample::Index;

use crate::tests::{anchor, anchor_at, fork, sync, written};
use crate::{Document, TextPosition, TextRange, ThreadAnchor, ThreadError, ThreadId, Writer};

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
    match step {
        Step::Comment {
            at,
            len: count,
            body,
        } if len > 0 => {
            let start = at.index(len);
            let on = anchor(replica, start, start + 1 + count.index(len - start));
            replica.editor(writer).comment(&on, body).unwrap();
        }
        Step::Reply { thread, body } if !threads.is_empty() => {
            let id = threads[thread.index(threads.len())].id;
            replica.editor(writer).reply(id, body, None).unwrap();
        }
        Step::Resolve { thread, resolved } if !threads.is_empty() => {
            let id = threads[thread.index(threads.len())].id;
            replica
                .editor(writer)
                .reply(id, "", Some(*resolved))
                .unwrap();
        }
        Step::Splice { at, delete, insert } => {
            let at = at.index(len + 1);
            replica
                .editor(writer)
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
        let text = a.text();
        let placed = a.open_threads_at(&a.version()).unwrap();
        let open = a.threads().iter().filter(|thread| !thread.resolved).count();
        prop_assert_eq!(placed.len(), open);
        for thread in placed {
            let (start, end) = thread.anchor.offsets_in(&text).unwrap();
            prop_assert!(start <= end);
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
        let on = anchor(&replicas[0], start, start + 3);
        let id = replicas[0].editor(Writer::Reviewer).comment(&on, "why").unwrap();
        let mut author = replicas[1].editor(Writer::Author);
        author.splice(start + 3, tail.chars().count(), &new_tail).unwrap();
        author.splice(0, start, &new_head).unwrap();
        let [a, b] = &mut replicas;
        sync(a, b);
        sync(b, a);
        let thread = a.open_threads_at(&a.version()).unwrap().into_iter().find(|thread| thread.id == id).unwrap();
        let (start, end) = thread.anchor.offsets_in(&a.text()).unwrap();
        let text: String = a.text().chars().skip(start).take(end - start).collect();
        prop_assert_eq!(text, "XYZ");
        let [stored] = a.threads().try_into().unwrap();
        prop_assert_eq!(stored.anchor, on);
    }
}

#[test]
fn a_thread_has_the_writer_and_the_time_of_each_comment() {
    let mut author = Document::new().with_peer(1);
    author
        .editor(Writer::Author)
        .splice(0, 0, "one two three\n")
        .unwrap();
    let on = anchor(&author, 4, 7);
    let id = author
        .editor(Writer::Author)
        .comment(&on, "why two?")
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
        (thread.id, &thread.anchor, thread.resolved),
        (id, &on, true)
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
    let two = anchor_at(&replica, &old, 4, 7);
    let on_two = replica
        .editor(Writer::Reviewer)
        .comment(&two, "why was two here?")
        .unwrap();
    let zero = anchor(&replica, 0, 4);
    let on_zero = replica
        .editor(Writer::Reviewer)
        .comment(&zero, "why zero?")
        .unwrap();

    let placed = |version: &crate::Version| -> Vec<(ThreadId, (usize, usize))> {
        let text = replica.text_at(version).unwrap();
        replica
            .open_threads_at(version)
            .unwrap()
            .into_iter()
            .map(|thread| (thread.id, thread.anchor.offsets_in(&text).unwrap()))
            .collect()
    };
    assert_eq!(replica.text(), "zero one three\n");
    let anchors: Vec<ThreadAnchor> = replica.threads().into_iter().map(|t| t.anchor).collect();
    assert_eq!(anchors, [two, zero]);
    let now = replica.version();
    assert_eq!(placed(&now), [(on_zero, (0, 4)), (on_two, (9, 9))]);
    assert_eq!(placed(&old), [(on_two, (4, 7))]);

    let unknown: crate::Version = "9@9".parse().unwrap();
    assert!(replica.open_threads_at(&unknown).is_err());
    let on_unknown = ThreadAnchor {
        version: unknown,
        range: TextRange::of("x", 0, 1),
    };
    assert_eq!(
        replica.editor(Writer::Reviewer).comment(&on_unknown, "x"),
        Err(ThreadError::UnknownVersion)
    );
}

#[test]
fn threads_since_has_the_comments_and_states_of_writers_after_a_version() {
    let mut author = written("one two three\n");
    let mut comment = |start, end, body| {
        let on = anchor(&author, start, end);
        author.editor(Writer::Author).comment(&on, body).unwrap()
    };
    let answered = comment(0, 3, "one?");
    let resolved = comment(4, 7, "two?");
    let untouched = comment(8, 13, "three?");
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
    let on_e = anchor(&reviewer, 12, 13);
    let started = reviewer
        .editor(Writer::Reviewer)
        .comment(&on_e, "why e?")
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
    let two = anchor(&replica, 4, 7);
    replica
        .editor(Writer::Reviewer)
        .comment(&two, "why two?")
        .unwrap();
    replica.editor(Writer::Author).splice(3, 5, "").unwrap();
    let [thread] = replica
        .open_threads_at(&replica.version())
        .unwrap()
        .try_into()
        .unwrap();
    assert_eq!(
        (
            replica.text().as_str(),
            thread.anchor.offsets_in(&replica.text()).unwrap()
        ),
        ("onethree\n", (3, 3))
    );
    let [stored] = replica.threads().try_into().unwrap();
    assert_eq!(stored.anchor, two);
}

#[test]
fn open_threads_at_has_a_thread_until_a_writer_resolves_it() {
    let mut replica = written("one two three\n");
    let two = anchor(&replica, 4, 7);
    let id = replica
        .editor(Writer::Reviewer)
        .comment(&two, "why two?")
        .unwrap();
    let before = replica.version();
    let open = |replica: &Document, version: &crate::Version| -> Vec<ThreadId> {
        let threads = replica.open_threads_at(version).unwrap();
        threads.into_iter().map(|thread| thread.id).collect()
    };
    assert_eq!(open(&replica, &before), [id]);

    let mut resolve = |resolved| {
        let mut author = replica.editor(Writer::Author);
        author.reply(id, "", Some(resolved)).unwrap();
        (open(&replica, &replica.version()), open(&replica, &before))
    };
    assert_eq!(resolve(true), (vec![], vec![]));
    assert_eq!(resolve(false), (vec![id], vec![id]));
}

#[test]
fn a_failed_edit_of_the_threads_changes_nothing() {
    let mut replica = written("one");
    let on = |start, end| anchor(&replica, start, end);
    let (all, empty, first) = (on(0, 3), on(1, 1), on(0, 1));
    let after = ThreadAnchor {
        version: replica.version(),
        range: TextRange {
            start: TextPosition {
                line: 0,
                character: 1,
            },
            end: TextPosition {
                line: 0,
                character: 4,
            },
        },
    };
    let id = replica
        .editor(Writer::Reviewer)
        .comment(&all, "why")
        .unwrap();
    let mut other = written("other text");
    let on_other = anchor(&other, 6, 10);
    let other = other
        .editor(Writer::Reviewer)
        .comment(&on_other, "x")
        .unwrap();
    let version = replica.version();
    let mut editor = replica.editor(Writer::Reviewer);
    assert_eq!(editor.comment(&empty, "x"), Err(ThreadError::EmptyRange));
    assert_eq!(
        editor.comment(&after, "x"),
        Err(ThreadError::RangeOutsideText)
    );
    assert_eq!(
        editor.comment(&first, " \n"),
        Err(ThreadError::EmptyComment)
    );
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

#[test]
fn a_thread_of_nit_0_4_0_is_on_the_text_before_it() {
    let mut replica = written("one two three\n");
    let before = replica.version();
    replica.comment_0_4_0(4, 7, "why two?");
    replica
        .editor(Writer::Author)
        .splice(0, 0, "zero ")
        .unwrap();
    let [thread] = replica.threads().try_into().unwrap();
    assert_eq!(thread.anchor, anchor_at(&replica, &before, 4, 7));
    let [placed] = replica
        .open_threads_at(&replica.version())
        .unwrap()
        .try_into()
        .unwrap();
    assert_eq!(placed.anchor.offsets_in(&replica.text()).unwrap(), (9, 12));
}
