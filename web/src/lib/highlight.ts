// Syntax highlighting for diff lines and comment code fences. A diff's
// language comes from the file extension; unknown extensions are skipped
// silently.

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import fsharp from "highlight.js/lib/languages/fsharp";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import nix from "highlight.js/lib/languages/nix";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("fsharp", fsharp);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("nix", nix);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

const EXT_LANG: Record<string, string> = {
  sh: "bash",
  bash: "bash",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  csx: "csharp",
  css: "css",
  fs: "fsharp",
  fsx: "fsharp",
  fsi: "fsharp",
  go: "go",
  toml: "ini",
  ini: "ini",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  json: "json",
  md: "markdown",
  nix: "nix",
  py: "python",
  rs: "rust",
  sql: "sql",
  ts: "typescript",
  tsx: "typescript",
  html: "xml",
  xml: "xml",
  yml: "yaml",
  yaml: "yaml",
};

export function languageFor(path: string): string | null {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return null;
  return EXT_LANG[path.slice(dot + 1).toLowerCase()] ?? null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Highlight any span — a single diff line or a whole fenced block — to an
 * HTML string; unknown/null languages fall back to escaped text.
 */
export function highlight(text: string, language: string | null): string {
  // hljs.highlight writes an error to the console for an unregistered
  // language on every call, and a code block calls this once per line.
  if (!language || !hljs.getLanguage(language)) return escapeHtml(text);
  try {
    return hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(text);
  }
}

/** A run of characters of a highlighted text that has classes. */
export interface Token {
  from: number;
  to: number;
  className: string;
}

/** The tokens of `text` in `language`, in order. Characters outside
 * every token have no class. */
export function tokens(text: string, language: string | null): Token[] {
  const tpl = document.createElement("template");
  tpl.innerHTML = highlight(text, language);
  const all: Token[] = [];
  let offset = 0;
  const visit = (node: Node, className: string) => {
    for (const child of node.childNodes) {
      if (child instanceof Element) {
        visit(child, `${className} ${child.className}`.trim());
        continue;
      }
      const length = child.textContent?.length ?? 0;
      if (className && length > 0)
        all.push({ from: offset, to: offset + length, className });
      offset += length;
    }
  };
  visit(tpl.content, "");
  return all;
}

/**
 * Wrap the text range [start, end) of a highlighted line in
 * `<span class="{className}">`. Offsets are into the raw line text;
 * walking the rendered DOM keeps entity escaping and hljs token spans
 * intact, splitting the mark across token boundaries. Repeated
 * application stacks marks (text offsets are invariant under added
 * tags), so overlapping ranges simply nest.
 */
export function markTextRange(
  html: string,
  start: number,
  end: number,
  className: string,
): string {
  if (start >= end) return html;
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    texts.push(n as Text);
  }
  let offset = 0;
  for (const node of texts) {
    const nodeStart = offset;
    offset += node.data.length;
    const from = Math.max(start, nodeStart) - nodeStart;
    const to = Math.min(end, offset) - nodeStart;
    if (from >= to) continue;
    const span = document.createElement("span");
    span.className = className;
    span.textContent = node.data.slice(from, to);
    const frag = document.createDocumentFragment();
    if (from > 0) frag.append(node.data.slice(0, from));
    frag.append(span);
    if (to < node.data.length) frag.append(node.data.slice(to));
    node.replaceWith(frag);
  }
  return tpl.innerHTML;
}
