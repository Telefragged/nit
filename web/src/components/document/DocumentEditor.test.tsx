import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";
import { referencesByLine } from "../../lib/reference";
import DocumentEditor from "./DocumentEditor";

const editor = (text: string) => (
  <MemoryRouter>
    <QueryClientProvider client={new QueryClient()}>
      <DocumentEditor
        text={text}
        references={referencesByLine(text)}
        onEdit={() => undefined}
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
