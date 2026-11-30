// Converts the Markdown text of a document to the document of the rich
// text editor, and back.

import { Node as TiptapNode } from "@tiptap/core";
import Code from "@tiptap/extension-code";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import type { Mark, Node, Schema } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import type {
  BlockContent,
  ListItem,
  PhrasingContent,
  Root,
  RootContent,
} from "mdast";
import { gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { CommentRange } from "../api/types";
import { remarkDetails } from "./markdownDetails";
import {
  alignText,
  renderedSlice,
  sourceAt,
  type SourceMap,
} from "./sourceMap";

/** A block that the editor shows whole and does not edit: a reference,
 * or Markdown that the schema has no node for, such as a table. `source`
 * is its Markdown. */
export const SourceBlock = TiptapNode.create({
  name: "sourceBlock",
  group: "block",
  atom: true,
  selectable: false,
  draggable: false,
  addAttributes: () => ({ source: { default: "" } }),
  parseHTML: () => [{ tag: "div[data-source-block]" }],
  renderHTML: () => ["div", { "data-source-block": "" }],
});

/** The extensions that define the schema of the editor. */
export const extensions = [
  StarterKit.configure({
    underline: false,
    code: false,
    link: { openOnClick: false },
  }),
  Code.extend({ excludes: "" }),
  TaskList,
  TaskItem.configure({ nested: true }),
  SourceBlock,
];

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkDetails);

/** Where the source of a top-level node comes from. With `gap`, the node
 * comes from a text: `before` is the text between it and the node above
 * it, `prev`, and `after` is the text below the last node. */
interface Origin {
  source: string;
  gap?: { prev: Node | null; before: string; after?: string };
}

const origins = new WeakMap<Node, Origin>();

class Unsupported extends Error {}

const MARKS: Record<string, string> = {
  strong: "bold",
  emphasis: "italic",
  delete: "strike",
};

function inline(
  schema: Schema,
  nodes: PhrasingContent[],
  marks: readonly Mark[],
): Node[] {
  return nodes.flatMap((node): Node[] => {
    switch (node.type) {
      case "text":
        return node.value ? [schema.text(node.value, marks)] : [];
      case "inlineCode":
        return node.value
          ? [schema.text(node.value, schema.mark("code").addToSet(marks))]
          : [];
      case "break":
        return [schema.node("hardBreak", null, undefined, marks)];
      case "strong":
      case "emphasis":
      case "delete":
        return inline(
          schema,
          node.children,
          schema.mark(MARKS[node.type] ?? "").addToSet(marks),
        );
      case "link":
        if (node.title) throw new Unsupported();
        return inline(
          schema,
          node.children,
          schema.mark("link", { href: node.url }).addToSet(marks),
        );
      default:
        throw new Unsupported();
    }
  });
}

function item(schema: Schema, node: ListItem, task: boolean): Node {
  return schema.node(
    task ? "taskItem" : "listItem",
    task ? { checked: node.checked === true } : null,
    node.children.map((child) => block(schema, child)),
  );
}

function block(schema: Schema, node: RootContent): Node {
  switch (node.type) {
    case "paragraph":
      return schema.node("paragraph", null, inline(schema, node.children, []));
    case "heading":
      return schema.node(
        "heading",
        { level: node.depth },
        inline(schema, node.children, []),
      );
    case "blockquote":
      return schema.node(
        "blockquote",
        null,
        node.children.map((child) => block(schema, child)),
      );
    case "thematicBreak":
      return schema.node("horizontalRule");
    case "code":
      if (node.meta != null) throw new Unsupported();
      return schema.node(
        "codeBlock",
        { language: node.lang ?? null },
        node.value ? [schema.text(node.value)] : [],
      );
    case "list": {
      const tasks = node.children.filter((child) => child.checked != null);
      if (
        tasks.length > 0 &&
        (node.ordered || tasks.length < node.children.length)
      )
        throw new Unsupported();
      const task = tasks.length > 0;
      return schema.node(
        task ? "taskList" : node.ordered ? "orderedList" : "bulletList",
        node.ordered ? { start: node.start ?? 1 } : null,
        node.children.map((child) => item(schema, child, task)),
      );
    }
    default:
      throw new Unsupported();
  }
}

/** The editor node of one top-level block of Markdown: a rich text node
 * when the schema has one for all of the block, or else a source
 * block. */
function topLevel(
  schema: Schema,
  node: RootContent,
  source: string,
  atom: boolean,
): Node {
  if (!atom) {
    try {
      const rich = block(schema, node);
      rich.check();
      return rich;
    } catch (error) {
      if (!(error instanceof Unsupported) && !(error instanceof RangeError))
        throw error;
    }
  }
  return schema.node("sourceBlock", { source });
}

