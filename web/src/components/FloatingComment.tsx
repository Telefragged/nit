import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { placeWithin } from "../lib/place";

const GAP_BELOW_TEXT = 6;

/** The panel of a comment, below the text that the comment is on.
 * `rects` returns the boxes of that text in the viewport. The panel
 * fades in. With `leaving`, it fades out, and then calls `onLeft`. */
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
  const [placed, setPlaced] = useState(false);
  const attach = useCallback((element: HTMLDivElement | null) => {
    origin.current = element;
    setPlaced(element !== null);
  }, []);
  useLayoutEffect(() => {
    if (leaving || !origin.current || !place.current) return;
    const texts = rects();
    place.current.hidden = texts.length === 0;
    placeWithin(
      origin.current,
      place.current,
      Math.min(...texts.map((text) => text.left)),
      Math.max(...texts.map((text) => text.bottom)) + GAP_BELOW_TEXT,
    );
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
