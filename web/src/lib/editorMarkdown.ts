import { Node as TiptapNode } from "@tiptap/core";
import Code from "@tiptap/extension-code";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import type { Mark, Node, Schema } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import type {
  BlockContent,
  ListItem,
  PhrasingContent,
  Root,
  RootContent,
} from "mdast";
import { gfmToMarkdown } from "mdast-util-gfm";
import { type Options, toMarkdown } from "mdast-util-to-markdown";
import type { CommentRange } from "../api/types";
import { markdownParser } from "./document";
import {
  alignAt,
  opensFence,
  rangeOf,
  renderedSlice,
  sourceAt,
  type SourceMap,
  type SourcePlace,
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
  addAttributes: () => ({
    source: {
      default: "",
      parseHTML: (element) => element.getAttribute("data-source-block"),
      renderHTML: ({ source }) => ({ "data-source-block": String(source) }),
    },
  }),
  parseHTML: () => [{ tag: "div[data-source-block]" }],
  renderHTML: ({ HTMLAttributes }) => ["div", HTMLAttributes],
});

/** The extensions of the editor that define the rich text of its schema.
 * The schema also has `SourceBlock`. */
export const extensions = [
  StarterKit.configure({
    underline: false,
    code: false,
    link: { openOnClick: false },
  }),
  Code.extend({ excludes: "" }),
  TaskList,
  TaskItem.configure({ nested: true }),
];

interface Origin {
  source: string;
  gap?: { nodeAbove: Node | null; textAbove: string; textBelowLast?: string };
}

const origins = new WeakMap<Node, Origin>();

const NO_REFERENCES = new Set<number>();

class Unsupported extends Error {}

const MARKS_OUTERMOST_FIRST = [
  ["link", "link"],
  ["strong", "bold"],
  ["emphasis", "italic"],
  ["delete", "strike"],
] as const;

const markName = (mdastType: "strong" | "emphasis" | "delete") =>
  MARKS_OUTERMOST_FIRST.find(([type]) => type === mdastType)?.[1] ?? "";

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
          schema.mark(markName(node.type)).addToSet(marks),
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

function block(schema: Schema, node: RootContent): Node {
  const blocks = (nodes: RootContent[]) =>
    nodes.map((child) => block(schema, child));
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
      return schema.node("blockquote", null, blocks(node.children));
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
      const task = tasks.length > 0;
      if (task && (node.ordered || tasks.length < node.children.length))
        throw new Unsupported();
      return schema.node(
        task ? "taskList" : node.ordered ? "orderedList" : "bulletList",
        node.ordered ? { start: node.start ?? 1 } : null,
        node.children.map((child) =>
          schema.node(
            task ? "taskItem" : "listItem",
            task ? { checked: child.checked === true } : null,
            blocks(child.children),
          ),
        ),
      );
    }
    default:
      throw new Unsupported();
  }
}

function richNodeOrNull(schema: Schema, node: RootContent): Node | null {
  try {
    const made = block(schema, node);
    made.check();
    return made;
  } catch (error) {
    if (error instanceof Unsupported || error instanceof RangeError)
      return null;
    throw error;
  }
}

/** The document of the editor for the Markdown `text`, with the nodes of
 * `schema`. `references` contains the first line of each paragraph that
 * is a reference, counted from 0 (`referencesByLine`). Each of them is a
 * source block, and so is each block that has no rich text node. */
export function parseDocument(
  schema: Schema,
  text: string,
  references: { has: (line: number) => boolean } = NO_REFERENCES,
): Node {
  const tree = markdownParser.runSync(markdownParser.parse(text)) as Root;
  const nodes: Node[] = [];
  let end = 0;
  for (const child of tree.children) {
    const at = child.position;
    if (at?.start.offset === undefined || at.end.offset === undefined) continue;
    const source = text.slice(at.start.offset, at.end.offset);
    const node =
      (references.has(at.start.line - 1)
        ? null
        : richNodeOrNull(schema, child)) ??
      schema.node("sourceBlock", { source });
    origins.set(node, {
      source,
      gap: {
        nodeAbove: nodes.at(-1) ?? null,
        textAbove: text.slice(end, at.start.offset),
      },
    });
    nodes.push(node);
    end = at.end.offset;
  }
  const last = nodes.at(-1);
  const gap = last && origins.get(last)?.gap;
  if (gap) gap.textBelowLast = text.slice(end);
  const empty = schema.node("paragraph");
  if (!last)
    origins.set(empty, {
      source: "",
      gap: { nodeAbove: null, textAbove: text, textBelowLast: "" },
    });
  return schema.node("doc", null, last ? nodes : [empty]);
}

