// Splits a Markdown file into the blocks that the review page renders, and
// tags the parts inside them that a comment can anchor to.

import type { Element, ElementContent, Root, RootContent, Text } from "hast";
import { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import type { CommentRange, Line, Side } from "../api/types";
import type { LineOrRange } from "./comments";
import type { Lines } from "./diffLink";
import { remarkDetails } from "./markdownDetails";
import { sideText } from "./rendered";
import {
  alignText,
  formatSourceMap,
  renderedSlice,
  type SourceMap,
  type SourcePlace,
} from "./sourceMap";

/** One block of a rendered Markdown file: a top-level element, or one
 * item of a top-level list. */
export interface Block {
  /** The element to render. An item renders inside a list of its own. */
  node: Element;
  /** Whether the block comes from source lines, so that a comment can
   * anchor to it. False for an element with no source lines, such as the
   * list of footnotes. */
  fromSource: boolean;
  /** The first and last source line of the block. */
  lines: Lines;
  /** The length of the block's last source line, where a comment that
   * ends on the block ends. */
  endChar: number;
  /** The parts that the page can show as linked or as hovered: the block
   * itself first, then the parts inside it, in document order. */
  parts: Part[];
  /** The texts of the block that a selection maps to source, in document
   * order. None for a block that does not come from source lines. */
  texts: SourceText[];
}

interface SourceText {
  node: Element;
  map: SourceMap;
  text: Text;
}

/** A part of a block that the page can show as linked or as hovered:
 * the block itself, with no `node`, or an element inside it. */
export interface Part {
  node?: Element;
  /** The first and last source line of the part. */
  lines: Lines;
  /** For a table cell, the characters of its content on its line, the
   * end exclusive. */
  chars?: [number, number];
}

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkDetails)
  .use(remarkRehype);

const classesOf = (el: Element) =>
  [el.properties.className ?? []].flat().map(String);

/** The block elements of `tree`, top-level lists split into their items.
 * remark-rehype puts a newline text node between elements. */
function* blockNodes(tree: Root): Generator<Element> {
  for (const node of tree.children) {
    if (node.type !== "element") continue;
    if (node.tagName !== "ul" && node.tagName !== "ol") {
      yield node;
      continue;
    }
    const items = node.children.filter(
      (c): c is Element => c.type === "element" && c.tagName === "li",
    );
    const first = Number(node.properties.start ?? 1);
    for (const [i, item] of items.entries()) {
      yield {
        ...node,
        position: item.position,
        properties: {
          ...node.properties,
          start: node.tagName === "ol" ? first + i : undefined,
          className: [
            ...classesOf(node),
            ...(i < items.length - 1 ? ["doc-item"] : []),
          ],
        },
        children: [item],
      };
    }
  }
}

/** The elements inside a block that a comment can anchor to on their own,
 * besides the block itself. */
const PARTS = new Set(["li", "tr", "th", "td"]);

/** Sets the data attributes of a part: its source lines as `data-part`,
 * `data-start` and `data-end`, the length of its last line as
 * `data-end-char`, and for a table cell the range of its content's
 * characters as `data-chars` (lib/selection). */
function tag(el: Element, part: Part, lines: readonly string[]) {
  const [start, end] = part.lines;
  el.properties.dataPart = "";
  el.properties.dataStart = start;
  el.properties.dataEnd = end;
  el.properties.dataEndChar = lines[end - 1]?.length ?? 0;
  if (part.chars) el.properties.dataChars = part.chars.join("-");
}

/** Tags each part inside `node`, and adds it to `parts`. The code of a
 * code block becomes one tagged `span.code-line` per line, with the
 * fence's language as `data-lang`. */
