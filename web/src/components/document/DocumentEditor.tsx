import type { Node } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  EditorContent,
  NodeViewWrapper,
  type ReactNodeViewProps,
  ReactNodeViewRenderer,
  useEditor,
  useEditorState,
} from "@tiptap/react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Reference, ThreadId } from "../../api/document.gen";
import type { CommentRange } from "../../api/types";
import { confirmDiscard } from "../../lib/confirmDiscard";
import { outside, parseBlocks, type RangeMark } from "../../lib/document";
import {
  blockLines,
  documentText,
  extensions,
  rangeSpans,
  reconciled,
  SourceBlock,
  sourceRange,
} from "../../lib/editorMarkdown";
import { tokens } from "../../lib/highlight";
import { referencesByLine } from "../../lib/reference";
import { elementOf, selectedSource } from "../../lib/selection";
import { useShortcut } from "../../lib/shortcutKey";
import type { DocumentThread } from "../../lib/useDocument";
import FloatingComment from "../FloatingComment";
import TextEditor from "../TextEditor";
import ThreadView from "../ThreadView";
import DocumentBlock from "./DocumentBlock";
import SelectionToolbar from "../SelectionToolbar";

interface Shown {
  firstLineByBlock: ReadonlyMap<Node, number>;
  marks: readonly RangeMark[];
  openCommentRange: CommentRange | undefined;
}

const ShownContext = createContext<Shown>({
  firstLineByBlock: new Map(),
  marks: [],
  openCommentRange: undefined,
});

function SourceBlocks({
  source,
  line,
  marks,
  marked,
}: {
  source: string;
  line: number;
  marks: readonly RangeMark[];
  marked: CommentRange | undefined;
}) {
  const references = useMemo(() => {
    const reference = referencesByLine(source).get(0);
    return new Map<number, Reference>(reference ? [[line - 1, reference]] : []);
  }, [source, line]);
  const blocks = useMemo(
    () => parseBlocks("\n".repeat(line - 1) + source),
    [line, source],
  );
  return blocks.map((block, i) => (
    <DocumentBlock
      key={i}
      block={block}
      references={references}
      id={block.lines[0]}
      marks={marks}
      marked={
        marked && !outside(block, marked.start_line, marked.end_line)
          ? marked
          : undefined
      }
    />
  ));
}

const SourceBody = memo(SourceBlocks);

function SourceBlockView({ node }: ReactNodeViewProps) {
  const { firstLineByBlock, marks, openCommentRange } =
    useContext(ShownContext);
  return (
    <NodeViewWrapper contentEditable={false} tabIndex={-1}>
      <SourceBody
        source={String(node.attrs.source)}
        line={firstLineByBlock.get(node) ?? 1}
        marks={marks}
        marked={openCommentRange}
      />
    </NodeViewWrapper>
  );
}

const pageHandlesAllButDragAndDrop = ({ event }: { event: Event }) =>
  !event.type.startsWith("drag") && event.type !== "drop";

const editorExtensions = [
  ...extensions,
  SourceBlock.extend({
    addNodeView: () =>
      ReactNodeViewRenderer(SourceBlockView, {
        stopEvent: pageHandlesAllButDragAndDrop,
      }),
  }),
];

const codeTokens = new WeakMap<Node, ReturnType<typeof tokens>>();

function decorations(
  doc: Node,
  marks: readonly RangeMark[],
  marked: CommentRange | undefined,
) {
  const all: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    let found = codeTokens.get(node);
    if (!found) {
      found = tokens(node.textContent, node.attrs.language as string | null);
      codeTokens.set(node, found);
    }
    for (const { from, to, className } of found)
      all.push(
        Decoration.inline(pos + 1 + from, pos + 1 + to, { class: className }),
      );
    return false;
  });
  for (const { range, thread } of marks)
    for (const { from, to } of rangeSpans(doc, range))
      all.push(
        Decoration.inline(from, to, {
          class: "thread-mark",
          "data-thread-mark": thread ?? "",
        }),
      );
  for (const { from, to } of marked ? rangeSpans(doc, marked) : [])
    all.push(Decoration.inline(from, to, { class: "comment-range-active" }));
  return DecorationSet.create(doc, all);
}

type FloatingTarget = { range: CommentRange } | { thread: ThreadId };

