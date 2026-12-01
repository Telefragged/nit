import { Placeholder } from "@tiptap/extensions";
import { Selection } from "@tiptap/pm/state";
import {
  EditorContent,
  NodeViewWrapper,
  type ReactNodeViewProps,
  ReactNodeViewRenderer,
  useEditor,
} from "@tiptap/react";
import { useLayoutEffect } from "react";
import {
  documentText,
  extensions,
  reconciled,
  SourceBlock,
} from "../lib/editorMarkdown";
import Markdown from "./Markdown";
import SelectionToolbar from "./SelectionToolbar";

function SourceBlockView({ node }: ReactNodeViewProps) {
  return (
    <NodeViewWrapper contentEditable={false}>
      <Markdown text={String(node.attrs.source)} />
    </NodeViewWrapper>
  );
}

const inputExtensions = [
  ...extensions,
  SourceBlock.extend({
    addNodeView: () => ReactNodeViewRenderer(SourceBlockView),
  }),
  Placeholder.configure({
    placeholder: ({ editor }) =>
      editor.view.dom.getAttribute("aria-label") ?? "",
  }),
];

/** A field for the Markdown `value`, which reviewers edit as rich text,
 * with the toolbar of the selected text. `onChange` receives the
 * Markdown after each edit. Markdown that has no rich text form, such as
 * a table, renders whole and is not editable. With `takesFocus`, the
 * field has the focus when it opens, with the caret at the end of the
 * text. Ctrl+Enter calls `onSave`, and Escape calls `onCancel`. */
export default function RichTextInput({
  value,
  placeholder,
  takesFocus = false,
  onChange,
  onSave,
  onCancel,
}: {
  value: string;
  placeholder: string;
  takesFocus?: boolean;
  onChange: (markdown: string) => void;
  onSave?: () => void;
  onCancel?: () => void;
}) {
  const editor = useEditor({
    extensions: inputExtensions,
    editorProps: {
      attributes: {
        class: "comment-body rich-text-input",
        "aria-label": placeholder,
      },
      handleKeyDown: (_, event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          onSave?.();
          return true;
        }
        if (event.key !== "Escape" || !onCancel) return false;
        onCancel();
        return true;
      },
    },
    onUpdate: ({ editor }) => {
      onChange(documentText(editor.state.doc));
    },
  });
  useLayoutEffect(() => {
    const change = reconciled(editor.state, value);
    if (change) editor.view.dispatch(change);
  }, [editor, value]);
  useLayoutEffect(() => {
    if (!takesFocus) return;
    const { view } = editor;
    view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
    view.focus();
  }, [editor, takesFocus]);
  return (
    <>
      <SelectionToolbar editor={editor} />
      <EditorContent editor={editor} />
    </>
  );
}
