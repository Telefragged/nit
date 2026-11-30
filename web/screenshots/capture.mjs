// Screenshot harness — renders every page/state into PNGs so agents (and
// humans) can see the UI. `npm run screenshots` from web/.
//
// Builds the app with VITE_MOCK=1 (canned fixtures, no backend), serves
// the bundle and captures against it.
//
// The bundle's server listens on a port the OS picks, so parallel runs
// (several agents, each in its own worktree) never share a port. Set
// NIT_SCREENSHOT_PORT to pin it when a stable URL is wanted.
//
// Output: <repo root>/screenshots/*.png (gitignored), or
// $NIT_SCREENSHOT_OUT_DIR when set. Each capture also writes a static
// <name>.html of the same state, ready to attach to a change in nit.
//
// Browsers come from the nix devShell ($PLAYWRIGHT_BROWSERS_PATH); the
// @playwright/test npm version is pinned to the driver version. Never run
// `playwright install` here.

import { chromium } from "@playwright/test";
import { once } from "node:events";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { clickNow, dragX, one, untilDom, untilWidth } from "../gallery/act.ts";
// The bytes behind each attachment of change 12.
import ATTACHMENT_BLOBS from "../src/api/fixtures/blobs.json" with { type: "json" };

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.env.NIT_SCREENSHOT_OUT_DIR
  ? resolve(process.env.NIT_SCREENSHOT_OUT_DIR)
  : resolve(webDir, "../screenshots");

const CONTENT_TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

/** An HTTP server for the bundle in `dir`. A path that names no file gets
 * index.html, so a deep link reaches the app's router. vite's preview()
 * does not fit: on port 0 it probes for a free port and binds it later, so
 * another process can take the port in between. */
const serve = (dir) =>
  createServer((req, res) => {
    const path = join(dir, new URL(req.url, "http://bundle").pathname);
    const file =
      existsSync(path) && statSync(path).isFile()
        ? path
        : join(dir, "index.html");
    res.writeHead(200, { "Content-Type": CONTENT_TYPES[extname(file)] });
    createReadStream(file).pipe(res);
  });

/** Every page marks its `<main>` busy until all the data it draws has
 * arrived. The repo sidebar marks itself busy the same way. No `<main>`
 * exists before the page's route has loaded. */
const untilReady = (page) =>
  untilDom(
    page,
    () =>
      !!document.querySelector("#root main") &&
      !document.querySelector('#root [aria-busy="true"]'),
  );

/** Resolves once the base-ui popup that holds the element `selector`
 * matches is open, and its opening transition has ended. A Select keeps its
 * closed popup in the DOM, so the popup must carry `data-open`. base-ui
 * sets `data-starting-style` in the render that sets `data-open`, and
 * removes it one frame later. */
const untilOpened = (page, selector) =>
  untilDom(
    page,
    (s) => {
      const popup = document.querySelector(s)?.closest("[data-open]");
      return !!popup && !popup.hasAttribute("data-starting-style");
    },
    selector,
  );

/** Resolves once a modal popup has locked the page scroll. */
const untilScrollLocked = (page) =>
  untilDom(page, () => document.body.style.overflow === "hidden");

/** Resolves once the font files for Latin text have loaded. A font that
 * loads later moves the text, so a capture loads the fonts before it
 * measures or scrolls. */
const untilFonts = (page) =>
  page.evaluate(() =>
    Promise.all(
      [...document.fonts].map((face) =>
        document.fonts.load(`${face.style} 1em ${face.family}`),
      ),
    ),
  );

/** The scroll spy highlights, in the rail, the last file section whose top
 * is at or above the sticky line. It follows a scroll one frame and one
 * render later, so a capture that scrolls waits until the highlight
 * matches the layout. */
const untilSpySettled = (page) =>
  untilDom(page, () => {
    const sections = [...document.querySelectorAll(".file-section")];
    if (sections.length === 0) return true;
    const line = parseFloat(getComputedStyle(sections[0]).scrollMarginTop) + 1;
    const path = sections
      .filter((s) => s.getBoundingClientRect().top <= line)
      .at(-1)?.dataset.diffPath;
    const selected = document.querySelector('.rail-row[aria-current="true"]');
    return (selected?.dataset.path ?? null) === (path ?? null);
  });

/** Clicks the code of the one line `locator` names, and waits until the
 * page links that line, so a following `c` comments on it. */
const linkLine = async (page, locator) => {
  await clickNow(locator);
  await untilDom(page, () => !!document.querySelector(".code.linked"));
};

/** Types `text` into the one element `locator` names. */
const fillNow = async (locator, text) => {
  await one(locator);
  await locator.fill(text, { force: true });
};

/** Clicks a context-expand button and waits for the lines it reveals. The
 * reveal waits on a read of the whole file, and its commit is the first
 * after the click that adds diff lines. */
const revealContext = async (page, button) => {
  const before = await page.locator(".code").count();
  await clickNow(button);
  await untilDom(
    page,
    (n) => document.querySelectorAll(".code").length > n,
    before,
  );
};

/** Resolves once a draft that only resolves or reopens a thread shows. The
 * fixtures seed none, so it can only be the one the capture saved. */
const untilResolutionDraft = (page) =>
  untilDom(page, () => !!document.querySelector(".comment-resolution-only"));

/** The page half of a capture's `.html`: the DOM with every stylesheet
 * inlined and every script removed. The file then renders on its own, for
 * example as a nit attachment, and nothing on it responds to input. An
 * embedded image or page and each font file that the page loaded carry
 * their content too, as a `data:` URL or a `srcdoc`, because the file has
 * no server to fetch them from. `colorScheme` is the theme of the capture.
 * The root element of the file sets `color-scheme` to it, so the file
 * shows that theme whatever the system setting of its reader. */
