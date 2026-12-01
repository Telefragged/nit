import { afterEach } from "vitest";

// Each test opens with an empty browser store. A page that remembers a view
// choice, for example the diff layout or the change graph's grouping, would
// otherwise carry the choice of one test into the next.
afterEach(() => {
  localStorage.clear();
});

// jsdom has no matchMedia, so a call to matchMedia throws without this
// stub.
const ignore = () => undefined;
window.matchMedia = (media) =>
  ({
    matches: false,
    media,
    addEventListener: ignore,
    removeEventListener: ignore,
  }) as unknown as MediaQueryList;

// jsdom has no ResizeObserver. A group of resizable panels creates one.
// jsdom has no layout either, so no element ever changes its size.
window.ResizeObserver = class {
  observe = ignore;
  unobserve = ignore;
  disconnect = ignore;
};

// jsdom has no layout, so a Range has no boxes. The rich text editor
// measures the place of a position through a Range.
Range.prototype.getClientRects = () =>
  [new DOMRect()] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

// jsdom has no layout, so it has no scroll either.
Element.prototype.scrollIntoView = ignore;