function phrasing(nodes: readonly Node[], depth = 0): PhrasingContent[] {
  const entry = MARKS_OUTERMOST_FIRST[depth];
  if (entry === undefined) {
    return nodes.map((node): PhrasingContent => {
      if (node.type.name === "hardBreak") return { type: "break" };
      const value = node.text ?? "";
      return node.marks.some((mark) => mark.type.name === "code")
        ? { type: "inlineCode", value }
        : { type: "text", value };
    });
  }
  const [type, name] = entry;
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
    else
      out.push({
        type,
        children,
        ...(type === "link" && { url: String(mark.attrs.href) }),
      } as PhrasingContent);
    i = j;
  }
  return out;
}

/** `nodes` without the white space at the start of the first text and
 * at the end of the last. The Markdown of a block cannot have it, and
 * `mdast-util-to-markdown` writes it as character references. */
function withoutOuterSpace(nodes: PhrasingContent[]): PhrasingContent[] {
  const trimmed = (at: PhrasingContent, edge: "start" | "end") => {
    if ("children" in at) {
      const inner = at.children.at(edge === "start" ? 0 : -1);
      if (inner) trimmed(inner, edge);
    } else if (at.type === "text") {
      at.value = edge === "start" ? at.value.trimStart() : at.value.trimEnd();
    }
  };
  const [first] = nodes;
  const last = nodes.at(-1);
  if (first) trimmed(first, "start");
  if (last) trimmed(last, "end");
  return nodes;
}

function mdast(node: Node): RootContent {
  const blocks = (of: Node) => of.children.map(mdast) as BlockContent[];
  switch (node.type.name) {
    case "heading":
      return {
        type: "heading",
        depth: node.attrs.level as 1 | 2 | 3 | 4 | 5 | 6,
        children: withoutOuterSpace(phrasing(node.children)),
      };
    case "blockquote":
      return { type: "blockquote", children: blocks(node) };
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
        children: node.children.map((child): ListItem => ({
          type: "listItem",
          spread: false,
          checked:
            child.type.name === "taskItem"
              ? child.attrs.checked === true
              : undefined,
          children: blocks(child),
        })),
      };
    default:
      return {
        type: "paragraph",
        children: withoutOuterSpace(phrasing(node.children)),
      };
  }
}

const TO_MARKDOWN: Options = {
  extensions: [gfmToMarkdown()],
  bullet: "-",
  emphasis: "*",
  rule: "-",
  fences: true,
};

function markdown(node: Node): string {
  if (node.type.name === "sourceBlock") return String(node.attrs.source);
  const root: Root = { type: "root", children: [mdast(node)] };
  return toMarkdown(root, TO_MARKDOWN).replace(/\n+$/, "");
}

const isEmptyParagraph = (node: Node) =>
  node.type.name === "paragraph" && node.childCount === 0;

interface Placed {
  node: Node;
  pos: number;
  source: string;
  firstLine: number;
  lastLine: number;
}

interface Layout {
  text: string;
  blocks: Placed[];
}

const layouts = new WeakMap<Node, Layout>();

function layout(doc: Node): Layout {
  const known = layouts.get(doc);
  if (known) return known;
  let text = "";
  let line = 1;
  const add = (part: string) => {
    text += part;
    for (const char of part) if (char === "\n") line++;
  };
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
    const gap = origin.gap?.nodeAbove === prev ? origin.gap : undefined;
    add(gap ? gap.textAbove : prev ? "\n\n" : "");
    const first = line;
    add(origin.source);
    blocks.push({
      node,
      pos,
      source: origin.source,
      firstLine: first,
      lastLine: line,
    });
    after = origin.gap?.textBelowLast;
    prev = node;
  });
  const made = { text: text + (after ?? (text ? "\n" : "")), blocks };
  layouts.set(doc, made);
  return made;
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
export const blockLines = (doc: Node): Map<Node, number> =>
  new Map(layout(doc).blocks.map(({ node, firstLine }) => [node, firstLine]));

/** The transaction that makes the document of `state` the document of
 * `text`. Null when the document has that text. The top-level nodes
 * above and below the part that differs stay, so a selection in them
 * stays. Each has the same source in both texts. The transaction is not
 * an edit of the reviewer: the undo history skips it, and it emits no
 * update. */
