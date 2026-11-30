import type { Node } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  type Editor,
  EditorContent,
  NodeViewWrapper,
  type ReactNodeViewProps,
  ReactNodeViewRenderer,
  useEditor,
} from "@tiptap/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { Reference, ThreadId } from "../../api/document.gen";
import type { CommentRange } from "../../api/types";
import { confirmDiscard } from "../../lib/confirmDiscard";
import { outside, parseBlocks, type RangeMark } from "../../lib/document";
import {
  blockLines,
  documentText,
  extensions,
  positionBelow,
  rangeSpans,
  reconciled,
  SourceBlock,
  sourceRange,
} from "../../lib/editorMarkdown";
import { type Token, tokens } from "../../lib/highlight";
import { referencesByLine } from "../../lib/reference";
import { selectedSource } from "../../lib/selection";
import { useShortcut } from "../../lib/shortcutKey";
import type { DocumentThread } from "../../lib/useDocument";
import FloatingComment from "../FloatingComment";
import TextEditor from "../TextEditor";
import ThreadView from "../ThreadView";
import DocumentBlock from "./DocumentBlock";
import SelectionToolbar from "./SelectionToolbar";

interface Shown {
  references: ReadonlyMap<number, Reference>;
  lines: ReadonlyMap<Node, number>;
  marks: readonly RangeMark[];
  marked: CommentRange | undefined;
}

const ShownContext = createContext<Shown>({
  references: new Map(),
  lines: new Map(),
  marks: [],
  marked: undefined,
});

function SourceBlockView({ node }: ReactNodeViewProps) {
  const { references, lines, marks, marked } = useContext(ShownContext);
  const line = lines.get(node) ?? 1;
  const source = String(node.attrs.source);
  const blocks = useMemo(
    () => parseBlocks("\n".repeat(line - 1) + source),
    [line, source],
  );
  return (
    <NodeViewWrapper contentEditable={false} tabIndex={-1}>
      {blocks.map((block) => (
        <DocumentBlock
          key={block.lines[0]}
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
      ))}
    </NodeViewWrapper>
  );
}

const editorExtensions = extensions.map((extension) =>
  extension === SourceBlock
    ? SourceBlock.extend({
        // The page handles each event inside a source block: a press on
        // a file header, a selection of its code, a comment on it.
        addNodeView: () =>
          ReactNodeViewRenderer(SourceBlockView, { stopEvent: () => true }),
      })
    : extension,
);

/** The comments of the page: the threads of the text, and the edits
 * that add to them. */
export interface DocumentComments {
  threads: readonly DocumentThread[];
  /** Starts a thread with the comment `body` on a range of the source.
   * Returns its id. */
  comment: (range: CommentRange, body: string) => ThreadId | undefined;
  /** Adds the comment `body` to a thread, marks it as resolved or as
   * open again, or both. */
  reply: (thread: ThreadId, body: string, resolved?: boolean) => void;
}

type FloatingTarget = { range: CommentRange } | { thread: ThreadId };

/** What the decorations of the editor show: the range of each open
 * thread, the range of the open comment, and the place of each thread
 * whose text is gone. */
interface Marked {
  marks: readonly RangeMark[];
  marked: CommentRange | undefined;
  below: ReadonlyMap<number, HTMLElement>;
}

const codeTokens = new WeakMap<Node, Token[]>();

function codeDecorations(doc: Node): Decoration[] {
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
  return all;
}

function decorations(doc: Node, { marks, marked, below }: Marked) {
  const all = [
    ...codeDecorations(doc),
    ...marks.flatMap(({ range, thread }) =>
      rangeSpans(doc, range).map(({ from, to }) =>
        Decoration.inline(from, to, {
          class: "thread-mark",
          "data-thread-mark": thread ?? "",
        }),
      ),
    ),
    ...(marked ? rangeSpans(doc, marked) : []).map(({ from, to }) =>
      Decoration.inline(from, to, { class: "comment-range-active" }),
    ),
    ...[...below].map(([line, element]) =>
      Decoration.widget(positionBelow(doc, line), element, {
        side: 1,
        key: `threads-${line}`,
      }),
    ),
  ];
  return DecorationSet.create(doc, all);
}

