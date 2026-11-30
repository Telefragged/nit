import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import FloatingPanel from "./diff/FloatingPanel";

const GAP_BELOW_TEXT = 6;

export default function FloatingComment({
  leaving,
  onLeft,
  onPressOutside,
  children,
}: {
  leaving: boolean;
  onLeft: () => void;
  onPressOutside: (press: MouseEvent) => void;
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
    if (leaving) return;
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
    <div className="floating-comment-origin" ref={attach}>
      <div
        className={`place-panel${leaving ? " leaving" : ""}`}
        ref={place}
        hidden
        onAnimationEnd={({ target, currentTarget }) => {
          if (leaving && target === currentTarget) onLeft();
        }}
      >
        <FloatingPanel onPressOutside={onPressOutside}>
          {placed ? children : null}
        </FloatingPanel>
      </div>
    </div>
  );
}
