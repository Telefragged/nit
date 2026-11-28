import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { Comment, Writer } from "../api/types";
import { cn } from "../lib/utils";
import { timeAgo } from "../lib/time";
import CommentEditor from "./CommentEditor";
import Markdown from "./Markdown";
import { Button } from "./ui/button";

const WRITER = { author: "Author", reviewer: "Reviewer" };

/** The party that wrote a comment or a version. */
export function Byline({ writer }: { writer: Writer }) {
  return <span className={`byline byline-${writer}`}>{WRITER[writer]}</span>;
}

/** One comment of a thread, read-only. `lead` and `tail` are the controls
 * that a thread shows before and after the byline of its first comment.
 * `time` replaces the plain time of the comment. */
export function CommentView({
  comment,
  lead,
  tail,
  time,
}: {
  comment: Comment;
  lead?: ReactNode;
  tail?: ReactNode;
  time?: ReactNode;
}) {
  return (
    <div className="comment">
      <div className="comment-head">
        {lead}
        <Byline writer={comment.writer} />
        {time ?? (
          <span className="comment-time" title={comment.created_at}>
            {timeAgo(comment.created_at)}
          </span>
        )}
        {tail}
      </div>
      <div className="comment-body">
        <Markdown text={comment.body} />
      </div>
    </div>
  );
}

function ThreadState({
  resolved,
  pending,
}: {
  resolved: boolean;
  pending?: string;
}) {
  const state = resolved ? "Resolved" : "Open";
  return (
    <span
      className={pending ? "status draft-label" : "status"}
      title={pending && `${state} ${pending}`}
    >
      {resolved ? (
        <Check size={14} aria-hidden />
      ) : (
        <span className="dot dot-amber" />
      )}
      {pending ? "Draft" : state}
    </span>
  );
}

/**
 * A thread of any kind: its comments, its state, and the reply, resolve
 * and reopen actions. The threads of changes and the threads of documents
 * both render with this component, so they look and act the same.
 *
 * Resolve is one press: it saves an empty comment with the resolved state.
 * Reply and reopen open the editor, with the resolve checkbox set.
 * `onSave` saves a comment, a new state, or both, and the editor closes
 * when it resolves.
 *
 * A thread shows in full or as one row, and `startsAsOneRow` selects the
 * first form. Both forms have the same head: the toggle at its left and
 * the state at its right.
 *
 * `pending` marks `resolved` as a state that is not yet in effect: it is
 * when the state takes effect. `time` renders the time of a comment.
 * `tail` are controls before the state. `children` follow the comments.
 * `actions` are buttons before Reply. `saveLabel` is the label of the
 * save button of the editor.
 *
 * With `replyOpen`, the editor for a reply is always open, below the
 * comments. It does not take the focus, and it has no Cancel button:
 * Escape calls `onCancel`. `onDirtyChange` reports whether the editor
 * has text that a close would lose.
 */
export default function ThreadView({
  comments,
  resolved,
  pending,
  className,
  id,
  startsAsOneRow,
  time,
  tail,
  children,
  actions,
  saveLabel,
  replyOpen = false,
  onCancel,
  onDirtyChange,
  onSave,
}: {
  comments: readonly Comment[];
  resolved: boolean;
  pending?: string;
  className?: string;
  id: number | string;
  startsAsOneRow: boolean;
  time?: (comment: Comment) => ReactNode;
  tail?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  saveLabel?: string;
  replyOpen?: boolean;
  onCancel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSave: (body: string, resolved: boolean | undefined) => Promise<void> | void;
}) {
  const [opened, setEditor] = useState<"reply" | "reopen" | null>(null);
  const [saves, setSaves] = useState(0);
  const editor = opened ?? (replyOpen ? "reply" : null);
  const [saving, setSaving] = useState(false);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const collapsed = toggled ?? startsAsOneRow;
  const classes = cn("thread", className);
  const state = <ThreadState resolved={resolved} pending={pending} />;
  const save = (body: string, state: boolean | undefined) => {
    setSaving(true);
    Promise.resolve(onSave(body, state))
      .then(() => {
        setEditor(null);
        setSaves((count) => count + 1);
      })
      .catch(() => undefined)
      .finally(() => {
        setSaving(false);
      });
  };

  const toggle = (
    <Button
      variant="ghost"
      size="icon"
      aria-label={collapsed ? "Expand thread" : "Collapse thread"}
      aria-expanded={!collapsed}
      onClick={() => {
        setToggled(!collapsed);
      }}
    >
      {collapsed ? (
        <ChevronRight size={14} aria-hidden />
      ) : (
        <ChevronDown size={14} aria-hidden />
      )}
    </Button>
  );

  if (collapsed) {
    const count = comments.length;
    return (
      <div className={`${classes} thread-collapsed`} data-thread={id}>
        <div className="comment">
          <div className="comment-head">
            {toggle}
            <span className="thread-preview">
              {comments[0]?.body.trim().split("\n")[0]}
            </span>
            <span className="thread-count">
              {count} comment{count === 1 ? "" : "s"}
            </span>
            <span className="thread-tail">{state}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={classes} data-thread={id}>
      {comments.map((comment, i) => (
        <CommentView
          key={i}
          comment={comment}
          time={time?.(comment)}
          lead={i === 0 ? toggle : undefined}
          tail={
            i === 0 ? (
              <span className="thread-tail">
                {tail}
                {state}
              </span>
            ) : undefined
          }
        />
      ))}
      {children}
      {editor ? (
        <CommentEditor
          key={saves}
          takesFocus={!replyOpen}
          cancelButton={!replyOpen}
          onDirtyChange={onDirtyChange}
          placeholder={editor === "reply" ? "Reply…" : "Comment (optional)…"}
          initialResolved={editor === "reply" && resolved}
          resolvedFrom={resolved}
          saving={saving}
          saveLabel={saveLabel}
          onSave={save}
          onCancel={() => {
            setEditor(null);
            onCancel?.();
          }}
        />
      ) : null}
      {editor === null ? (
        <div className="thread-actions">
          {actions}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setEditor("reply");
            }}
          >
            Reply
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (resolved) setEditor("reopen");
              else save("", true);
            }}
            disabled={saving}
          >
            {resolved ? "Reopen" : "Resolve"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
