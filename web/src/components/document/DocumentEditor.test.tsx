import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";
import { referencesByLine } from "../../lib/reference";
import type { DocumentThread } from "../../lib/useDocument";
import { writeIn } from "../../test/richText";
import DocumentEditor from "./DocumentEditor";

const editor = (
  text: string,
  threads: DocumentThread[] = [],
  editable = true,
) => (
  <MemoryRouter>
    <QueryClientProvider client={new QueryClient()}>
      <DocumentEditor
        text={text}
        references={referencesByLine(text)}
        threads={threads}
        onComment={() => undefined}
        onReply={() => undefined}
        onEdit={editable ? () => undefined : undefined}
      />
    </QueryClientProvider>
  </MemoryRouter>
);

test("a text renders as rich text, and a reference as its card", () => {
  render(
    editor("# Title\n\nSome **bold** text.\n\n[change 11](/changes/11)\n"),
  );
  expect(screen.getByRole("heading", { name: "Title" })).toBeTruthy();
  expect(screen.getByText("bold").tagName).toBe("STRONG");
  expect(screen.getByRole("link", { name: /change 11/ }).className).toBe(
    "change-card",
  );
});

test("a new text replaces only the blocks that differ", () => {
  const { rerender } = render(editor("First.\n\nSecond.\n"));
  const first = screen.getByText("First.");
  rerender(editor("First.\n\nSecond, changed.\n\nThird.\n"));
  expect(screen.getByText("First.")).toBe(first);
  expect(screen.getByText("Second, changed.")).toBeTruthy();
  expect(screen.getByText("Third.")).toBeTruthy();
});

test("the spellcheck starts at the first edit of the reviewer", () => {
  const { container, rerender } = render(
    editor("Frist.\n\n[change 11](/changes/11)\n"),
  );
  const field = container.querySelector(".document-editor");
  expect(field?.getAttribute("spellcheck")).toBe("false");
  rerender(editor("Frist.\n\nSecond.\n\n[change 11](/changes/11)\n"));
  expect(field?.getAttribute("spellcheck")).toBe("false");
  if (field) writeIn(field, "Third.");
  expect(field?.getAttribute("spellcheck")).toBe("true");
});

test("a press on the text of a thread opens the thread, in a text that is not editable", () => {
  const thread: DocumentThread = {
    id: "40@2",
    anchor: {
      range: { start_line: 1, start_char: 5, end_line: 1, end_char: 13 },
    },
    resolved: false,
    comments: [
      { writer: "reviewer", created_at: "2026-01-01T00:00:00Z", body: "Why?" },
    ],
  };
  render(editor("Some **bold** text.\n", [thread], false));
  const mark = document.querySelector("[data-thread-mark]");
  expect(mark?.textContent).toBe("bold");
  if (mark) fireEvent.click(mark);
  expect(screen.getByText("Why?")).toBeTruthy();
});