/** The document of the editor for the Markdown `text`, with the nodes of
 * `schema`. `references`
 * contains the first line of each paragraph that is a reference, counted
 * from 0 (`referencesByLine`). Each of them is a source block. */
export function parseDocument(
  schema: Schema,
  text: string,
  references: { has: (line: number) => boolean },
): Node {
  const tree = processor.runSync(processor.parse(text)) as Root;
  const nodes: Node[] = [];
  let end = 0;
  for (const child of tree.children) {
    const at = child.position;
    if (at?.start.offset === undefined || at.end.offset === undefined) continue;
    const source = text.slice(at.start.offset, at.end.offset);
    const node = topLevel(
      schema,
      child,
      source,
      references.has(at.start.line - 1),
    );
    origins.set(node, {
      source,
      gap: {
        prev: nodes.at(-1) ?? null,
        before: text.slice(end, at.start.offset),
      },
    });
    nodes.push(node);
    end = at.end.offset;
  }
  const last = nodes.at(-1);
  const gap = last && origins.get(last)?.gap;
  if (gap) gap.after = text.slice(end);
  const empty = schema.node("paragraph");
  if (!last)
    origins.set(empty, {
      source: "",
      gap: { prev: null, before: text, after: "" },
    });
  const doc = schema.node("doc", null, last ? nodes : [empty]);
  if (import.meta.env.DEV && documentText(doc) !== text)
    throw new Error("The text of a parsed document differs from its source");
  return doc;
}

const MDAST_MARKS = ["link", "bold", "italic", "strike"] as const;

function phrasing(nodes: readonly Node[], depth = 0): PhrasingContent[] {
  const name = MDAST_MARKS[depth];
  if (name === undefined) {
    return nodes.map((node): PhrasingContent => {
      if (node.type.name === "hardBreak") return { type: "break" };
      const value = node.text ?? "";
      return node.marks.some((mark) => mark.type.name === "code")
        ? { type: "inlineCode", value }
        : { type: "text", value };
    });
  }
  const markOf = (node: Node | undefined) =>
    node?.marks.find((mark) => mark.type.name === name);
  const out: PhrasingContent[] = [];
  for (let i = 0; i < nodes.length;) {
    const mark = markOf(nodes[i]);
    let j = i + 1;
    while (j < nodes.length) {
      const next = markOf(nodes[j]);
      if (mark ? !next || !mark.eq(next) : next) break;
      j++;
    }
    const children = phrasing(nodes.slice(i, j), depth + 1);
    if (!mark) out.push(...children);
    else if (name === "link")
      out.push({ type: "link", url: String(mark.attrs.href), children });
    else if (name === "bold") out.push({ type: "strong", children });
    else if (name === "italic") out.push({ type: "emphasis", children });
    else out.push({ type: "delete", children });
    i = j;
  }
  return out;
}

const children = (node: Node) => {
  const all: Node[] = [];
  node.forEach((child) => all.push(child));
  return all;
};

function mdast(node: Node): RootContent {
  const blocks = () => children(node).map(mdast) as BlockContent[];
  switch (node.type.name) {
    case "heading":
      return {
        type: "heading",
        depth: node.attrs.level as 1 | 2 | 3 | 4 | 5 | 6,
        children: phrasing(children(node)),
      };
    case "blockquote":
      return { type: "blockquote", children: blocks() };
    case "horizontalRule":
      return { type: "thematicBreak" };
    case "codeBlock":
      return {
        type: "code",
        lang: (node.attrs.language as string | null) ?? undefined,
        value: node.textContent,
      };
    case "bulletList":
    case "orderedList":
    case "taskList":
      return {
        type: "list",
        ordered: node.type.name === "orderedList",
        start:
          node.type.name === "orderedList"
            ? (node.attrs.start as number)
            : undefined,
        spread: false,
        children: children(node).map((child): ListItem => ({
          type: "listItem",
          spread: false,
          checked:
            child.type.name === "taskItem"
              ? child.attrs.checked === true
              : undefined,
          children: children(child).map(mdast) as BlockContent[],
        })),
      };
    default:
      return { type: "paragraph", children: phrasing(children(node)) };
  }
}

/** The Markdown of one top-level node of the editor. */
function markdown(node: Node): string {
  if (node.type.name === "sourceBlock") return String(node.attrs.source);
  const root: Root = { type: "root", children: [mdast(node)] };
  return toMarkdown(root, {
    extensions: [gfmToMarkdown()],
    bullet: "-",
    emphasis: "*",
    rule: "-",
    fences: true,
  }).replace(/\n+$/, "");
}

