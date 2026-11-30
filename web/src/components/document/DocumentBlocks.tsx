import { Pencil, Trash2 } from "lucide-react";
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Reference, ThreadId } from "../../api/document.gen";
import type { CommentRange } from "../../api/types";
import { confirmDiscard } from "../../lib/confirmDiscard";
import {
  type Block,
  blockAt,
  outside,
  parseBlocks,
  type RangeMark,
} from "../../lib/document";
import { blockSource, withBlock, withoutBlock } from "../../lib/documentText";
import { selectedSource } from "../../lib/selection";
import { useShortcut } from "../../lib/shortcutKey";
import { usePublishedChange } from "../../lib/useChangeStream";
import type { DocumentThread } from "../../lib/useDocument";
import DocBlock from "../diff/DocBlock";
import FloatingComment from "../FloatingComment";
import TextEditor from "../TextEditor";
import ThreadView from "../ThreadView";
import { Button } from "../ui/button";
import ChangeCard from "./ChangeCard";
import FileReference from "./FileReference";
import UploadReference from "./UploadReference";

/** What the blocks of a page share: the open editor, and the edits of the
 * reviewer. A block is identified by its first line in the text. */
export interface DocumentActions {
  /** The edits of the text. Absent for a text that cannot change, such
   * as the text at an older version: the blocks then have no controls. */
  text?: {
    /** The block whose editor is open, or null. */
    editing: number | null;
    /** Opens the editor of a block. Null closes the open editor. */
    onEdit: (block: number | null) => void;
    /** Changes the text of the document to `change` of it. */
    edit: (change: (text: string) => string) => void;
  };
  /** Starts a thread with the comment `body` on a range of the source.
   * Returns its id. */
  comment: (range: CommentRange, body: string) => ThreadId | undefined;
  /** Adds the comment `body` to a thread, marks it as resolved or as
   * open again, or both. */
  reply: (thread: ThreadId, body: string, resolved?: boolean) => void;
}

function ReferenceView({
  id,
  reference,
}: {
  id: number;
  reference: Reference;
}) {
  const change = usePublishedChange(
    "change" in reference ? reference.change : null,
  );
  if (reference.type === "upload")
    return <UploadReference upload={reference} />;
  if (reference.type === "change")
    return (
      <ChangeCard
        number={reference.change}
        revision={change?.revisions.at(-1)}
      />
    );
  if (change === undefined)
    return <div className="skeleton" aria-busy style={{ height: 120 }} />;
  return <FileReference change={change} reference={reference} block={id} />;
}

function BlockTools({
  disabled,
  onEdit,
  onDelete,
}: {
  disabled: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="block-tools">
      <Button
        variant="ghost"
        size="icon"
        aria-label="Edit block"
        title="Edit block"
        disabled={disabled}
        onClick={onEdit}
      >
        <Pencil size={14} aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="hover:text-del"
        aria-label="Delete block"
        title="Delete block"
        disabled={disabled}
        onClick={() => {
          if (window.confirm("Delete this block?")) onDelete();
        }}
      >
        <Trash2 size={14} aria-hidden />
      </Button>
    </div>
  );
}

/** One block of a document. A block that is a reference renders the part
 * of the change that it shows, or its upload. Every other block renders
 * as Markdown. `references` contains the references of the text of the
 * block, by line (`referencesByLine`). `id` identifies the block on the
 * page. `change` is the class suffix of a block that a diff adds or
 * removes. `marks` are ranges of the source to mark in the text, and
 * `marked` is the range that the open comment is on. `children` are the
 * controls of the block. */
export function DocumentBlock({
  block,
  references,
  id,
  change = "",
  marks,
  marked,
  children,
}: {
  block: Block;
  references: ReadonlyMap<number, Reference>;
  id: number;
  change?: string;
  marks?: readonly RangeMark[];
  marked?: CommentRange;
  children?: ReactNode;
}) {
  const reference = references.get(block.lines[0] - 1);
  return (
    <div
      className={`document-block${reference ? "" : " rendered-markdown"}${change}`}
    >
      {children}
      {reference ? (
        <ReferenceView id={id} reference={reference} />
      ) : (
        <DocBlock block={block} side="new" marks={marks} marked={marked} />
      )}
    </div>
  );
}

type FloatingTarget = { range: CommentRange } | { thread: ThreadId };

/** The blocks of the Markdown `text` of a document, in order, each with
 * its controls. `references` contains the references of the text, by
 * line (`referencesByLine`). The open editor contains the source of its
 * block.
 *
 * The text of each open thread of `threads` has an underline. A press in
 * that text opens the thread: the text is marked, and the thread floats
 * below it with an editor for a reply. The `c` key opens an editor for a
 * comment on the selected text in the same place, and the thread that
 * the comment starts stays open. A press outside the floating panel
 * closes it, after a confirmation when its editor has text. A resolved
 * thread has no mark. An open thread whose text is gone shows below the
 * block that contains its place.
 *
 * The React key of a block is its source with the count of the equal
 * blocks above it. An edit above a block therefore keeps the state of
 * the block: a collapsed file, or an open draft. */