export function reconciled(
  state: EditorState,
  text: string,
  references: { has: (line: number) => boolean } = NO_REFERENCES,
): Transaction | null {
  const { doc, schema } = state;
  const { text: old, blocks: cur } = layout(doc);
  if (old === text) return null;
  const next = parseDocument(schema, text, references).children;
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
      origins.set(stays, {
        ...origin,
        gap: { ...origin.gap, nodeAbove: prev },
      });
    prev = stays;
  }
  layouts.delete(doc);
  const end = (placed: Placed) => placed.pos + placed.node.nodeSize;
  const changed = cur.slice(above, cur.length - below);
  const before = cur[above - 1];
  const from = changed[0]?.pos ?? (before ? end(before) : (cur[0]?.pos ?? 0));
  const last = changed.at(-1);
  const to = last ? end(last) : cur.length === 0 ? doc.content.size : from;
  const nodes = next.slice(above, next.length - below);
  if (nodes.length === 0 && from === 0 && to === doc.content.size)
    nodes.push(schema.node("paragraph"));
  return state.tr
    .replaceWith(from, to, nodes)
    .setMeta("addToHistory", false)
    .setMeta("preventUpdate", true);
}

interface BlockText {
  mapWithLinesFrom1: SourceMap;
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
  const visit = (at: Root | RootContent) => {
    const from = at.position?.start;
    if (
      (at.type === "text" || at.type === "inlineCode" || at.type === "code") &&
      at.position &&
      from?.offset !== undefined &&
      at.value
    ) {
      const fenced =
        at.type === "code" && opensFence(source.slice(from.offset));
      const runs = fenced
        ? fencedMap(at.value, from.line, from.column - 1)
        : (alignAt(at.value, source, at.position) ?? []);
      map.push(...runs.map((run) => ({ ...run, at: run.at + length })));
      length += at.value.length;
    }
    if ("children" in at) at.children.forEach(visit);
  };
  visit(markdownParser.parse(source));
  const text = { mapWithLinesFrom1: map, length };
  blockTexts.set(node, text);
  return text;
}

interface TextRun {
  docPos: number;
  textIndex: number;
  length: number;
}

function textRuns({ node, pos }: Placed) {
  const runs: TextRun[] = [];
  let at = 0;
  node.descendants((child, offset) => {
    if (!child.isText) return;
    const length = child.text?.length ?? 0;
    runs.push({ docPos: pos + 1 + offset, textIndex: at, length });
    at += length;
  });
  return runs;
}

const isSourceBlock = ({ node }: Placed) => node.type.name === "sourceBlock";

/** The parts of the rich text of `doc` whose source lies in `range` of
 * the text of `doc`, as positions in the document. */
export function rangeSpans(
  doc: Node,
  range: CommentRange,
): { from: number; to: number }[] {
  return layout(doc).blocks.flatMap((placed) => {
    const { node, source, firstLine, lastLine } = placed;
    if (
      isSourceBlock(placed) ||
      range.end_line < firstLine ||
      range.start_line > lastLine
    )
      return [];
    const text = blockText(node, source);
    const slice = renderedSlice(text.mapWithLinesFrom1, text.length, {
      ...range,
      start_line: range.start_line - firstLine + 1,
      end_line: range.end_line - firstLine + 1,
    });
    if (!slice) return [];
    return textRuns(placed).flatMap((run) => {
      const from = Math.max(slice[0], run.textIndex);
      const to = Math.min(slice[1], run.textIndex + run.length);
      const toDocPos = run.docPos - run.textIndex;
      return from < to ? [{ from: from + toDocPos, to: to + toDocPos }] : [];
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
  let start: SourcePlace | undefined;
  let end: SourcePlace | undefined;
  for (const placed of layout(doc).blocks) {
    const { node, pos, source, firstLine, lastLine } = placed;
    if (pos + node.nodeSize <= from || pos >= to) continue;
    if (isSourceBlock(placed)) {
      start ??= { line: firstLine, char: 0 };
      end = {
        line: lastLine,
        char: source.length - source.lastIndexOf("\n") - 1,
      };
      continue;
    }
    const text = blockText(node, source);
    for (const run of textRuns(placed)) {
      const first = Math.max(from, run.docPos) - run.docPos;
      const after = Math.min(to, run.docPos + run.length) - run.docPos;
      if (first >= after) continue;
      const head = sourceAt(text.mapWithLinesFrom1, run.textIndex + first);
      const tail = sourceAt(text.mapWithLinesFrom1, run.textIndex + after - 1);
      start ??= { line: head.line + firstLine - 1, char: head.char };
      end = { line: tail.line + firstLine - 1, char: tail.char + 1 };
    }
  }
  return start && end ? rangeOf(start, end) : null;
}