const isEmptyParagraph = (node: Node) =>
  node.type.name === "paragraph" && node.childCount === 0;

/** A top-level node of a document that has Markdown, with its place in
 * the document and the place of its source in the text. */
interface Placed {
  node: Node;
  pos: number;
  at: number;
  source: string;
}

function layout(doc: Node): { text: string; blocks: Placed[] } {
  let text = "";
  let prev: Node | null = null;
  let after: string | undefined;
  const blocks: Placed[] = [];
  doc.forEach((node, pos) => {
    let origin = origins.get(node);
    if (!origin) {
      if (isEmptyParagraph(node)) return;
      origin = { source: markdown(node) };
      origins.set(node, origin);
    }
    const gap = origin.gap?.prev === prev ? origin.gap : undefined;
    text += gap ? gap.before : prev ? "\n\n" : "";
    blocks.push({ node, pos, at: text.length, source: origin.source });
    text += origin.source;
    after = origin.gap?.after;
    prev = node;
  });
  return { text: text + (after ?? (text ? "\n" : "")), blocks };
}

/** The Markdown text of `doc`, a document of the editor.
 *
 * A top-level node that comes from a text unchanged has its source in
 * that text. Every other node has the Markdown that
 * `mdast-util-to-markdown` writes for it. The text between two nodes
 * that are neighbors in the text they come from stays, and an empty line
 * separates any other two. Empty paragraphs have no Markdown. */
export const documentText = (doc: Node) => layout(doc).text;

/** The first line in the text of `doc` of each top-level node that has
 * Markdown, counted from 1. */
export function blockLines(doc: Node): Map<Node, number> {
  const { text, blocks } = layout(doc);
  const lines = new Map<Node, number>();
  let line = 1;
  let counted = 0;
  for (const { node, at } of blocks) {
    for (; counted < at; counted++) if (text[counted] === "\n") line++;
    lines.set(node, line);
  }
  return lines;
}

/** The replacement that makes `doc` the document of `text`: `nodes` in
 * place of the content from `from` to `to`. Null when `doc` has that
 * text. The top-level nodes above and below the replacement stay, so a
 * selection in them stays. Each has the same source in both texts. */
export function reconciled(
  doc: Node,
  text: string,
  references: { has: (line: number) => boolean },
): { from: number; to: number; nodes: Node[] } | null {
  const { text: old, blocks: cur } = layout(doc);
  if (old === text) return null;
  const { schema } = doc.type;
  const next = children(parseDocument(schema, text, references)).filter(
    (node) => origins.has(node),
  );
  const sourceOf = (node: Node | undefined) =>
    node && origins.get(node)?.source;
  const most = Math.min(cur.length, next.length);
  let above = 0;
  while (above < most && cur[above]?.source === sourceOf(next[above])) above++;
  let below = 0;
  while (
    below < most - above &&
    cur[cur.length - 1 - below]?.source === sourceOf(next.at(-1 - below))
  )
    below++;
  const kept = (i: number) =>
    i < above
      ? cur[i]?.node
      : i >= next.length - below
        ? cur[cur.length - (next.length - i)]?.node
        : undefined;
  let prev: Node | null = null;
  for (const [i, node] of next.entries()) {
    const origin = origins.get(node);
    const stays: Node = kept(i) ?? node;
    if (origin?.gap)
      origins.set(stays, { ...origin, gap: { ...origin.gap, prev } });
    prev = stays;
  }
  const first = cur[above];
  const last = cur[cur.length - below - 1];
  const before = cur[above - 1];
  const from =
    first && cur.length - below > above
      ? first.pos
      : before
        ? before.pos + before.node.nodeSize
        : (cur[0]?.pos ?? 0);
  const to =
    last && cur.length - below > above ? last.pos + last.node.nodeSize : from;
  const nodes = next.slice(above, next.length - below);
  let removed = 0;
  doc.forEach((_, pos) => {
    if (pos >= from && pos < to) removed++;
  });
  if (doc.childCount - removed + nodes.length === 0)
    nodes.push(schema.node("paragraph"));
  return { from, to, nodes };
}

/** The text of a rich text block as one string, with the place in the
 * source of the block of each character. Lines count from 1 at the first
 * line of the block. */
interface BlockText {
  map: SourceMap;
  length: number;
}

const blockTexts = new WeakMap<Node, BlockText>();

function fencedMap(value: string, line: number, char: number): SourceMap {
  let at = 0;
  return value.split("\n").map((text, i) => {
    const run = { at, line: line + 1 + i, char };
    at += text.length + 1;
    return run;
  });
}