async function snapshot(colorScheme) {
  const fetchOk = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`snapshot: ${url} answered ${res.status}`);
    return res;
  };
  const dataUrl = async (url) => {
    const blob = await (await fetchOk(url)).blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  };
  const loaded = new Set(
    performance.getEntriesByType("resource").map((entry) => entry.name),
  );
  const sheets = [...document.styleSheets].map(async (sheet) => {
    let css = [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
    for (const [ref, path] of css.matchAll(/url\("([^"]+\.woff2)"\)/g)) {
      const url = new URL(path, sheet.href ?? location.href).href;
      if (loaded.has(url))
        css = css.replace(ref, `url("${await dataUrl(url)}")`);
    }
    return css;
  });
  const css = (await Promise.all(sheets)).join("\n");
  const doc = document.documentElement.cloneNode(true);
  // A hidden element does not render. A closed base-ui popup stays in the
  // DOM, hidden, with the measurements of its last position, and those
  // vary between runs.
  doc.querySelectorAll("[hidden]").forEach((el) => el.remove());
  // base-ui adds the attributes of a popup in an order that varies between
  // runs, so the copy lists the attributes of each element by name.
  for (const el of [doc, ...doc.querySelectorAll("*")]) {
    const attrs = [...el.attributes].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const a of attrs) el.removeAttributeNode(a);
    for (const a of attrs) el.setAttributeNode(a);
  }
  doc.style.colorScheme = colorScheme;
  doc
    .querySelectorAll(
      "script, style, link[rel=stylesheet], link[rel=modulepreload]",
    )
    .forEach((el) => el.remove());
  const style = document.createElement("style");
  style.textContent = css;
  doc.querySelector("head").append(style);
  for (const img of doc.querySelectorAll("img[src]:not([src^='data:'])"))
    img.src = await dataUrl(img.getAttribute("src"));
  for (const frame of doc.querySelectorAll("iframe[src]")) {
    frame.srcdoc = await (await fetchOk(frame.getAttribute("src"))).text();
    frame.removeAttribute("src");
  }
  return "<!doctype html>\n" + doc.outerHTML;
}

/** Scrolls the one element `locator` names to the middle of the viewport. */
const centerOn = async (page, locator) => {
  await one(locator);
  await locator.evaluate((el) => {
    el.scrollIntoView({ block: "center" });
  });
  await untilSpySettled(page);
};

/** Expands the collapsed thread whose row is `row`. A resolved thread
 * starts as one row. The row goes to the middle of the viewport first,
 * clear of the sticky bars, so the click lands on it. */
const expandThread = async (page, row) => {
  await centerOn(page, row);
  await clickNow(row);
};

/** Centers the inline thread holding `text`, points at it, and resolves
 * once the tint `selector` names shows. */
const hoverThread = async (page, text, selector) => {
  await expandAllFiles(page);
  const item = page.locator(".meta-item", { hasText: text });
  await centerOn(page, item);
  await item.hover({ force: true });
  await untilDom(page, (sel) => !!document.querySelector(sel), selector);
};

/** File sections start collapsed; captures that show diff contents open
 * them all via the rail's toggle first. */
const expandAllFiles = (page) =>
  clickNow(page.getByRole("button", { name: "Expand all" }));

const untilVersionsShown = (page, count) =>
  untilDom(
    page,
    (count) =>
      document.querySelectorAll('.version-row[aria-current="true"]').length ===
      count,
    count,
  );

const showVersion1 = async (page) => {
  await clickNow(page.getByRole("button", { name: "Document history" }));
  await clickNow(page.getByRole("button", { name: "v1 Reviewer" }));
  await untilVersionsShown(page, 1);
};

/** Opens the picker whose label is `label`, so the capture shows its
 * list. The list mounts after the click. */
const openPicker = async (page, label) => {
  await clickNow(page.getByLabel(label));
  await untilOpened(page, '[role="listbox"]');
  await untilScrollLocked(page);
};

/** Presses the option `name` in the settings popover of the diffbar cog,
 * then closes the popover. */
const applySetting = async (page, name) => {
  await clickNow(page.getByRole("button", { name: "Settings" }));
  await untilDom(page, () => !!document.querySelector('[role="dialog"]'));
  // Scoped to the popover: an option label can be part of a page button's
  // name, as "All" is of "Expand all".
  const popover = page.getByRole("dialog", { name: "Review settings" });
  await clickNow(popover.getByRole("button", { name, exact: true }));
  await page.keyboard.press("Escape");
  // A setting that is part of a read's key marks the page busy in the
  // commit that applies it, so the page is ready with the new setting
  // once it is idle after the popover closes.
  await untilDom(page, () => !document.querySelector('[role="dialog"]'));
  await untilReady(page);
};

/**
 * Page states to capture. `actions` runs after load to put the page into a
 * specific state (toggles, editors, error paths). Add an entry whenever a
 * page or significant state is added.
 */