/** Sets the decorations of `editor` to show the marks. A component of its
 * own, above the floating comment in the tree, so that its layout effect
 * runs first: the floating comment measures the marked text in its own
 * layout effect. */
function Decorations({
  editor,
  marks,
  marked,
  below,
}: Marked & { editor: Editor }) {
  useLayoutEffect(() => {
    editor.view.setProps({
      decorations: (state) => decorations(state.doc, { marks, marked, below }),
    });
  }, [editor, marks, marked, below]);
  return null;
}

/** The Markdown `text` of a document as rich text. `references` contains
 * the references of the text, by line (`referencesByLine`). A reference
 * renders the part of the change that it shows, or its upload. A block
 * that has no rich text form, such as a table, renders as Markdown. Both
 * are one unit for the caret.
 *
 * With `onEdit`, reviewers edit the text in place, and `onEdit` receives
 * the Markdown after each edit. When `text` changes, only the blocks
 * whose source differs change, so the caret stays in its block.
 *
 * The text of each open thread of `comments` has an underline. A press
 * in that text, or the caret in it, opens the thread: the text is marked, and the thread
 * floats below it with an editor for a reply. Ctrl+Alt+M opens an editor
 * for a comment on the selected text in the same place, and the thread
 * that the comment starts stays open. Outside editable text, the `c`
 * key does the same. A press outside the floating panel closes it,
 * after a confirmation when its editor has text. A resolved thread has
 * no mark. An open thread whose text is gone shows below the block that
 * contains its place.
 *
 * A pasted address of a reference goes in as that reference. With
 * `onUpload`, a dropped or pasted file uploads, and the reference that
 * `onUpload` resolves to, as Markdown, goes in at the caret. */
