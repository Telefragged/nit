import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";
import type { Mark, Node } from "@tiptap/pm/model";
import fc from "fast-check";
import { expect, test } from "vitest";
import {
  blockLines,
  documentText,
  extensions,
  parseDocument,
  rangeSpans,
  reconciled,
  SourceBlock,
  sourceRange,
} from "./editorMarkdown";

const schema = getSchema([...extensions, SourceBlock]);
const parsed = (text: string) => parseDocument(schema, text);

// A run of the checks must not depend on chance.
fc.configureGlobal({ seed: 20261201 });

const BLOCKS = [
  "A paragraph with *emphasis*, __strong__ text and `code`.",
  "Two lines\nof one paragraph.",
  "# A heading",
  "Setext heading\n===",
  "* one\n* two\n  * nested",
  "1. first\n2. second",
  "- [ ] open\n- [x] done",
  "> A quote\n> on two lines.",
  "```rust\nfn main() {}\n```",
  "***",
  "| a | b |\n| - | - |\n| 1 | 2 |",
  "<details>\n<summary>More</summary>\n\nHidden.\n\n</details>",
  "[change 412](/changes/412)",
  "![graph](/api/attachments/abc/graph.png)",
  'A [link](https://example.com "title") with a title.',
].map((block) => block.replaceAll("`", "\u0060"));

const syntax = fc.string({
  unit: fc.constantFrom(" ", "\n", "a", "#", "-", ">", "\u0060", "*", "1", "."),
});
const blocks = fc.array(fc.constantFrom(...BLOCKS), { maxLength: 6 });
const gap = fc.constantFrom("\n", "\n\n", "\n\n\n", "\n \n");

test("a text with no edit comes back unchanged", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string({ unit: "binary" }), syntax), (text) => {
      expect(documentText(parsed(text))).toBe(text);
    }),
  );
  fc.assert(
    fc.property(
      blocks,
      fc.array(gap, { minLength: 7, maxLength: 7 }),
      (all, gaps) => {
        const text = all.map((block, i) => (gaps[i] ?? "") + block).join("");
        expect(documentText(parsed(text))).toBe(text);
      },
    ),
  );
});

function edited(doc: Node, index: number): Node {
  const transform = new Transform(doc);
  let at = 0;
  for (let i = 0; i < index; i++) at += doc.child(i).nodeSize;
  const block = doc.child(index);
  let text: number | undefined;
  block.descendants((node, pos) => {
    if (node.isTextblock) text ??= at + 1 + pos + 1;
  });
  if (block.isTextblock) text = at + 1;
  if (text === undefined)
    transform.replaceWith(
      at,
      at + block.nodeSize,
      schema.node("paragraph", null, [schema.text("replaced")]),
    );
  else transform.insert(text, schema.text("edited "));
  return transform.doc;
}

test("an edit of one block leaves the source of every other block unchanged", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...BLOCKS), { minLength: 1, maxLength: 6 }),
      fc.nat(),
      (all, n) => {
        const text = all.join("\n\n") + "\n";
        const doc = parsed(text);
        fc.pre(doc.childCount === all.length);
        const index = n % all.length;
        const result = documentText(edited(doc, index));
        const above = all.slice(0, index).map((block) => block + "\n\n");
        const below = all.slice(index + 1).map((block) => "\n\n" + block);
        expect(result.startsWith(above.join(""))).toBe(true);
        expect(result.endsWith(below.join("") + "\n")).toBe(true);
        expect(result).not.toBe(text);
      },
    ),
  );
});