const captures = [
  { name: "repos", path: "/" },
  {
    name: "about-release",
    path: "/",
    fullPage: false,
    actions: async (page) => {
      await clickNow(page.getByRole("button", { name: "About nit" }));
      await clickNow(page.getByLabel("Check GitHub for new releases"));
      await untilDom(page, () => !!document.querySelector(".about-dot"));
    },
  },
  // The repo dashboard: one change graph centered on main — open
  // changes ascending above the HEAD anchor, merged history descending and
  // fading below it. Repo 2 = quarry: two separate
  // stacks — one off HEAD, one forked two commits behind (the dashed "behind"
  // edge) — over a history window that includes a merge commit.
  { name: "dashboard", path: "/repos/2" },
  { name: "dashboard-light", path: "/repos/2", colorScheme: "light" },
  // Repo 1: a stack whose base is older than the shown window — its lineage
  // dangles into the "earlier history hidden" marker the canonical ref descends into.
  // The Activity column carries change 11's drafts and change 12's decision.
  { name: "change-graph-earlier", path: "/repos/1" },
  // Repo 3: one change under two tips appears once, with the lane splitting
  // above it.
  { name: "change-graph-fanout", path: "/repos/3" },
  // Repo 4: a change whose parent nit never registered. A break mark cuts
  // its edge to the fork. Two sessions' stacks sit beside it, with
  // interleaved rows.
  { name: "change-graph-break", path: "/repos/4" },
  // Repo 4 grouped by `session-id`: each session's changes run together, a
  // labelled gap above each run.
  { name: "change-graph-grouped", path: "/repos/4?group=session-id" },
  // Repo 4 narrowed to `session-id=beta`: the filter excludes the parent of the
  // change stacked on alpha's tip, so that change breaks to its fork. Beta's
  // own stack stays whole.
  {
    name: "change-graph-filtered",
    path: "/repos/4?group=session-id&value=beta",
  },
  { name: "document", path: "/documents/1" },
  { name: "document-light", path: "/documents/1", colorScheme: "light" },
  {
    name: "document-history",
    path: "/documents/1",
    fullPage: false,
    actions: async (page) => {
      await clickNow(page.getByRole("button", { name: "Document history" }));
      await untilReady(page);
    },
  },
  {
    name: "document-version",
    path: "/documents/1",
    actions: async (page) => {
      await showVersion1(page);
      await untilReady(page);
    },
  },
  {
    name: "document-diff",
    path: "/documents/1",
    actions: async (page) => {
      await showVersion1(page);
      await page.keyboard.down("Shift");
      await clickNow(page.getByRole("button", { name: "v3 Reviewer" }));
      await page.keyboard.up("Shift");
      await untilVersionsShown(page, 3);
      await untilReady(page);
    },
  },
  {
    name: "document-editor",
    path: "/documents/1",
    fullPage: false,
    actions: async (page) => {
      await clickNow(page.locator(".document-editor p").first());
      await page.keyboard.press("End");
      await page.keyboard.type(" Read the schema first.");
      await untilDom(page, () =>
        document
          .querySelector(".document-editor p")
          ?.textContent.includes("Read the schema first."),
      );
    },
  },
  {
    name: "document-toolbar",
    path: "/documents/1",
    fullPage: false,
    actions: async (page) => {
      await page.locator(".document-editor").focus();
      await page.locator(".document-editor p").nth(1).selectText();
      await untilDom(
        page,
        () => document.querySelector(".selection-toolbar") !== null,
      );
      await page.getByRole("button", { name: "Italic" }).hover();
      await untilDom(
        page,
        () => document.querySelector('[data-slot="tooltip-content"]') !== null,
      );
    },
  },
  {
    name: "document-thread",
    path: "/documents/1",
    fullPage: false,
    actions: async (page) => {
      await page.locator(".document-editor").focus();
      await page.locator(".document-page p code").first().selectText();
      await page.keyboard.press("Control+Alt+m");
      // The editor takes the focus in an effect, after the last mutation
      // of its mount.
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            const focused = () =>
              document.activeElement?.matches(".floating-panel textarea");
            const onFocus = () => {
              if (!focused()) return;
              document.removeEventListener("focusin", onFocus);
              resolve();
            };
            document.addEventListener("focusin", onFocus);
            onFocus();
          }),
      );
      await page.keyboard.type(
        "How does the store detect an earlier rotation?",
      );
      await clickNow(
        page.getByRole("button", { name: "Comment", exact: true }),
      );
      await untilDom(
        page,
        () => document.querySelector(".floating-panel .thread") !== null,
      );
    },
  },
  {
    name: "document-edited",
    path: "/documents/1",
    actions: async (page) => {
      await page.locator(".document-editor").focus();
      await page.keyboard.press("Control+End");
      await page.keyboard.type(
        "## The test\nThe second use of one token fails.\n",
      );
      await page.evaluate(() => {
        const data = new DataTransfer();
        data.setData(
          "text/plain",
          "http://127.0.0.1:8877/changes/11?revision=1&file=tests%2Frotation.rs&line=13-15",
        );
        document
          .querySelector(".document-editor")
          .dispatchEvent(
            new ClipboardEvent("paste", { clipboardData: data, bubbles: true }),
          );
      });
      await untilReady(page);
      await clickNow(page.getByRole("button", { name: "Send to author" }));
      await untilDom(
        page,
        () => !!document.querySelector(".review-bar button:disabled"),
      );
      // A full-page capture draws each sticky header where the scroll
      // position puts it.
      await page.evaluate(() => {
        window.scrollTo(0, 0);
      });
    },
  },
  // Change 11 at rev1 against base: the open r0 threads are ported, one to
  // its shifted lines and one to its file.
  {
    name: "review-ported",
    path: "/changes/11?against=base",
    actions: expandAllFiles,
  },
  // The same range with the "All" ported setting: the resolved r0 thread
  // shows at its shifted line too.
  {
    name: "review-ported-all",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await applySetting(page, "All");
    },
  },
  // Change 11 at rev1; ?against=r0 shows the r0 → r1 interdiff.
  { name: "review-interdiff", path: "/changes/11?against=r0" },
  // The change log below the files, every row opened.
  {
    name: "review-log",
    path: "/changes/11?against=r0",
    actions: async (page) => {
      await page.evaluate(() => {
        for (const row of document.querySelectorAll(".change-log details"))
          row.open = true;
      });
    },
  },
  // Scrolled so that the change log is in view below the files. The file
  // rail stays pinned, because its last row is still above the log.
  {
    name: "review-log-scrolled",
    path: "/changes/11?against=r0",
    fullPage: false,
    actions: async (page) => {
      await page.evaluate(() => {
        const log = document.querySelector(".change-log");
        window.scrollTo(
          0,
          window.scrollY + log.getBoundingClientRect().top - innerHeight / 2,
        );
      });
    },
  },
  // The rail with the threads of store.rs opened under it.
  {
    name: "review-rail-threads",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await clickNow(
        page.getByRole("button", { name: "comments on store.rs" }),
      );
    },
  },
  // The pointer on a folder row of the rail.
  {
    name: "review-rail-folder-hover",
    path: "/changes/11?against=base",
    actions: async (page) => {
      const dir = page.locator(".rail-dir", { hasText: "src / auth" });
      await one(dir);
      await dir.hover();
    },
  },
  // The tag graph at the right of the header: the changes that share the
  // selected tag at their latest revisions, the current one highlighted.
  {
    name: "review-tag-nav",
    path: "/changes/11?against=base",
    fullPage: false,
  },
  // The tag selector open: every key the change carries, each with its
  // value at the right.
  {
    name: "review-tag-select",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await openPicker(page, "Tag");
    },
  },
  // The diff base picker open: every revision with its comment count, the
  // ones at or past the reviewed revision offered but not choosable.
  {
    name: "review-base-select",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await openPicker(page, "Diff base");
    },
  },
  // Repo 5: a twelve-change chain plus a merged and an abandoned lone
  // change. The graph scrolls in a seven-row window centered on the current
  // change, with the chain's edges running out of the window at both ends.
  {
    name: "review-tag-window",
    path: "/changes/77?against=base",
    fullPage: false,
  },
  // The same graph after "Show all": every row, the two terminal changes
  // as lone nodes below the chain.
  {
    name: "review-tag-expanded",
    path: "/changes/77?against=base",
    fullPage: false,
    actions: async (page) => {
      await clickNow(page.getByRole("button", { name: "Show all" }));
    },
  },
  {
    name: "review-full-unified",
    path: "/changes/11?against=base",
    actions: expandAllFiles,
  },
  {
    name: "review-full-unified-light",
    path: "/changes/11?against=base",
    actions: expandAllFiles,
    colorScheme: "light",
  },
  // In a window of 1600px, the lines of rotate.rs fit in one code column
  // of the split layout, and the lines of store.rs do not.
  {
    name: "review-full-auto",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await page.setViewportSize({ width: 1600, height: 900 });
      await expandAllFiles(page);
      await applySetting(page, "Auto");
    },
  },
  // Context expansion: clicks the down arrow of the first gap separator
  // that has one, to show the revealed lines and the lower count.
  {
    name: "review-expand-context",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await revealContext(page, page.locator(".hunk-row .expand-down").first());
      await untilSpySettled(page);
    },
  },
  // Trailing context: the run below the last hunk gets its own separator
  // (no `@@` header, one downward button), so a file's tail is reachable
  // too. Clicks it to reveal lines toward EOF.
  {
    name: "review-expand-context-eof",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await revealContext(
        page,
        page.locator(".hunk-row:not(:has(.hunk-header)) .expand-down"),
      );
      await untilSpySettled(page);
    },
  },
  // Attachments: their own group under the commit's files in the rail,
  // and each kind rendered in its section. The HTML page runs its script
  // inside the sandbox.
  {
    name: "review-attachments",
    path: "/changes/12?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      const plan = '[data-diff-path="/attachments/plan/rotation.md"]';
      await one(page.locator(`${plan} .rendered-markdown`));
      await page.locator(".rendered-image img").evaluate((img) => img.decode());
      const frame = await (
        await page.locator(".rendered-frame").elementHandle()
      ).contentFrame();
      // The page's script runs while the document parses, so its text is
      // final by the load event.
      await frame.waitForLoadState("load");
      const ran = await frame.evaluate(
        () => document.getElementById("js")?.textContent,
      );
      if (ran !== "scripts ran in the sandbox") {
        throw new Error(`the HTML attachment's script did not run: ${ran}`);
      }
    },
  },
  // A Markdown file of the commit in its rendered view. The view shows
  // the whole file.
  {
    name: "review-rendered",
    path: "/changes/12?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      const doc = 'section[data-diff-path="docs/auth-rotation.md"]';
      await clickNow(
        page
          .locator(doc)
          .getByRole("button", { name: "Rendered", exact: true }),
      );
      await untilDom(
        page,
        (sel) => !!document.querySelector(sel),
        `${doc} .rendered-markdown h2`,
      );
      await centerOn(page, page.locator(`${doc} .file-header`));
    },
  },
  // The same file side by side: each removed block sits left of the
  // block that replaces it.
  {
    name: "review-rendered-split",
    path: "/changes/12?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await applySetting(page, "Side-by-side");
      const doc = 'section[data-diff-path="docs/auth-rotation.md"]';
      await clickNow(
        page
          .locator(doc)
          .getByRole("button", { name: "Rendered", exact: true }),
      );
      await untilDom(
        page,
        (sel) => !!document.querySelector(sel),
        `${doc} .doc-split .doc-removed`,
      );
    },
  },
  // Collapsed-by-default file sections: only the synthetic commit message
  // starts expanded, the code files are header-only rows.
  { name: "review-files-collapsed", path: "/changes/11?against=base" },
  // A link to thread 71, resolved on r0. The setting shows open threads
  // only, but the page ports the linked thread to its r1 line, scrolls to
  // that line, and marks the thread.
  {
    name: "review-linked-thread",
    path: "/changes/11?against=base&thread=71",
    fullPage: false,
    actions: untilSpySettled,
  },
  // A link to lines 21-23 of rotate.rs: the page expands the file, scrolls
  // the first linked line into view, and tints the linked span. The pointer
  // rests on the header, so its file link shows.
  {
    name: "review-linked-lines",
    path: "/changes/11?against=base&file=src/auth/rotate.rs&line=21-23",
    fullPage: false,
    actions: async (page) => {
      await page
        .locator('section[data-diff-path="src/auth/rotate.rs"] .file-header')
        .hover();
    },
  },
  // Mixed state via a rail click: the selected file expands and is
  // scrolled to; its collapsed neighbor stays collapsed.
  {
    name: "review-files-mixed",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await clickNow(
        page.locator('.rail-row[data-path="src/auth/store.rs"] .rail-name'),
      );
      await untilSpySettled(page);
    },
  },
  // The synthetic "Commit message" file with its resolved inline thread —
  // the thread is pinned to r0, so it shows in the r0 → r1 interdiff (its
  // line 5 is a context line there), not in the base → r1 diff.
  {
    name: "review-commit-msg",
    path: "/changes/11?against=r0",
    fullPage: false,
  },
  // The resolve editor: Reply on the resolved commit-message thread opens the
  // box with the gerrit-style Resolved checkbox (defaulting to the thread's
  // state) beside Cancel / Save draft.
  {
    name: "review-resolve-editor",
    path: "/changes/11?against=r0",
    fullPage: false,
    actions: async (page) => {
      await expandThread(page, page.locator(".thread-collapsed"));
      await clickNow(page.getByRole("button", { name: "Reply" }));
      await one(page.locator(".check-label"));
    },
  },
  // Drafted thread resolution: Reopen the
  // resolved commit-message thread, then save the resolution-only draft. The
  // pending Open state, which shows as a draft, and the "Reopening this
  // thread" draft are both visible.
  {
    name: "review-resolve-drafted",
    path: "/changes/11?against=r0",
    fullPage: false,
    actions: async (page) => {
      await expandThread(page, page.locator(".thread-collapsed"));
      await clickNow(page.getByRole("button", { name: "Reopen" }));
      await clickNow(page.getByRole("button", { name: "Save draft" }));
      await untilResolutionDraft(page);
    },
  },
  // One-click Resolve: Resolve on an open thread drafts the empty
  // resolution-only draft. The thread collapses to one row that shows its
  // pending Resolved state.
  {
    name: "review-resolve-oneclick",
    path: "/changes/11?against=r0",
    actions: async (page) => {
      await expandAllFiles(page);
      await clickNow(
        page
          .locator(".thread", { hasText: "clone the pool" })
          .getByRole("button", { name: "Resolve" }),
      );
      await untilDom(page, () =>
        [...document.querySelectorAll(".thread-collapsed")].some((row) =>
          row.querySelector(".status.draft-label"),
        ),
      );
      await untilSpySettled(page);
    },
  },
  // The diffbar cog's settings popover, with the diff knobs.
  {
    name: "review-settings",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await clickNow(page.getByRole("button", { name: "Settings" }));
      await untilOpened(page, '[role="dialog"]');
    },
  },
  // The list of the page's keys, which the ? key opens.
  {
    name: "review-shortcuts",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await page.keyboard.press("?");
      await one(page.getByRole("dialog", { name: "Keyboard shortcuts" }));
      await untilOpened(page, '[role="dialog"]');
      await untilScrollLocked(page);
    },
  },
  // Side-by-side, base → r1: new-side drafts sit under the right column,
  // the old-side draft under the left.
  {
    name: "review-split",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await applySetting(page, "Side-by-side");
    },
  },
  // Side-by-side with an old-column selection: only the left (selected)
  // side highlights. The interleaved subgrid makes the selection's DOM
  // range sweep the right column's cells too, but ReviewPage's
  // data-sel-side tag blanks their ::selection so the right stays unpainted.
  {
    name: "review-split-selection",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await expandAllFiles(page);
      await applySetting(page, "Side-by-side");
      await page.evaluate(() => {
        // Select three consecutive old-side context lines within one file
        // (context lines have aligned text on both columns, so a stray
        // right-side highlight would be obvious).
        for (const grid of document.querySelectorAll(".diff-grid-split")) {
          const olds = [
            ...grid.querySelectorAll(
              '.code.context[data-side="old"] .code-text',
            ),
          ].filter((t) => t.textContent.trim().length > 3);
          if (olds.length < 3) continue;
          const range = document.createRange();
          // hljs splits a line into token spans; anchor on the code-text
          // element boundaries rather than a single text node.
          range.setStart(olds[0], 0);
          range.setEnd(olds[2], olds[2].childNodes.length);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          olds[0].scrollIntoView({ block: "center" });
          return;
        }
      });
      await untilDom(
        page,
        () => !!document.querySelector('.diff-column[data-sel-side="old"]'),
      );
      await untilSpySettled(page);
    },
  },
  // Side-by-side interdiff r0 → r1: comments pinned to r0 land under the
  // left column (FROM revision's content), drafts on r1 under the right.
  {
    name: "review-split-interdiff",
    path: "/changes/11?against=r0",
    actions: async (page) => {
      await expandAllFiles(page);
      await applySetting(page, "Side-by-side");
    },
  },
  // Rebase drift contained: in the r0 → r1 interdiff, src/auth/store.rs
  // carries the author's real edit (green/red) beside grey, uncounted lines
  // a rebase pulled in — the file count is the real edit only.
  {
    name: "review-drift",
    path: "/changes/11?against=r0",
    fullPage: false,
    actions: async (page) => {
      await expandAllFiles(page);
      await page.evaluate(() => {
        document
          .querySelector('[data-diff-path="src/auth/store.rs"]')
          ?.scrollIntoView({ block: "center" });
      });
      await untilSpySettled(page);
    },
  },
  // Scroll spy: scrolled into the middle of the third file, so its header
  // is pinned under the diffbar and the rail highlights it (expand-all
  // first, or the collapsed page has nothing to scroll into).
  {
    name: "review-scroll-spy",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await expandAllFiles(page);
      await page.evaluate(() => {
        const el = document.getElementById("file-2");
        window.scrollTo(
          0,
          window.scrollY + el.getBoundingClientRect().top - 40,
        );
      });
      await untilSpySettled(page);
    },
  },
  // Scrolled mid-file: the sticky file header must pin flush under the
  // diffbar as one opaque box (regression view for the sticky offsets in
  // styles.css — diffbar height and .file-header top must agree). Expands
  // first: a collapsed file is header-only, so nothing would pin.
  {
    name: "review-scrolled-sticky",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await expandAllFiles(page);
      await page.evaluate(() => {
        const sec = document.getElementById("file-1");
        window.scrollTo(0, sec.offsetTop + 200);
      });
      await untilSpySettled(page);
    },
  },
  // A drag of the line between the rail and the diff makes the rail 160
  // pixels wider.
  {
    name: "review-rail-resized",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await dragX(
        page,
        page.getByRole("separator", { name: "Width of the file rail" }),
        160,
        200,
      );
      await untilWidth(page, "[data-panel]:first-child", 444);
    },
  },
  // Old revision selected: full diff of r0, threads at their written lines.
  {
    name: "review-rev0",
    path: "/changes/11?revision=0",
    actions: expandAllFiles,
  },
  // Explicit interdiff picked from the base picker (no "since your
  // review" hint) — exercises pick → URL → refetch end to end.
  {
    name: "review-interdiff-picked",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await openPicker(page, "Diff base");
      await clickNow(page.getByRole("option", { name: "r0 6 comments" }));
      // The closed Select hides its positioner once the closing transition
      // has ended.
      await untilDom(
        page,
        () =>
          !!document.querySelector('[role="listbox"]')?.closest("[hidden]") &&
          !document.querySelector("[data-ending-style]"),
      );
      // data-diff-ready="r0" shows that the r0 diff read succeeded. A ready
      // page after it shows that the other reads have answered too.
      await untilDom(
        page,
        () => !!document.querySelector('[data-diff-ready="r0"]'),
      );
      await untilReady(page);
    },
  },
  {
    name: "review-selection-miss",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      // rotate.rs rewrites its line 20 — one del cell, one add cell, so a
      // sweep across the pair belongs to neither side and `c` explains
      // itself instead of drafting.
      await page.evaluate(() => {
        const cells = [
          ...document.querySelectorAll(
            '[data-diff-path="src/auth/rotate.rs"] .code',
          ),
        ];
        const code = (kind) =>
          cells
            .find((c) => c.classList.contains(kind))
            .querySelector(".code-text");
        const range = document.createRange();
        range.setStart(code("del"), 0);
        range.setEndAfter(code("add"));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await page.keyboard.press("c");
      await one(page.locator(".selection-miss"));
    },
  },
  {
    name: "review-region-editor",
    path: "/changes/12?against=base&file=/attachments/web/screenshots/flow.svg&rect=246,26,108,68",
    fullPage: false,
    actions: async (page) => {
      await untilDom(page, () => !!document.querySelector(".outline-linked"));
      await page.keyboard.press("c");
      await fillNow(
        page.locator(".floating-panel textarea"),
        "Label the arrow with the request that it stands for.",
      );
    },
  },
  {
    name: "review-element-editor",
    path: "/changes/12?against=base&file=/attachments/openapi/index.html&element=/html/body/h2",
    fullPage: false,
    actions: async (page) => {
      await untilDom(page, () => !!document.querySelector(".outline-linked"));
      await page.keyboard.press("c");
      await fillNow(
        page.locator(".floating-panel textarea"),
        "Document the error responses next to the path.",
      );
    },
  },
  {
    name: "review-draft-editor",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await linkLine(
        page,
        page.locator(".code-text", { hasText: "self.store.revoke_family" }),
      );
      await page.keyboard.press("c");
      await fillNow(
        page.locator("textarea"),
        "Should revoke_family also bump the metrics counter?",
      );
    },
  },
  // A draft on two blocks of a rendered Markdown attachment: the link
  // names both blocks' lines, and c opens the editor under the last.
  {
    name: "review-rendered-draft",
    path: "/changes/12?against=base&file=/attachments/plan/rotation.md&line=3-4",
    fullPage: false,
    actions: async (page) => {
      const plan = '[data-diff-path="/attachments/plan/rotation.md"]';
      await untilDom(
        page,
        (sel) => document.querySelectorAll(sel).length === 2,
        `${plan} .doc-block.linked`,
      );
      await page.keyboard.press("c");
      await fillNow(
        page.locator(`${plan} textarea`),
        "Should the successor keep the expiry of the token it replaces?",
      );
      await centerOn(page, page.locator(`${plan} textarea`));
    },
  },
  // A draft on one table cell of a rendered Markdown attachment: a click
  // links the cell, c opens the editor on it, and the pointer over
  // another cell outlines that cell.
  {
    name: "review-rendered-part",
    path: "/changes/12?against=base",
    fullPage: false,
    actions: async (page) => {
      await expandAllFiles(page);
      const plan = '[data-diff-path="/attachments/plan/rotation.md"]';
      await clickNow(page.locator(`${plan} td`, { hasText: "storage" }));
      await untilDom(page, () => !!document.querySelector("td.linked"));
      await page.keyboard.press("c");
      await fillNow(
        page.locator(`${plan} textarea`),
        "Should storage own the migration too?",
      );
      await centerOn(page, page.locator(`${plan} textarea`));
      await page
        .locator(`${plan} td`, { hasText: "Endpoint" })
        .hover({ force: true });
    },
  },
  // Autosize: the inline editor grows to fit a multi-line draft (useAutosize).
  {
    name: "review-autosize-editor",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await linkLine(
        page,
        page.locator(".code-text", { hasText: "self.store.revoke_family" }),
      );
      await page.keyboard.press("c");
      await fillNow(
        page.locator("textarea"),
        "Walk the family-revocation path here:\n" +
          "1. lookup() returns the presented token's row;\n" +
          "2. reuse flips the whole family to revoked in one statement;\n" +
          "3. every descendant token stops validating;\n" +
          "4. the metrics counter should bump too.\n" +
          "The editor grew to fit all of this — no inner scrollbar.",
      );
    },
  },
  // Published range threads: the multi-line selection on rotate.rs and the
  // partial-line one on the commit message. They are pinned to r0, so the
  // r0 → r1 interdiff renders them tinted on the left column.
  {
    name: "review-range-comments",
    path: "/changes/11?against=r0",
    actions: expandAllFiles,
  },
  // Markdown comment bodies: the RNG thread's author reply, its fence
  // highlighted like the diff.
  {
    name: "review-markdown-comment",
    path: "/changes/11?against=r0",
    fullPage: false,
    actions: async (page) => {
      await expandAllFiles(page);
      await expandThread(
        page,
        page.locator(".thread-collapsed", { hasText: "Locking the RNG mutex" }),
      );
      await centerOn(page, page.locator(".thread", { hasText: "ChaCha12" }));
    },
  },
  // Hovering a whole-line thread tints the line it hangs on.
  {
    name: "review-hover-line",
    path: "/changes/11?against=r0",
    fullPage: false,
    actions: (page) =>
      hoverThread(page, "Locking the RNG mutex", ".line-hover"),
  },
  // Hovering a selection thread brightens its range.
  {
    name: "review-hover-range",
    path: "/changes/11?against=r0",
    fullPage: false,
    actions: (page) =>
      hoverThread(page, "Generate-then-mark", ".comment-range-active"),
  },
  // Selecting diff text and pressing c: the inline editor opens on the
  // selection's last line with the pending range tinted "active".
  {
    name: "review-range-draft",
    path: "/changes/11?against=base",
    actions: async (page) => {
      await expandAllFiles(page);
      await page.evaluate(() => {
        const texts = [...document.querySelectorAll(".code .code-text")];
        const cell = (needle) =>
          texts.find((t) => t.textContent.includes(needle));
        // hljs splits lines into token spans; find the text node (and
        // offset) carrying the needle for a partial-line boundary.
        const point = (root, needle, atEnd) => {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let t = walker.nextNode(); t; t = walker.nextNode()) {
            const i = t.data.indexOf(needle);
            if (i >= 0) return [t, atEnd ? i + needle.length : i];
          }
          return [root, 0];
        };
        const range = document.createRange();
        range.setStart(...point(cell("if entry.rotated_at"), "entry", false));
        range.setEnd(
          ...point(cell("RotateError::ReuseDetected)"), "ReuseDetected", true),
        );
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await page.keyboard.press("c");
      await fillNow(
        page.locator("textarea"),
        "This whole reuse branch deserves its own unit test.",
      );
    },
  },
  // Commenting on the OLD column of an interdiff: r0 → r1 side-by-side. A
  // click on the pre-change signature (left column) and then c open the
  // editor there, and the editor anchors a new-side comment on r0
  // (lib/comments).
  {
    name: "review-old-side-draft",
    path: "/changes/11?against=r0",
    actions: async (page) => {
      await expandAllFiles(page);
      await applySetting(page, "Side-by-side");
      await linkLine(
        page,
        page.locator('.code[data-side="old"] .code-text', {
          hasText: "pub fn rotate",
        }),
      );
      await page.keyboard.press("c");
      await fillNow(
        page.locator("textarea"),
        "The pre-change signature returned Token directly — flag old callers.",
      );
    },
  },
  // Review modal opened via `a`, which drafts a decision: the three verdicts
  // plus Abandon, with the cover message typed key by key (not fill, which
  // replaces content) so a leaked shortcut keystroke would show up.
  {
    name: "review-modal",
    path: "/changes/11?against=base",
    fullPage: false,
    actions: async (page) => {
      await page.keyboard.press("a");
      await untilOpened(page, '[role="dialog"]');
      await untilScrollLocked(page);
      const cover = page.getByPlaceholder(
        "Cover message (saved with your decision)…",
      );
      await one(cover);
      await cover.pressSequentially(
        "Nice cleanup — two nits inline, otherwise ready.",
      );
    },
  },
  // A change with a draft decision (change 12, seeded request_changes): the
  // bottom bar shows the draft chip and an enabled "Submit", and the
  // modal pre-fills the draft decision (✎ on Request changes) + its message.
  {
    name: "review-draft-decision",
    path: "/changes/12",
    fullPage: false,
    actions: async (page) => {
      await clickNow(page.getByRole("button", { name: "Review", exact: true }));
      await one(page.getByRole("dialog", { name: "Review", exact: true }));
      await untilOpened(page, '[role="dialog"]');
      await untilScrollLocked(page);
    },
  },
  // Rename + binary file in one diff.
  {
    name: "review-binary-rename",
    path: "/changes/12",
    actions: expandAllFiles,
  },
];