export default function DocumentEditor({
  text,
  references,
  comments,
  onEdit,
  onUpload,
}: {
  text: string;
  references: ReadonlyMap<number, Reference>;
  comments: DocumentComments;
  onEdit?: (text: string) => void;
  onUpload?: (file: File) => Promise<string>;
}) {
  const { threads } = comments;
  const editable = onEdit !== undefined;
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
  const editor = useEditor({
    extensions: editorExtensions,
    editable,
    editorProps: {
      attributes: { class: "rendered-markdown document-editor" },
      handleKeyDown: (_, event) => {
        if (!(event.ctrlKey && event.altKey && event.key.toLowerCase() === "m"))
          return false;
        commentOnSelection.current();
        return true;
      },
      handlePaste: (_, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        const text = event.clipboardData?.getData("text/plain").trim() ?? "";
        if (files.length > 0) insertFiles.current(files);
        else if (!text.includes("\n") && referencesByLine(text).size === 1)
          insertSource.current(text);
        else return false;
        return true;
      },
      handleDrop: (view, event, _, moved) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (moved || files.length === 0) return false;
        event.preventDefault();
        const at = view.posAtCoords({
          left: event.clientX,
          top: event.clientY,
        });
        if (at)
          view.dispatch(
            view.state.tr.setSelection(
              TextSelection.near(view.state.doc.resolve(at.pos)),
            ),
          );
        insertFiles.current(files);
        return true;
      },
    },
    onUpdate: ({ editor }) => {
      onEdit?.(documentText(editor.state.doc));
    },
    onTransaction: ({ editor }) => {
      setDoc(editor.state.doc);
    },
  });
  const [doc, setDoc] = useState(editor.state.doc);
  useLayoutEffect(() => {
    editor.setEditable(editable, false);
  }, [editor, editable]);
  useLayoutEffect(() => {
    const change = reconciled(editor.state.doc, text, references);
    if (!change) return;
    editor.view.dispatch(
      editor.state.tr
        .replaceWith(change.from, change.to, change.nodes)
        .setMeta("addToHistory", false),
    );
  }, [editor, text, references]);

  const insertSource = useRef<(source: string) => void>(() => undefined);
  const insertFiles = useRef<(files: File[]) => void>(() => undefined);
  useEffect(() => {
    insertSource.current = (source) => {
      editor.commands.insertContent({ type: "sourceBlock", attrs: { source } });
    };
    insertFiles.current = (files) => {
      for (const file of files)
        void onUpload?.(file).then(insertSource.current, () => undefined);
    };
  }, [editor, onUpload]);

  const commentOnSelection = useRef<() => void>(() => undefined);
  useEffect(() => {
    commentOnSelection.current = () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0)
        return;
      const dom = selection.getRangeAt(0);
      const inSourceBlock =
        dom.commonAncestorContainer instanceof Element
          ? dom.commonAncestorContainer
          : dom.commonAncestorContainer.parentElement;
      const range = inSourceBlock?.closest("[data-node-view-wrapper]")
        ? selectedSource(dom)
        : sourceRange(
            editor.state.doc,
            editor.view.posAtDOM(dom.startContainer, dom.startOffset),
            editor.view.posAtDOM(dom.endContainer, dom.endOffset),
          );
      if (!range || !show({ range })) return;
      editor.view.dom.blur();
      selection.removeAllRanges();
    };
  }, [editor, show]);
  useShortcut(
    "c",
    true,
    useCallback(() => {
      commentOnSelection.current();
    }, []),
  );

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

  const { marks, withoutText } = useMemo(() => {
    const marks: RangeMark[] = [];
    const withoutText = new Map<number, DocumentThread[]>();
    for (const thread of threads) {
      if (thread.resolved) continue;
      if ("range" in thread.anchor) {
        marks.push({ range: thread.anchor.range, thread: thread.id });
        continue;
      }
      const { line } = thread.anchor;
      withoutText.set(line, [...(withoutText.get(line) ?? []), thread]);
    }
    return { marks, withoutText };
  }, [threads]);
  useEffect(() => {
    const onSelection = () => {
      const { empty, head } = editor.state.selection;
      if (!empty) return;
      const at = marks.find(({ range }) =>
        rangeSpans(editor.state.doc, range).some(
          ({ from, to }) => from <= head && head <= to,
        ),
      )?.thread;
      if (at === undefined ? open !== null : at !== openThread)
        show(at === undefined ? null : { thread: at });
    };
    editor.on("selectionUpdate", onSelection);
    return () => {
      editor.off("selectionUpdate", onSelection);
    };
  }, [editor, marks, open, openThread, show]);
  const below = useMemo(() => {
    const below = new Map<number, HTMLElement>();
    for (const line of withoutText.keys()) {
      const element = document.createElement("div");
      element.className = "document-threads";
      element.contentEditable = "false";
      below.set(line, element);
    }
    return below;
  }, [withoutText]);
  const target = floating?.target;
  const thread = threads.find(
    (thread) =>
      target &&
      "thread" in target &&
      thread.id === target.thread &&
      !thread.resolved,
  );
  const marked =
    open && "range" in open
      ? open.range
      : open && thread && "range" in thread.anchor
        ? thread.anchor.range
        : undefined;

  const close = () => {
    show(null);
  };
  const threadView = (thread: DocumentThread, floating: boolean) => (
    <ThreadView
      key={thread.id}
      id={thread.id}
      comments={thread.comments}
      resolved={thread.resolved}
      startsAsOneRow={false}
      saveLabel="Comment"
      onSave={(body, resolved) => {
        comments.reply(thread.id, body, resolved);
      }}
      {...(floating && {
        replyOpen: true,
        onDirtyChange: setUnsaved,
        onCancel: close,
      })}
    />
  );
  const lines = useMemo(() => blockLines(doc), [doc]);
  return (
    <ShownContext.Provider value={{ references, lines, marks, marked }}>
      <Decorations
        editor={editor}
        marks={marks}
        marked={marked}
        below={below}
      />
      {floating ? (
        <FloatingComment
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
                const thread = comments.comment(target.range, body);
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
      ) : null}
      {editable ? (
        <SelectionToolbar
          editor={editor}
          onComment={() => {
            commentOnSelection.current();
          }}
        />
      ) : null}
      <EditorContent editor={editor} />
      {[...below].map(([line, element]) =>
        createPortal(
          (withoutText.get(line) ?? []).map((thread) =>
            threadView(thread, false),
          ),
          element,
          String(line),
        ),
      )}
    </ShownContext.Provider>
  );
}
