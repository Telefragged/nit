import { type ReactNode, useEffect, useRef } from "react";

/** The panel that floats below the place that its threads and its editor
 * are on. `onPressOutside` receives each press outside the panel: that
 * press is how the panel closes. */
export default function FloatingPanel({
  onPressOutside,
  children,
}: {
  onPressOutside: (press: MouseEvent) => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const onClick = (press: MouseEvent) => {
      if (panel.current && !press.composedPath().includes(panel.current))
        onPressOutside(press);
    };
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("click", onClick);
    };
  }, [onPressOutside]);
  return (
    <aside className="floating-panel" ref={panel}>
      {children}
    </aside>
  );
}