const CAPTURE_LIMIT_MS = 60_000;

/** Returns the result of `work`, or rejects when `work` runs past
 * CAPTURE_LIMIT_MS. */
async function withinLimit(work) {
  let timer;
  const hung = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`still running after ${CAPTURE_LIMIT_MS} ms`)),
      CAPTURE_LIMIT_MS,
    );
  });
  try {
    return await Promise.race([work, hung]);
  } finally {
    clearTimeout(timer);
  }
}

/** Renders `cap` in a new context of `browser`, and writes its PNG and its
 * HTML snapshot. Each capture gets a context of its own, so captures that
 * run at the same time share no storage. */
async function capture(browser, baseUrl, cap) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: cap.colorScheme ?? "dark",
    reducedMotion: "reduce",
  });
  // No single wait has a time limit. Each wait ends on the event that
  // produces its state, and withinLimit bounds a hung capture as a whole.
  context.setDefaultTimeout(0);
  const page = await context.newPage();
  // The fixtures date their entries from the current time. A fixed clock
  // gives each entry the same date in every run.
  await page.clock.setFixedTime(new Date("2026-01-01T12:00:00Z"));
  await page.route("**/api/attachments/**", (route) => {
    const hash = new URL(route.request().url()).pathname.split("/")[3];
    const blob = ATTACHMENT_BLOBS[hash];
    return blob
      ? route.fulfill({
          contentType: blob.contentType,
          body: blob.body,
        })
      : route.fulfill({ status: 404 });
  });
  const errors = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto(baseUrl + cap.path, { waitUntil: "load" });
  await untilFonts(page);
  await untilReady(page);
  if (cap.actions) await cap.actions(page);
  // Before the full-page style below, so the snapshot keeps the review
  // bar fixed as the page has it.
  writeFileSync(
    resolve(outDir, `${cap.name}.html`),
    await page.evaluate(snapshot, cap.colorScheme ?? "dark"),
  );
  // Fixed elements repeat confusingly in full-page captures; pin the
  // review bar to the end of the document instead. Viewport captures
  // keep it fixed so bar + modal render as they really stack.
  if (cap.fullPage ?? true) {
    await page.addStyleTag({
      content: ".review-bar { position: static !important; }",
    });
  }
  const file = resolve(outDir, `${cap.name}.png`);
  // The file rail animates its hover styles with CSS transitions.
  // `disabled` ends each running transition at its last frame, so no
  // capture shows one halfway.
  await page.screenshot({
    path: file,
    fullPage: cap.fullPage ?? true,
    animations: "disabled",
  });
  console.log(
    `captured ${cap.name}.png${errors.length ? `  PAGE ERRORS: ${errors.join("; ")}` : ""}`,
  );
  if (errors.length) process.exitCode = 1;
  await context.close();
}