function blockText(node: Node, source: string): BlockText {
  const known = blockTexts.get(node);
  if (known) return known;
  const map: SourceMap = [];
  let length = 0;
  const add = (value: string, runs: SourceMap) => {
    map.push(...runs.map((run) => ({ ...run, at: run.at + length })));
    length += value.length;
  };
  const visit = (at: Root | RootContent) => {
    const from = at.position?.start;
    const to = at.position?.end;
    if (
      (at.type === "text" || at.type === "inlineCode" || at.type === "code") &&
      from?.offset !== undefined &&
      to?.offset !== undefined &&
      at.value
    ) {
      const slice = source.slice(from.offset, to.offset);
      const place = { line: from.line, char: from.column - 1 };
      add(
        at.value,
        at.type === "code" && /^(```|~~~)/.test(slice)
          ? fencedMap(at.value, place.line, place.char)
          : alignText(at.value, slice, place),
      );
    }
    if ("children" in at) at.children.forEach(visit);
  };
  visit(processor.parse(source));
  const text = { map, length };
  blockTexts.set(node, text);
  return text;
}

/** A rich text node of a document: its text nodes as `runs`, each with
 * its position in the document and its index in the text of the block. */
interface RichBlock extends Placed {
  line: number;
  lines: number;
  runs: { pos: number; at: number; length: number }[];
  text: BlockText | null;
}

function richBlocks(doc: Node): RichBlock[] {
  const lines = blockLines(doc);
  return layout(doc).blocks.map((block) => {
    const runs: RichBlock["runs"] = [];
    let at = 0;
    block.node.descendants((node, pos) => {
      if (!node.isText) return;
      const length = node.text?.length ?? 0;
      runs.push({ pos: block.pos + 1 + pos, at, length });
      at += length;
    });
    return {
      ...block,
      line: lines.get(block.node) ?? 1,
      lines: block.source.split("\n").length,
      runs,
      text:
        block.node.type.name === "sourceBlock"
          ? null
          : blockText(block.node, block.source),
    };
  });
}

const shifted = (range: CommentRange, by: number): CommentRange => ({
  ...range,
  start_line: range.start_line - by,
  end_line: range.end_line - by,
});

/** The parts of the rich text of `doc` whose source lies in `range` of
 * the text of `doc`, as positions in the document. */
export function rangeSpans(
  doc: Node,
  range: CommentRange,
): { from: number; to: number }[] {
  return richBlocks(doc).flatMap(({ line, runs, text }) => {
    const slice =
      text && renderedSlice(text.map, text.length, shifted(range, line - 1));
    if (!slice) return [];
    return runs.flatMap((run) => {
      const from = Math.max(slice[0], run.at);
      const to = Math.min(slice[1], run.at + run.length);
      return from < to
        ? [{ from: run.pos + from - run.at, to: run.pos + to - run.at }]
        : [];
    });
  });
}

/** The range of the text of `doc` that is the source of the content
 * from `from` to `to` of the document. A source block in the content
 * counts whole. Null when the content has no source. */
export function sourceRange(
  doc: Node,
  from: number,
  to: number,
): CommentRange | null {
  let start: { line: number; char: number } | undefined;
  let end: { line: number; char: number } | undefined;
  for (const block of richBlocks(doc)) {
    const { node, pos, line, runs, text, source } = block;
    if (pos + node.nodeSize <= from || pos >= to) continue;
    if (!text) {
      const last = source.split("\n").at(-1) ?? "";
      start ??= { line, char: 0 };
      end = { line: line + block.lines - 1, char: last.length };
      continue;
    }
    for (const run of runs) {
      const first = Math.max(from, run.pos) - run.pos;
      const after = Math.min(to, run.pos + run.length) - run.pos;
      if (first >= after) continue;
      const head = sourceAt(text.map, run.at + first);
      const tail = sourceAt(text.map, run.at + after - 1);
      start ??= { line: head.line + line - 1, char: head.char };
      end = { line: tail.line + line - 1, char: tail.char + 1 };
    }
  }
  return start && end
    ? {
        start_line: start.line,
        start_char: start.char,
        end_line: end.line,
        end_char: end.char,
      }
    : null;
}

/** The position in `doc` after the top-level node that contains `line`
 * of the text of `doc`: the last node that starts on or above the line.
 * Lines count from 1. */
export function positionBelow(doc: Node, line: number): number {
  let below = 0;
  for (const block of richBlocks(doc)) {
    if (block.line > line && below > 0) break;
    below = block.pos + block.node.nodeSize;
  }
  return below;
}
