import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { act } from "@testing-library/react";

/** Replaces the content of the rich text field `field`, as an edit of
 * the reviewer: with the plain `text`, or with the `html` when the
 * caller gives it. jsdom has no text input in editable content, so the
 * edit goes through the editor of the field. */
export function writeIn(field: Element, text: string, html?: string) {
  const { editor } = field as TiptapEditorHTMLElement;
  act(() => {
    if (html === undefined)
      editor?.chain().selectAll().insertContent({ type: "text", text }).run();
    else editor?.commands.setContent(html, { emitUpdate: true });
  });
}