async function main() {
  const bundle = mkdtempSync(join(tmpdir(), "nit-screenshots-"));
  let server = null;

  try {
    process.env.VITE_MOCK = "1";
    await build({
      root: webDir,
      logLevel: "warn",
      build: { outDir: bundle, emptyOutDir: true },
    });
    server = serve(bundle).listen(
      Number(process.env.NIT_SCREENSHOT_PORT ?? 0),
      "127.0.0.1",
    );
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    mkdirSync(outDir, { recursive: true });

    // Chromium's namespace sandbox can't nest inside the nix build sandbox
    // (no user namespaces, no writable /dev/shm); the `web-screenshots`
    // check sets NIT_SCREENSHOT_NO_SANDBOX to drop both. Never set it for
    // host runs — it removes a real privilege boundary around page content.
    const browser = await chromium.launch({
      args: [
        // With partial raster, the edge pixels of some boxes differ from
        // one run to the next.
        "--disable-partial-raster",
        ...(process.env.NIT_SCREENSHOT_NO_SANDBOX
          ? ["--no-sandbox", "--disable-dev-shm-usage"]
          : []),
      ],
      timeout: 0,
    });
    const queue = [...captures];
    await Promise.all(
      Array.from({ length: availableParallelism() }, async () => {
        for (let cap = queue.shift(); cap; cap = queue.shift()) {
          try {
            await withinLimit(capture(browser, baseUrl, cap));
          } catch (err) {
            err.message = `capture ${cap.name}: ${err.message}`;
            throw err;
          }
        }
      }),
    );

    await browser.close();
    console.log(`done → ${outDir}`);
  } finally {
    server?.close();
    rmSync(bundle, { recursive: true, force: true });
  }
}

main().catch((err) => {
  // process.exit() drops buffered stderr on a pipe, so exit only once the
  // write has flushed.
  process.stderr.write(`${err?.stack ?? err}\n`, () => process.exit(1));
});