// mdast-util-to-markdown cannot escape inside inline code, so a link
// whose text is the code `]:` comes back as a definition.
const word = fc
  .stringMatching(/^[a-z0-9*_`#>\-+.!()[\]\\~|<&:]{1,6}$/)
  .filter((text) => !text.includes("]:"));
const words = fc
  .array(word, { minLength: 1, maxLength: 4 })
  .map((all) => all.join(" "));

const marks = fc
  .subarray(["bold", "italic", "strike", "code"])
  .chain((names) =>
    fc
      .boolean()
      .map((link) =>
        [
          ...names.map((name) => schema.mark(name)),
          ...(link
            ? [schema.mark("link", { href: "https://example.com/a" })]
            : []),
        ].reduce<readonly Mark[]>((set, mark) => mark.addToSet(set), []),
      ),
  );

const inline = fc
  .array(fc.tuple(words, marks), { minLength: 1, maxLength: 4 })
  .map((runs) =>
    runs.flatMap(([text, set], i) => [
      ...(i > 0 ? [schema.text(" ")] : []),
      schema.text(text, set),
    ]),
  );

const { block } = fc.letrec<{ block: Node; item: Node; task: Node }>((tie) => ({
  item: fc
    .tuple(inline, fc.array(tie("block"), { maxLength: 2 }))
    .map(([text, below]) =>
      schema.node("listItem", null, [
        schema.node("paragraph", null, text),
        ...below,
      ]),
    ),
  task: fc
    .tuple(fc.boolean(), inline)
    .map(([checked, text]) =>
      schema.node("taskItem", { checked }, [
        schema.node("paragraph", null, text),
      ]),
    ),
  block: fc.oneof(
    { depthSize: "small", maxDepth: 3 },
    inline.map((text) => schema.node("paragraph", null, text)),
    fc
      .tuple(fc.integer({ min: 1, max: 6 }), inline)
      .map(([level, text]) => schema.node("heading", { level }, text)),
    fc.constant(schema.node("horizontalRule")),
    fc
      .tuple(fc.constantFrom(null, "rust"), fc.array(words, { maxLength: 3 }))
      .map(([language, lines]) =>
        schema.node(
          "codeBlock",
          { language },
          lines.length > 0 ? [schema.text(lines.join("\n"))] : [],
        ),
      ),
    fc
      .array(tie("block"), { minLength: 1, maxLength: 2 })
      .map((inside) => schema.node("blockquote", null, inside)),
    fc
      .array(tie("item"), { minLength: 1, maxLength: 3 })
      .map((items) => schema.node("bulletList", null, items)),
    fc
      .array(tie("item"), { minLength: 1, maxLength: 3 })
      .map((items) => schema.node("orderedList", { start: 1 }, items)),
    fc
      .array(tie("task"), { minLength: 1, maxLength: 3 })
      .map((items) => schema.node("taskList", null, items)),
  ),
}));

test("the Markdown of a changed block parses back to the same node", () => {
  fc.assert(
    fc.property(block, (node) => {
      const doc = schema.node("doc", null, [node]);
      doc.check();
      const again = parsed(documentText(doc));
      expect(again.toJSON()).toEqual(doc.toJSON());
    }),
    { numRuns: 300 },
  );
});

test("a reconciled document has the new text and keeps the equal blocks", () => {
  fc.assert(
    fc.property(blocks, blocks, fc.option(fc.nat()), (from, to, edit) => {
      const start = parsed(from.join("\n\n") + "\n");
      const doc =
        edit === null || from.length === 0
          ? start
          : edited(start, edit % start.childCount);
      const text = to.length > 0 ? to.join("\n\n") + "\n" : "";
      const change = reconciled(EditorState.create({ doc }), text);
      if (change === null) {
        expect(documentText(doc)).toBe(text);
        return;
      }
      const result = change.doc;
      result.check();
      expect(documentText(result)).toBe(text);
      const separate =
        start.childCount === from.length &&
        parsed(text).childCount === to.length;
      if (separate && edit === null && from[0] === to[0] && from.length > 0)
        expect(result.child(0)).toBe(doc.child(0));
    }),
  );
});

test("each block has its first line in the text", () => {
  const text = "# Title\n\nOne\ntwo.\n\n\n- item\n";
  const doc = parsed(text);
  expect([...blockLines(doc).values()]).toEqual([1, 3, 7]);
});

test("the source of a part of a paragraph is the part without its syntax", () => {
  const text =
    "# Title\n\nSome **bold** text and `code`.\n\n```rust\nfn run() {}\n```\n".replaceAll(
      "`",
      "\u0060",
    );
  const doc = parsed(text);
  const at = (word: string, block: number) => {
    let found = 0;
    let pos = 0;
    doc.forEach((node, offset, index) => {
      if (index === block) pos = offset + 1 + node.textContent.indexOf(word);
      found++;
    });
    return { from: pos, to: pos + word.length, found };
  };
  const bold = at("bold", 1);
  expect(sourceRange(doc, bold.from, bold.to)).toEqual({
    start_line: 3,
    start_char: 7,
    end_line: 3,
    end_char: 11,
  });
  const run = at("run", 2);
  const range = sourceRange(doc, run.from, run.to);
  expect(range).toEqual({
    start_line: 6,
    start_char: 3,
    end_line: 6,
    end_char: 6,
  });
  expect(range && rangeSpans(doc, range)).toEqual([
    { from: run.from, to: run.to },
  ]);
});

test("the source range of a selection of text marks that selection", () => {
  fc.assert(
    fc.property(block, fc.nat(), fc.nat(), (node, a, b) => {
      const doc = parsed(documentText(schema.node("doc", null, [node])));
      const chars: number[] = [];
      doc.descendants((child, pos) => {
        if (child.isText)
          for (let i = 0; i < (child.text?.length ?? 0); i++)
            chars.push(pos + i);
      });
      fc.pre(chars.length > 0);
      const [first = 0, last = 0] = [a % chars.length, b % chars.length].sort(
        (x, y) => x - y,
      );
      const from = chars[first] ?? 0;
      const to = (chars[last] ?? 0) + 1;
      const range = sourceRange(doc, from, to);
      expect(range).not.toBeNull();
      const spans = range ? rangeSpans(doc, range) : [];
      expect(Math.min(...spans.map((span) => span.from))).toBe(from);
      expect(Math.max(...spans.map((span) => span.to))).toBe(to);
    }),
    { numRuns: 300 },
  );
});

test("the Markdown of a block has no white space at its ends", () => {
  const bold = schema.mark("bold");
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, [
      schema.text("  a note "),
      schema.text("in bold \n", [bold]),
    ]),
  ]);
  expect(documentText(doc)).toBe("a note **in bold**\n");
});
