/**
 * Whether the user can see `element` and press it: not behind a dialog or a full view, in a view put
 * away, out of reach beside an open sidebar, nor scrolled off. What covers the page while something is
 * dragged (`DragCover`) hides nothing.
 */
export function withinReach(element: Element): boolean {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  const y = (top + bottom) / 2;
  const seen = (x: number) => document.elementsFromPoint(x, y).find((one) => !one.matches("[data-drag-cover]"));
  // At both ends as well: a menu may cover the middle of it.
  return [left + 2, (left + right) / 2, right - 2].some((x) => element.contains(seen(x) ?? null));
}
