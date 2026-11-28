import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { createDraft, deleteDraft, updateDraft } from "../api/client";
import type { Draft, Comment } from "../api/types";
import type { AnchorKind, UiThread } from "../lib/comments";
import {
  anchorKind,
  anchorRevision,
  draftResolved,
  pendingResolved,
  rangeSince,
} from "../lib/comments";
import { linksThread } from "../lib/diffLink";
import { timeAgo } from "../lib/time";
import { baseVersion } from "../lib/version";
import { REVEAL, useReview } from "../lib/reviewContext";
import CommentEditor from "./CommentEditor";
import Markdown from "./Markdown";
import ThreadView, { Byline, CommentView } from "./ThreadView";
import { Button } from "./ui/button";

/** When a comment was written. In a published thread it links to the
 * thread, and following that link scrolls the page to it. */
function CommentTime({ at, thread }: { at: string; thread: number | null }) {
  const { linkHref } = useReview();
  if (thread === null)
    return <span className="comment-time">{timeAgo(at)}</span>;
  return (
    <Link className="comment-time" to={linkHref({ thread })} state={REVEAL}>
      {timeAgo(at)}
    </Link>
  );
}

/** A published comment of a change. Its time links to its thread. */
export function PublishedComment({
  comment,
  thread,
}: {
  comment: Comment;
  thread: number | null;
}) {
  return (
    <CommentView
      comment={comment}
      time={<CommentTime at={comment.created_at} thread={thread} />}
    />
  );
}

/** A pending draft: editable (Edit/Delete), with the Draft label. An
 * empty-body reply draft carries a resolution only — render the intent. */
function DraftComment({
  draft,
  changeNumber,
  thread,
}: {
  draft: Draft;
  changeNumber: number;
  thread: number | null;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["drafts", changeNumber] });

  const update = useMutation({
    mutationFn: (vars: { body: string; resolved?: boolean }) =>
      updateDraft(draft.id, vars),
    onSuccess: () => {
      setEditing(false);
      void invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteDraft(draft.id),
    onSuccess: invalidate,
  });

  const resolutionOnly = draft.comment.body.trim().length === 0;

  return (
    <div className="comment comment-draft">
      <div className="comment-head">
        <Byline writer="reviewer" />
        <span className="draft-label">Draft</span>
        <CommentTime at={draft.created_at} thread={thread} />
        {!editing ? (
          <span className="comment-tools">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setEditing(true);
              }}
            >
              Edit
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-del hover:text-del"
              onClick={() => {
                remove.mutate();
              }}
              disabled={remove.isPending}
            >
              Delete
            </Button>
          </span>
        ) : null}
      </div>
      {editing ? (
        <CommentEditor
          initial={draft.comment.body}
          initialResolved={draftResolved(draft)}
          needsBody={"anchor" in draft.comment}
          saving={update.isPending}
          onSave={(body, resolved) => {
            update.mutate({ body, resolved });
          }}
          onCancel={() => {
            setEditing(false);
          }}
        />
      ) : resolutionOnly ? (
        <div className="comment-body comment-resolution-only">
          {draft.comment.resolved
            ? "Resolving this thread"
            : "Reopening this thread"}
        </div>
      ) : (
        <div className="comment-body">
          <Markdown text={draft.comment.body} />
        </div>
      )}
    </div>
  );
}

const LOST: Partial<Record<AnchorKind, string>> = {
  line: "line rewritten",
  rendered: "file changed",
};

/**
 * A thread of a change: `ThreadView` with the drafts of the reviewer.
 *
 * A reply, a resolution and a reopening are drafts, which the review
 * publishes, so the thread shows the drafted state as pending. A
 * draft-only thread (`id === null`) is only its editable draft: it has no
 * published comments and no actions.
 *
 * A published thread starts as one row when it is resolved, the URL of
 * the page does not link to it, and it has no draft with text.
 */
export default function CommentThread({ thread }: { thread: UiThread }) {
  const queryClient = useQueryClient();
  const { changeNumber, selected, against, latestRevision, showRange, link } =
    useReview();

  const drafts = thread.drafts.map((d) => (
    <DraftComment
      key={d.id}
      draft={d}
      changeNumber={changeNumber}
      thread={thread.id}
    />
  ));
  const threadId = thread.id;
  if (threadId === null)
    return <div className="thread thread-draft">{drafts}</div>;

  const resolved = pendingResolved(thread);
  const linked = linksThread(link, threadId);
  const since = rangeSince(thread.anchor, selected, against, latestRevision);
  const revision = anchorRevision(thread.anchor);
  // A ported line thread whose lines the amend rewrote is shown on its file.
  const kind = anchorKind(thread.anchor);
  const lost =
    thread.ported && anchorKind(thread.ported) !== kind
      ? LOST[kind]
      : undefined;

  return (
    <ThreadView
      comments={thread.comments}
      resolved={resolved}
      pending={
        resolved === thread.resolved ? undefined : "once you submit the review"
      }
      className={linked ? "thread-linked" : undefined}
      id={threadId}
      startsAsOneRow={
        resolved &&
        !linked &&
        thread.drafts.every((d) => d.comment.body.trim().length === 0)
      }
      time={(comment) => (
        <CommentTime at={comment.created_at} thread={threadId} />
      )}
      tail={
        thread.ported ? (
          <Button
            variant="ghost"
            size="sm"
            className="italic"
            title="Show the revision this thread was written on"
            onClick={() => {
              showRange({
                against: baseVersion(revision),
                selected: revision,
              });
            }}
          >
            ported from r{revision}
            {lost ? `, ${lost}` : ""}
          </Button>
        ) : null
      }
      actions={
        since ? (
          <Button
            variant="ghost"
            size="sm"
            title="Show what the author changed after this comment"
            onClick={() => {
              showRange(since);
            }}
          >
            Diff against latest
          </Button>
        ) : null
      }
      onSave={async (body, state) => {
        await createDraft(changeNumber, {
          reply: {
            thread_id: threadId,
            body,
            ...(state !== undefined ? { resolved: state } : {}),
          },
        });
        await queryClient.invalidateQueries({
          queryKey: ["drafts", changeNumber],
        });
      }}
    >
      {drafts}
    </ThreadView>
  );
}
