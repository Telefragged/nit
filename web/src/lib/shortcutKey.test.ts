import { expect, test } from "vitest";
import { shortcutKey } from "./shortcutKey";

function keyIn(html: string): string | null {
  document.body.innerHTML = html;
  const target = document.querySelector("#target");
  let key: string | null = null;
  const onKey = (e: KeyboardEvent) => {
    key = shortcutKey(e);
  };
  window.addEventListener("keydown", onKey);
  target?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", bubbles: true }),
  );
  window.removeEventListener("keydown", onKey);
  return key;
}

test("a key on the page is a shortcut", () => {
  expect(keyIn('<p id="target">text</p>')).toBe("s");
});

test("a key typed in editable content is not a shortcut", () => {
  expect(
    keyIn('<div contenteditable="true"><p id="target">text</p></div>'),
  ).toBeNull();
});

test("a key in content that is not editable, inside editable content, is a shortcut", () => {
  expect(
    keyIn(
      '<div contenteditable="true"><div contenteditable="false"><p id="target">text</p></div></div>',
    ),
  ).toBe("s");
});
