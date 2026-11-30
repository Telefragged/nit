import type { Node } from "@tiptap/pm/model";
import {
  EditorContent,
  NodeViewWrapper,
  type ReactNodeViewProps,
  ReactNodeViewRenderer,
  useEditor,
} from "@tiptap/react";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import type { Reference } from "../../api/document.gen";
import { parseBlocks } from "../../lib/document";
import {
  blockLines,
  documentText,
  extensions,
  reconciled,
  SourceBlock,
} from "../../lib/editorMarkdown";
import { DocumentBlock } from "./DocumentBlocks";

interface Shown {
  references: ReadonlyMap<number, Reference>;
  lines: ReadonlyMap<Node, number>;
}

const ShownContext = createContext<Shown>({
  references: new Map(),
  lines: new Map(),
});

function SourceBlockView({ node }: ReactNodeViewProps) {
  const { references, lines } = useContext(ShownContext);
  const line = lines.get(node) ?? 1;
  const source = String(node.attrs.source);
  const blocks = useMemo(
    () => parseBlocks("\n".repeat(line - 1) + source),
    [line, source],
  );
  return (
    <NodeViewWrapper contentEditable={false}>
      {blocks.map((block) => (
        <DocumentBlock
          key={block.lines[0]}
          block={block}
          references={references}
          id={block.lines[0]}
        />
      ))}
    </NodeViewWrapper>
  );
}

const editorExtensions = extensions.map((extension) =>
  extension === SourceBlock
    ? SourceBlock.extend({
        addNodeView: () => ReactNodeViewRenderer(SourceBlockView),
      })
    : extension,
);

/** The Markdown `text` of a document as rich text. `references` contains
 * the references of the text, by line (`referencesByLine`). A reference
 * renders the part of the change that it shows, or its upload. A block
 * that has no rich text form, such as a table, renders as Markdown. Both
 * are one unit for the caret.
 *
 * With `onEdit`, reviewers edit the text in place, and `onEdit` receives
 * the Markdown after each edit. When `text` changes, only the blocks
 * whose source differs change, so the caret stays in its block. */
export default function DocumentEditor({
  text,
  references,
  onEdit,
}: {
  text: string;
  references: ReadonlyMap<number, Reference>;
  onEdit?: (text: string) => void;
}) {
  const editable = onEdit !== undefined;
  const editor = useEditor({
    extensions: editorExtensions,
    editable,
    editorProps: {
      attributes: { class: "rendered-markdown document-editor" },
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
  const shown = useMemo(
    () => ({ references, lines: blockLines(doc) }),
    [references, doc],
  );
  return (
    <ShownContext.Provider value={shown}>
      <EditorContent editor={editor} />
    </ShownContext.Provider>
  );
}
