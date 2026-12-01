/** Puts `el` at the point (`left`, `top`) of the viewport, as an offset
 * from `origin`, its positioned ancestor. The left edge of `el` stays
 * inside the width of `origin`. */
export function placeWithin(
  origin: HTMLElement,
  el: HTMLElement,
  left: number,
  top: number,
) {
  const from = origin.getBoundingClientRect();
  const rightmost = from.width - el.offsetWidth;
  el.style.top = `${top - from.top}px`;
  el.style.left = `${Math.max(0, Math.min(left - from.left, rightmost))}px`;
}
