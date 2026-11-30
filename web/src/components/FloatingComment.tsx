import { type ReactNode, useLayoutEffect, useRef } from "react";
import FloatingPanel from "./diff/FloatingPanel";

const GAP_BELOW_TEXT = 6;

/** A `FloatingPanel` below the text that it is on: its top left corner
 * is below the bottom left corner of that text, with a small gap. The
 * text is the elements with the class `comment-range-active` in the
 * parent of the panel. The panel is not shown while the parent has no
 * such element.
 *
 * The parent renders this component before the text. `children` are the
 * editor or the thread, and `onPressOutside` is the one of the panel. */
export default function FloatingComment({
  onPressOutside,
  children,
}: {
  onPressOutside: (press: MouseEvent) => void;
  children: ReactNode;
}) {
  const origin = useRef<HTMLDivElement>(null);
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const from = origin.current?.getBoundingClientRect();
    const texts = [
      ...(origin.current?.parentElement?.querySelectorAll(
        ".comment-range-active",
      ) ?? []),
    ].map((text) => text.getBoundingClientRect());
    if (!place.current || !from) return;
    place.current.hidden = texts.length === 0;
    const left = Math.min(...texts.map((text) => text.left)) - from.left;
    const top = Math.max(...texts.map((text) => text.bottom)) - from.top;
    const rightmost = from.width - place.current.offsetWidth;
    place.current.style.top = `${top + GAP_BELOW_TEXT}px`;
    place.current.style.left = `${Math.max(0, Math.min(left, rightmost))}px`;
  });
  return (
    <div className="floating-comment-origin" ref={origin}>
      <div className="place-panel" ref={place} hidden>
        <FloatingPanel onPressOutside={onPressOutside}>
          {children}
        </FloatingPanel>
      </div>
    </div>
  );
}