function tagParts(
  node: Element,
  lines: readonly string[],
  parts: Part[],
  texts: SourceText[],
) {
  const pos = node.position;
  const code = node.children.find(
    (c): c is Element => c.type === "element" && c.tagName === "code",
  );
  const text = code?.children[0];
  if (pos && node.tagName === "pre" && code && text?.type === "text") {
    // The opening fence is the line above the code. Indented code has
    // no fence.
    const fenced = /^[\s>]*(```|~~~)/.test(lines[pos.start.line - 1] ?? "");
    const first = pos.start.line + (fenced ? 1 : 0);
    const lang = classesOf(code)
      .find((c) => c.startsWith("language-"))
      ?.slice("language-".length);
    code.children = text.value
      .replace(/\n$/, "")
      .split("\n")
      .flatMap((value, i): ElementContent[] => {
        const text: Text = { type: "text", value };
        const line: Element = {
          type: "element",
          tagName: "span",
          properties: { className: ["code-line"], dataLang: lang },
          children: [text],
        };
        const n = first + i;
        const part = { node: line, lines: [n, n] as Lines };
        tag(line, part, lines);
        parts.push(part);
        const source = lines[n - 1] ?? "";
        const map = source.endsWith(value)
          ? [{ at: 0, line: n, char: source.length - value.length }]
          : alignText(value, source, { line: n, char: 0 });
        line.properties.dataSource = formatSourceMap(map);
        texts.push({ node: line, map, text });
        return [line, { type: "text", value: "\n" }];
      });
    return;
  }
  for (const child of node.children) {
    if (child.type !== "element") continue;
    const at = child.position;
    if (at && (PARTS.has(child.tagName) || node.tagName === "blockquote")) {
      const part: Part = { node: child, lines: [at.start.line, at.end.line] };
      if (child.tagName === "th" || child.tagName === "td") {
        // A cell's span starts and ends on its pipes.
        const first = child.children.at(0)?.position?.start ?? at.start;
        const last = child.children.at(-1)?.position?.end ?? at.end;
        part.chars = [first.column - 1, last.column - 1];
      }
      tag(child, part, lines);
      parts.push(part);
    }
    tagParts(child, lines, parts, texts);
  }
}

const isCodeLine = (el: Element) => classesOf(el).includes("code-line");

function mapTexts(node: Element, source: string, texts: SourceText[]) {
  const mapped = (text: Text) => {
    const at = text.position;
    if (at?.start.offset === undefined) return undefined;
    return alignText(text.value, source.slice(at.start.offset, at.end.offset), {
      line: at.start.line,
      char: at.start.column - 1,
    });
  };
  const [only, ...rest] = node.children;
  const map = only?.type === "text" && rest.length === 0 && mapped(only);
  if (only?.type === "text" && map) {
    node.properties.dataSource = formatSourceMap(map);
    texts.push({ node, map, text: only });
    return;
  }
  node.children = node.children.map((child) => {
    if (child.type === "element") mapTexts(child, source, texts);
    const map = child.type === "text" && mapped(child);
    if (child.type !== "text" || !map) return child;
    const span: Element = {
      type: "element",
      tagName: "span",
      properties: { dataSource: formatSourceMap(map) },
      children: [child],
    };
    texts.push({ node: span, map, text: child });
    return span;
  });
}

/** Passes every URL through react-markdown's filter, which drops a
 * `javascript:` link. Markdown without raw HTML puts a URL only in a
 * link's `href` and an image's `src`. */
function filterUrls(node: Root | RootContent) {
  if (node.type === "element") {
    for (const key of ["href", "src"]) {
      const url = node.properties[key];
      if (url !== undefined)
        node.properties[key] = defaultUrlTransform(String(url));
    }
  }
  if ("children" in node) node.children.forEach(filterUrls);
}

/** Parses `text` into its blocks, in source order. The file comes from
 * the author, so the only HTML in the result is a collapsible group
 * (`remarkDetails`). */
export function parseBlocks(text: string): Block[] {
  const tree = processor.runSync(processor.parse(text));
  filterUrls(tree);
  const lines = text.split("\n");
  const blocks: Block[] = [];
  for (const node of blockNodes(tree)) {
    const pos = node.position;
    const start = pos?.start.line ?? 0;
    let end = pos?.end.line ?? 0;
    // An unclosed code fence runs to the end of the file, past its last
    // line of text.
    while (end > start && !lines[end - 1]) end--;
    const endChar = lines[end - 1]?.length ?? 0;
    const parts: Part[] = [{ lines: [start, end] }];
    const texts: SourceText[] = [];
    tagParts(node, lines, parts, texts);
    if (pos) mapTexts(node, text, texts);
    blocks.push({
      node,
      fromSource: pos !== undefined,
      lines: [start, end],
      endChar,
      parts,
      texts,
    });
  }
  return blocks;
}

/** Whether lines `start` through `end` lie outside `block`'s lines. */
export const outside = (
  { lines: [first, last] }: Block,
  start: number,
  end: number,
) => end < first || start > last;

/** The part of `block` to show as linked for the linked `span`: the part
 * with exactly its lines and characters, or else the block itself.
 * Undefined when the span lies outside the block. */
export function linkedPart(
  block: Block,
  span: { start: number; end: number; chars?: [number, number] },
): Part | undefined {
  if (!block.fromSource || outside(block, span.start, span.end)) {
    return undefined;
  }
  const same = (part: Part) =>
    part.lines[0] === span.start &&
    part.lines[1] === span.end &&
    part.chars?.join("-") === span.chars?.join("-");
  return block.parts.find(same) ?? block.parts[0];
}

/** The innermost part of `block` that covers all of `at` that lies
 * inside the block, or else the block itself. Undefined when `at` lies
 * outside the block. A part without characters covers its lines whole. */
export function coveringPart(block: Block, at: LineOrRange): Part | undefined {
  let [sl, sc, el, ec] =
    "line" in at
      ? [at.line, 0, at.line, Infinity]
      : [
          at.range.start_line,
          at.range.start_char,
          at.range.end_line,
          at.range.end_char,
        ];
  if (outside(block, sl, el)) return undefined;
  const [first, last] = block.lines;
  if (sl < first) [sl, sc] = [first, 0];
  if (el > last) [el, ec] = [last, Infinity];
  const covers = ({ lines: [start, end], chars }: Part) => {
    const [from, to] = chars ?? [0, Infinity];
    return (
      (start < sl || (start === sl && from <= sc)) &&
      (el < end || (el === end && ec <= to))
    );
  };
  return block.parts.filter(covers).at(-1) ?? block.parts[0];
}

/** The classes of the rendered text that a hovered thread, or the open
 * editor, covers. */
export const MARK_CLASSES = ["comment-range", "comment-range-active"];

function edited(node: Element, edit: (el: Element) => Element): Element {
  const own = edit(node);
  const children = own.children.map((child) =>
    child.type === "element" ? edited(child, edit) : child,
  );
  const changed = children.some((child, i) => child !== own.children[i]);
  return changed ? { ...own, children } : own;
}

const withClasses = (el: Element, classes: readonly string[]): Element =>
  classes.length === 0
    ? el
    : {
        ...el,
        properties: {
          ...el.properties,
          className: [...classesOf(el), ...classes],
        },
      };

const span = (className: string[], children: ElementContent[]): Element => ({
  type: "element",
  tagName: "span",
  properties: { className },
  children,
});

/** The range of the source that the text of a thread is, to mark in the
 * rendered text of a block. A mark without a thread is the hovered
 * range. */
export interface RangeMark {
  range: CommentRange;
  thread?: string;
}

const markClasses = (mark: RangeMark) =>
  mark.thread === undefined ? MARK_CLASSES : ["thread-mark"];

interface Slice {
  slice: [number, number];
  mark: RangeMark;
}

const withCodeMark = (el: Element, { slice, mark }: Slice): Element => ({
  ...el,
  properties: {
    ...el.properties,
    dataMark: `${slice[0]}-${slice[1]}`,
    dataMarkClass: markClasses(mark).join(" "),
    dataThreadMark: mark.thread,
  },
});

function withTextMarks(el: Element, text: Text, slices: Slice[]): Element {
  const { value } = text;
  const edges = [
    ...new Set([0, value.length, ...slices.flatMap(({ slice }) => slice)]),
  ].sort((a, b) => a - b);
  const children = edges.flatMap((from, i): ElementContent[] => {
    const to = edges[i + 1] ?? from;
    if (to === from) return [];
    const piece: Text = { type: "text", value: value.slice(from, to) };
    const covering = slices
      .filter(({ slice: [start, end] }) => start <= from && to <= end)
      .map(({ mark }) => mark);
    if (covering.length === 0) return [piece];
    const marked = span([...new Set(covering.flatMap(markClasses))], [piece]);
    marked.properties.dataThreadMark = covering.find(
      (mark) => mark.thread,
    )?.thread;
    return [marked];
  });
  return { ...el, children };
}

/** The element of `block` to render, and the part to show as hovered.
 * The element of `linked` has the class `linked`. When `marked` is a
 * range, the text of the block in the range is marked. If no text of the
 * block lies in the range, the part that covers the range is hovered.
 * The hovered part has the class `line-hover`. The text in the range of
 * each of `marks` has the classes of that mark. */
export function markedElement(
  block: Block,
  linked: Part | undefined,
  marked: Part | CommentRange | undefined,
  marks: readonly RangeMark[] = [],
): { node: Element; hovered: Part | undefined } {
  const range = marked && "start_line" in marked ? marked : undefined;
  const all = range ? [{ range }, ...marks] : marks;
  const slices = new Map<Element, { text: Text; slices: Slice[] }>();
  let inRange = false;
  for (const { node, map, text } of all.length > 0 ? block.texts : []) {
    const here = all.flatMap((mark): Slice[] => {
      const slice = renderedSlice(map, text.value.length, mark.range);
      return slice ? [{ slice, mark }] : [];
    });
    if (here.length > 0) slices.set(node, { text, slices: here });
    inRange ||= here.some(({ mark }) => mark.range === range);
  }
  const part = range
    ? inRange
      ? undefined
      : coveringPart(block, { range })
    : (marked as Part | undefined);
  if (!linked?.node && !part?.node && slices.size === 0) {
    return { node: block.node, hovered: part };
  }
  const node = edited(block.node, (el) => {
    const own = withClasses(
      el,
      [
        el === linked?.node && "linked",
        el === part?.node && "line-hover",
      ].filter((c) => typeof c === "string"),
    );
    const mark = slices.get(el);
    const [first] = mark?.slices ?? [];
    if (!mark || !first) return own;
    return isCodeLine(el)
      ? withCodeMark(own, first)
      : withTextMarks(own, mark.text, mark.slices);
  });
  return { node, hovered: part };
}

/** A text that a diff removed, and the place in the new source where
 * it was. */
export interface Deletion {
  at: SourcePlace;
  text: string;
}

/** The element of `block` with the changes of a diff inside its text.
 * The rendered text whose source lies in one of `inserted` is in a
 * `span.doc-inserted`. Each of `deleted` is a `span.doc-deleted` with
 * its text, before the first rendered character at or after its place.
 * A deletion after every character goes after the last text. */
export function changedElement(
  block: Block,
  inserted: readonly CommentRange[],
  deleted: readonly Deletion[],
): Element {
  const last = block.texts.at(-1);
  const cuts = deleted.flatMap(({ at, text }) => {
    const rest = {
      start_line: at.line,
      start_char: at.char,
      end_line: Infinity,
      end_char: Infinity,
    };
    for (const { node, map, text: rendered } of block.texts) {
      const slice = renderedSlice(map, rendered.value.length, rest);
      if (slice) return [{ node, at: slice[0], text }];
    }
    return last ? [{ node: last.node, at: last.text.value.length, text }] : [];
  });
  const texts = new Map(block.texts.map((text) => [text.node, text]));
  return edited(block.node, (el) => {
    const source = texts.get(el);
    if (!source) return el;
    const { value } = source.text;
    const slices = inserted.flatMap((range) => {
      const slice = renderedSlice(source.map, value.length, range);
      return slice ? [slice] : [];
    });
    const points = cuts.filter((cut) => cut.node === el);
    if (slices.length === 0 && points.length === 0) return el;
    const edges = [
      ...new Set([
        0,
        value.length,
        ...slices.flat(),
        ...points.map((cut) => cut.at),
      ]),
    ].sort((a, b) => a - b);
    const children = edges.flatMap((from, i): ElementContent[] => {
      const here = points.filter((cut) => cut.at === from);
      const to = edges[i + 1] ?? from;
      const piece: Text = { type: "text", value: value.slice(from, to) };
      const inside = slices.some(([start, end]) => start <= from && to <= end);
      return [
        ...here.map((cut) =>
          span(["doc-deleted"], [{ type: "text", value: cut.text }]),
        ),
        ...(to === from
          ? []
          : [inside ? span(["doc-inserted"], [piece]) : piece]),
      ];
    });
    return { ...el, children };
  });
}

/** The block that shows a thread on source line `line`: the last block
 * that starts at or before it, or the first block for a line above every
 * block. Undefined when no block has source lines. */
export function blockAt(blocks: readonly Block[], line: number) {
  // A binary search for the first block past `line`. The footnotes, the
  // only blocks without source lines, come last.
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const b = blocks[mid];
    if (b?.fromSource && b.lines[0] <= line) lo = mid + 1;
    else hi = mid;
  }
  const found = blocks[Math.max(lo - 1, 0)];
  return found?.fromSource ? found : undefined;
}

/** A row of a rendered Markdown file. */
export type DocRow =
  /** A block that the diff leaves as it was, on `side`. `old` is the old
   * side's block with the same lines, when the file has both sides. */
  | { side: Side; same: Block; old?: Block }
  /** A run of changed blocks: the old side's version, then the new
   * side's. */
  | { removed: Block[]; added: Block[] };

/** A Markdown file rendered for the diff on screen. */
export interface RenderedDoc {
  old: Block[];
  new: Block[];
  rows: DocRow[];
  /** The changed blocks that only a rebase changed, with none of the
   * author's edits. */
  drift: Set<Block>;
}

/** The blocks that `row` shows, each with its side, the old side first. */
export const rowBlocks = (row: DocRow): [Side, Block][] =>
  "same" in row
    ? [
        ...(row.old ? [["old", row.old] satisfies [Side, Block]] : []),
        [row.side, row.same],
      ]
    : [
        ...row.removed.map((b): [Side, Block] => ["old", b]),
        ...row.added.map((b): [Side, Block] => ["new", b]),
      ];

const other = (side: Side): Side => (side === "old" ? "new" : "old");

/** Renders a file from all of its diff lines. A file with one side
 * renders that side, `only`, with no changes. Otherwise a block changes
 * when the diff adds or removes one of its lines, or changes the block
 * that its lines match on the other side. A changed collapsible group is
 * open, so that its changes show. */
export function renderDoc(lines: readonly Line[], only?: Side): RenderedDoc {
  const parse = (side: Side) =>
    only === other(side) ? [] : parseBlocks(sideText(lines, side));
  const doc: RenderedDoc = {
    old: parse("old"),
    new: parse("new"),
    rows: [],
    drift: new Set(),
  };
  if (only) {
    doc.rows = doc[only].map((same) => ({ side: only, same }));
    return doc;
  }

  // Where each line sits in the diff, whether the diff adds or removes
  // it, whether the author did, and the line of context that it matches
  // on the other side.
  const pos = {
    old: new Map<number, number>(),
    new: new Map<number, number>(),
  };
  const edited = { old: new Set<number>(), new: new Set<number>() };
  const authored = { old: new Set<number>(), new: new Set<number>() };
  const match = {
    old: new Map<number, number>(),
    new: new Map<number, number>(),
  };
  for (const [i, line] of lines.entries()) {
    if (line.old !== undefined) pos.old.set(line.old, i);
    if (line.new !== undefined) pos.new.set(line.new, i);
    const mark = (side: Side, n: number | undefined) => {
      if (n === undefined) return;
      edited[side].add(n);
      if (!line.drift) authored[side].add(n);
    };
    if (line.kind === "del") mark("old", line.old);
    if (line.kind === "add") mark("new", line.new);
    if (
      line.kind === "context" &&
      line.old !== undefined &&
      line.new !== undefined
    ) {
      match.old.set(line.old, line.new);
      match.new.set(line.new, line.old);
    }
  }
  /** The block whose own lines hold line `n` of `side`. */
  const holder = (side: Side, n: number) => {
    const b = blockAt(doc[side], n);
    return b && n <= b.lines[1] ? b : undefined;
  };
  /** The blocks that hold one of `lines`, on each side. */
  const blocksOf = (lines: Record<Side, Set<number>>) => ({
    old: new Set([...lines.old].map((n) => holder("old", n))),
    new: new Set([...lines.new].map((n) => holder("new", n))),
  });
  const editedBlocks = blocksOf(edited);
  const authoredBlocks = blocksOf(authored);
  /** The other side's blocks that the lines of `block` match. */
  const partners = (side: Side, { lines: [start, end] }: Block) => {
    const found = new Set<Block>();
    for (let n = start; n <= end; n++) {
      const m = match[side].get(n);
      const b = m === undefined ? undefined : holder(other(side), m);
      if (b) found.add(b);
    }
    return [...found];
  };
  /** Whether `block` is one of `blocks`, or its lines match one of them
   * on the other side. */
  const touches = (
    blocks: Record<Side, Set<Block | undefined>>,
    side: Side,
    block: Block,
  ) =>
    blocks[side].has(block) ||
    partners(side, block).some((b) => blocks[other(side)].has(b));
  const changed = (side: Side, block: Block) =>
    block.fromSource && touches(editedBlocks, side, block);

  // The new side's blocks, and the old side's changed ones, in diff
  // order. A removed block goes before an added block at the same place.
  const items = [
    ...doc.old
      .filter((block) => changed("old", block))
      .map((block) => ({ side: "old" as const, block })),
    ...doc.new.map((block) => ({ side: "new" as const, block })),
  ].map((item) => ({
    ...item,
    at: pos[item.side].get(item.block.lines[0]) ?? Infinity,
  }));
  items.sort(
    (a, b) =>
      a.at - b.at || (a.side === b.side ? 0 : a.side === "old" ? -1 : 1),
  );

  for (const { side, block } of items) {
    if (side === "new" && !changed("new", block)) {
      doc.rows.push({ side, same: block, old: partners("new", block)[0] });
      continue;
    }
    let run = doc.rows.at(-1);
    if (run === undefined || !("removed" in run)) {
      run = { removed: [], added: [] };
      doc.rows.push(run);
    }
    if (block.node.tagName === "details") block.node.properties.open = true;
    (side === "old" ? run.removed : run.added).push(block);
    if (!touches(authoredBlocks, side, block)) doc.drift.add(block);
  }
  return doc;
}

/** What a rendered diff shows in place of its rows: a row with its
 * index, or a run of hidden rows, `from` through `to`. */
type ShownRow = { index: number; row: DocRow } | { from: number; to: number };

/** The unchanged rows that a rendered diff shows on each side of a
 * change. */
const CONTEXT = 1;

/** The rows of `rows` that a rendered diff shows, in order, with each run
 * of the others hidden in its place.
 *
 * A row shows when it changes, when it is at most `CONTEXT` rows from a
 * change, or when `keep` holds for it. A file with no changed row
 * shows every row. */
export function shownRows(
  rows: readonly DocRow[],
  keep: (row: DocRow, index: number) => boolean,
): ShownRow[] {
  const changed = (row: DocRow) => !("same" in row);
  if (!rows.some(changed)) return rows.map((row, index) => ({ index, row }));
  const near = (i: number) =>
    rows.slice(Math.max(0, i - CONTEXT), i + CONTEXT + 1).some(changed);
  const out: ShownRow[] = [];
  for (const [index, row] of rows.entries()) {
    if (near(index) || keep(row, index)) {
      out.push({ index, row });
      continue;
    }
    const run = out.at(-1);
    if (run && "to" in run) run.to = index;
    else out.push({ from: index, to: index });
  }
  return out;
}
