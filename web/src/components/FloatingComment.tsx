import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { placeWithin } from "../lib/place";

const GAP = 6;

/** The panel of a comment, below the text that the comment is on, or
 * above it when the page has no room below. `rects` returns the boxes of
 * that text in the viewport. The place follows the height of the panel,
 * and the page scrolls to show the whole panel when that height changes.
 * The panel fades in. With `leaving`, it fades out, and then calls
 * `onLeft`. */
export default function FloatingComment({
  rects,
  leaving,
  onLeft,
  children,
}: {
  rects: () => DOMRect[];
  leaving: boolean;
  onLeft: () => void;
  children: ReactNode;
}) {
  const origin = useRef<HTMLDivElement>(null);
  const place = useRef<HTMLDivElement>(null);
  const shownHeight = useRef(0);
  const [placed, setPlaced] = useState(false);
  const attach = useCallback((element: HTMLDivElement | null) => {
    origin.current = element;
    setPlaced(element !== null);
  }, []);
  const [, placeAgain] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!place.current) return;
    const observer = new ResizeObserver(placeAgain);
    observer.observe(place.current);
    return () => {
      observer.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    const page = origin.current?.parentElement;
    if (leaving || !origin.current || !place.current || !page) return;
    const texts = rects();
    place.current.hidden = texts.length === 0;
    if (texts.length === 0) return;
    const height = place.current.offsetHeight;
    const below = Math.max(...texts.map((text) => text.bottom)) + GAP;
    const above = Math.min(...texts.map((text) => text.top)) - GAP - height;
    const { top, bottom } = page.getBoundingClientRect();
    const hasRoomAboveOnly = below + height > bottom && above >= top;
    placeWithin(
      origin.current,
      place.current,
      Math.min(...texts.map((text) => text.left)),
      hasRoomAboveOnly ? above : below,
    );
    if (height !== shownHeight.current)
      place.current.scrollIntoView({ block: "nearest" });
    shownHeight.current = height;
  });
  return (
    <div className="floating-origin" ref={attach}>
      <div
        className={`place-panel floating${leaving ? " leaving" : ""}`}
        ref={place}
        hidden
        onAnimationEnd={({ target, currentTarget }) => {
          if (leaving && target === currentTarget) onLeft();
        }}
      >
        <aside className="floating-panel">{placed ? children : null}</aside>
      </div>
    </div>
  );
}