export default function DocumentBlocks({
  text,
  references,
  threads,
  actions,
}: {
  text: string;
  references: ReadonlyMap<number, Reference>;
  threads: readonly DocumentThread[];
  actions: DocumentActions;
}) {
  const edits = actions.text;
  const [floating, setFloating] = useState<{
    target: FloatingTarget;
    leaving: boolean;
  } | null>(null);
  const open = floating && !floating.leaving ? floating.target : null;
  const unsaved = useRef(false);
  const setUnsaved = useCallback((dirty: boolean) => {
    unsaved.current = dirty;
  }, []);
  const show = useCallback((next: FloatingTarget | null) => {
    if (!confirmDiscard(unsaved.current)) return false;
    setFloating((shown) =>
      next
        ? { target: next, leaving: false }
        : shown && { ...shown, leaving: true },
    );
    return true;
  }, []);
  const openThread = open && "thread" in open ? open.thread : null;
  const press = useCallback(
    ({ target }: MouseEvent) => {
      const id =
        document.getSelection()?.isCollapsed === false ||
        !(target instanceof Element)
          ? null
          : (target
              .closest("[data-thread-mark]")
              ?.getAttribute("data-thread-mark") ?? null);
      if (id === null ? open !== null : id !== openThread)
        show(id === null ? null : { thread: id });
    },
    [open, openThread, show],
  );
  useEffect(() => {
    if (floating) return;
    document.addEventListener("click", press);
    return () => {
      document.removeEventListener("click", press);
    };
  }, [floating, press]);
  const blocks = useMemo(() => {
    const lines = text.split("\n");
    const seen = new Map<string, number>();
    return parseBlocks(text).map((block) => {
      const source = blockSource(lines, block.lines);
      const above = seen.get(source) ?? 0;
      seen.set(source, above + 1);
      return { block, source, key: `${above}:${source}` };
    });
  }, [text]);
  const { marks, withoutText } = useMemo(() => {
    const marks: RangeMark[] = [];
    const withoutText = new Map<Block, DocumentThread[]>();
    const all = blocks.map(({ block }) => block);
    for (const thread of threads) {
      if (thread.resolved) continue;
      if ("range" in thread.anchor) {
        marks.push({ range: thread.anchor.range, thread: thread.id });
        continue;
      }
      const block = blockAt(all, thread.anchor.line);
      if (block)
        withoutText.set(block, [...(withoutText.get(block) ?? []), thread]);
    }
    return { marks, withoutText };
  }, [blocks, threads]);
  useShortcut(
    "c",
    (edits?.editing ?? null) === null,
    useCallback(() => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0)
        return;
      const range = selectedSource(selection.getRangeAt(0));
      if (range && show({ range })) selection.removeAllRanges();
    }, [show]),
  );
  const close = () => {
    show(null);
  };
  const target = floating?.target;
  const thread = threads.find(
    (thread) =>
      target &&
      "thread" in target &&
      thread.id === target.thread &&
      !thread.resolved,
  );
  const threadView = (thread: DocumentThread, floating: boolean) => (
    <ThreadView
      key={thread.id}
      id={thread.id}
      comments={thread.comments}
      resolved={thread.resolved}
      startsAsOneRow={false}
      saveLabel="Comment"
      onSave={(body, resolved) => {
        actions.reply(thread.id, body, resolved);
      }}
      {...(floating && {
        replyOpen: true,
        onDirtyChange: setUnsaved,
        onCancel: close,
      })}
    />
  );
  const marked =
    open && "range" in open
      ? open.range
      : open && thread && "range" in thread.anchor
        ? thread.anchor.range
        : undefined;
  const float = floating ? (
    <FloatingComment
      key="floating"
      leaving={floating.leaving}
      onLeft={() => {
        setFloating(null);
      }}
      onPressOutside={press}
    >
      {target && "range" in target ? (
        <TextEditor
          placeholder="Leave a comment…"
          saveLabel="Comment"
          what="comment"
          cancelButton={false}
          onDirtyChange={setUnsaved}
          onSave={(body) => {
            const thread = actions.comment(target.range, body);
            unsaved.current = false;
            setFloating(
              thread === undefined
                ? null
                : { target: { thread }, leaving: false },
            );
          }}
          onCancel={close}
        />
      ) : thread ? (
        threadView(thread, true)
      ) : null}
    </FloatingComment>
  ) : null;
  const shown = blocks.map(({ block, source, key }) => {
    const id = block.lines[0];
    const threads = withoutText.get(block) ?? [];
    const below =
      threads.length > 0 ? (
        <div className="document-threads">
          {threads.map((thread) => threadView(thread, false))}
        </div>
      ) : null;
    const tools =
      block.fromSource && edits ? (
        <BlockTools
          disabled={edits.editing !== null}
          onEdit={() => {
            edits.onEdit(id);
          }}
          onDelete={() => {
            edits.edit((text) => withoutBlock(text, block.lines));
          }}
        />
      ) : null;
    if (edits?.editing !== id)
      return (
        <Fragment key={key}>
          <DocumentBlock
            block={block}
            references={references}
            id={id}
            marks={marks}
            marked={
              marked && !outside(block, marked.start_line, marked.end_line)
                ? marked
                : undefined
            }
          >
            {tools}
          </DocumentBlock>
          {below}
        </Fragment>
      );
    return (
      <div className="document-block" key={key}>
        {tools}
        <TextEditor
          initial={source}
          placeholder="Markdown…"
          saveLabel="Save"
          what="text"
          onSave={(source) => {
            edits.edit((text) => withBlock(text, block.lines, source));
            edits.onEdit(null);
          }}
          onCancel={() => {
            edits.onEdit(null);
          }}
        />
      </div>
    );
  });
  return [float, ...shown];
}