/** The Markdown `text` of a document as rich text. `references` contains
 * the references of the text, by line (`referencesByLine`). A reference
 * renders the part of the change that it shows, or its upload. A block
 * that has no rich text form, such as a table, renders as Markdown. The
 * caret passes both as one unit.
 *
 * With `onEdit`, reviewers edit the text in place, and `onEdit` receives
 * the Markdown after each edit. The browser checks the spelling from the
 * first edit on. When `text` changes, only the blocks
 * whose source differs change, so the caret stays in its block. A pasted
 * address of a reference goes in as that reference. With `onUpload`, a
 * dropped or pasted file uploads, and the reference that `onUpload`
 * resolves to, as Markdown, goes in.
 *
 * The text of each open thread of `threads` has an underline. A press in
 * that text, or the caret in it, opens the thread: the text is marked,
 * and the thread floats below it with an editor for a reply. Ctrl+Alt+M
 * opens an editor for a comment on the selected text in the same place,
 * and so does the `c` key outside editable text. `onComment` starts the
 * thread, which stays open. A press outside the floating panel closes
 * it, after a confirmation when its editor has text. A resolved thread
 * has no mark. The open threads whose text is gone show below the
 * text. */
export default function DocumentEditor({
  text,
  references,
  threads,
  onComment,
  onReply,
  onEdit,
  onUpload,
}: {
  text: string;
  references: ReadonlyMap<number, Reference>;
  threads: readonly DocumentThread[];
  onComment: (range: CommentRange, body: string) => ThreadId | undefined;
  onReply: (thread: ThreadId, body: string, resolved?: boolean) => void;
  onEdit?: (text: string) => void;
  onUpload?: (file: File) => Promise<string>;
}) {
  const editable = onEdit !== undefined;
  const [edited, setEdited] = useState(false);
  const [floating, setFloating] = useState<{
    target: FloatingTarget;
    leaving: boolean;
  } | null>(null);
  const target = floating?.target;
  const shownThread =
    target && "thread" in target
      ? threads.find(({ id, resolved }) => id === target.thread && !resolved)
      : undefined;
  const open = floating && !floating.leaving ? floating.target : null;
  const openThread = open && "thread" in open ? open.thread : null;
  const marked =
    open && "range" in open
      ? open.range
      : open && shownThread && "range" in shownThread.anchor
        ? shownThread.anchor.range
        : undefined;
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
  const showThread = useCallback(
    (id: ThreadId | null) => {
      if (id === null ? open !== null : id !== openThread)
        show(id === null ? null : { thread: id });
    },
    [open, openThread, show],
  );

  const sourceNode = (source: string) => ({
    type: SourceBlock.name,
    attrs: { source },
  });
  const insertFiles = (files: File[], at?: number) => {
    for (const file of files)
      void onUpload?.(file).then(
        (source) =>
          at === undefined
            ? editor.commands.insertContent(sourceNode(source))
            : editor.commands.insertContentAt(at, sourceNode(source)),
        () => undefined,
      );
  };
  const editor = useEditor({
    extensions: editorExtensions,
    editable,
    editorProps: {
      attributes: {
        class: "rendered-markdown document-editor",
        spellcheck: String(edited),
      },
      handlePaste: (_, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        const pasted = event.clipboardData?.getData("text/plain").trim() ?? "";
        if (files.length > 0) insertFiles(files);
        else if (!pasted.includes("\n") && referencesByLine(pasted).size === 1)
          editor.commands.insertContent(sourceNode(pasted));
        else return false;
        return true;
      },
      handleDrop: (view, event, _, moved) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (moved || files.length === 0) return false;
        event.preventDefault();
        insertFiles(
          files,
          view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos,
        );
        return true;
      },
    },
    onUpdate: ({ editor }) => {
      setEdited(true);
      onEdit?.(documentText(editor.state.doc));
    },
  });
  const doc = useEditorState({
    editor,
    selector: ({ editor }) => editor.state.doc,
    equalityFn: Object.is,
  });
  useLayoutEffect(() => {
    editor.setEditable(editable, false);
  }, [editor, editable]);
  useLayoutEffect(() => {
    const change = reconciled(editor.state, text, references);
    if (change) editor.view.dispatch(change);
  }, [editor, text, references]);

  const commentOnSelection = useCallback(() => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0)
      return;
    const dom = selection.getRangeAt(0);
    const { view } = editor;
    if (!view.dom.contains(dom.commonAncestorContainer)) return;
    const range = elementOf(dom.commonAncestorContainer)?.closest(
      "[data-node-view-wrapper]",
    )
      ? selectedSource(dom)
      : sourceRange(
          view.state.doc,
          view.posAtDOM(dom.startContainer, dom.startOffset),
          view.posAtDOM(dom.endContainer, dom.endOffset),
        );
    if (!range || !show({ range })) return;
    view.dom.blur();
    selection.removeAllRanges();
  }, [editor, show]);
  useShortcut("c", true, commentOnSelection);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        !event.altKey ||
        event.key.toLowerCase() !== "m"
      )
        return;
      event.preventDefault();
      commentOnSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [commentOnSelection]);

  const { marks, detached } = useMemo(() => {
    const marks: RangeMark[] = [];
    const detached: DocumentThread[] = [];
    for (const thread of threads) {
      if (thread.resolved) continue;
      if ("range" in thread.anchor)
        marks.push({ range: thread.anchor.range, thread: thread.id });
      else detached.push(thread);
    }
    return { marks, detached };
  }, [threads]);
  useLayoutEffect(() => {
    const sets = new WeakMap<Node, DecorationSet>();
    editor.view.setProps({
      decorations: ({ doc }) => {
        const set = sets.get(doc) ?? decorations(doc, marks, marked);
        sets.set(doc, set);
        return set;
      },
    });
  }, [editor, marks, marked]);
  useEffect(() => {
    const press = (event: MouseEvent) => {
      const { target } = event;
      const inOwnControls = event
        .composedPath()
        .some(
          (el) =>
            el instanceof Element &&
            el.matches(".floating-panel, .selection-toolbar"),
        );
      if (!(target instanceof Element) || inOwnControls) return;
      const inRichText =
        target.closest(".document-editor") &&
        !target.closest("[data-node-view-wrapper]");
      if (editable && inRichText) return;
      showThread(
        document.getSelection()?.isCollapsed === false
          ? null
          : (target
              .closest("[data-thread-mark]")
              ?.getAttribute("data-thread-mark") ?? null),
      );
    };
    document.addEventListener("click", press);
    return () => {
      document.removeEventListener("click", press);
    };
  }, [editable, showThread]);
  useEffect(() => {
    const onSelection = () => {
      const { empty, head } = editor.state.selection;
      if (!empty) return;
      const at = marks.find(({ range }) =>
        rangeSpans(editor.state.doc, range).some(
          ({ from, to }) => from <= head && head <= to,
        ),
      );
      showThread(at?.thread ?? null);
    };
    editor.on("selectionUpdate", onSelection);
    return () => {
      editor.off("selectionUpdate", onSelection);
    };
  }, [editor, marks, showThread]);

  const close = () => {
    show(null);
  };
  const threadView = (thread: DocumentThread, replying: boolean) => (
    <ThreadView
      key={thread.id}
      id={thread.id}
      comments={thread.comments}
      resolved={thread.resolved}
      startsAsOneRow={false}
      saveLabel="Comment"
      onSave={(body, resolved) => {
        onReply(thread.id, body, resolved);
      }}
      {...(replying && {
        replyOpen: true,
        onDirtyChange: setUnsaved,
        onCancel: close,
      })}
    />
  );
  const markedRects = () => {
    const { view } = editor;
    const inSourceBlocks = view.dom.querySelectorAll(
      "[data-node-view-wrapper] .comment-range-active",
    );
    return [
      ...(marked ? rangeSpans(view.state.doc, marked) : []).map(
        ({ from, to }) => {
          const start = view.coordsAtPos(from);
          const end = view.coordsAtPos(to, -1);
          const left = Math.min(start.left, end.left);
          return new DOMRect(left, start.top, 0, end.bottom - start.top);
        },
      ),
      ...[...inSourceBlocks].map((mark) => mark.getBoundingClientRect()),
    ];
  };
  const firstLineByBlock = useMemo(() => blockLines(doc), [doc]);
  return (
    <ShownContext.Provider
      value={{ firstLineByBlock, marks, openCommentRange: marked }}
    >
      {floating ? (
        <FloatingComment
          rects={markedRects}
          leaving={floating.leaving}
          onLeft={() => {
            setFloating(null);
          }}
        >
          {target && "range" in target ? (
            <TextEditor
              placeholder="Leave a comment…"
              saveLabel="Comment"
              what="comment"
              cancelButton={false}
              onDirtyChange={setUnsaved}
              onSave={(body) => {
                const thread = onComment(target.range, body);
                unsaved.current = false;
                setFloating(
                  thread === undefined
                    ? null
                    : { target: { thread }, leaving: false },
                );
              }}
              onCancel={close}
            />
          ) : shownThread ? (
            threadView(shownThread, true)
          ) : null}
        </FloatingComment>
      ) : null}
      {editable ? (
        <SelectionToolbar editor={editor} onComment={commentOnSelection} />
      ) : null}
      <EditorContent editor={editor} />
      {detached.length > 0 ? (
        <div className="document-threads">
          {detached.map((thread) => threadView(thread, false))}
        </div>
      ) : null}
    </ShownContext.Provider>
  );
}
