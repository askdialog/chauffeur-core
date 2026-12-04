/** Scrolls faster as the pointer approaches an edge of the workspace list. */
export function sidebarScrollStep(pointerY: number, top: number, bottom: number): number {
  if (pointerY < top || pointerY >= bottom) return 0;
  const edgeSize = Math.min(48, (bottom - top) / 2);
  const fromTop = pointerY - top;
  const fromBottom = bottom - pointerY;
  if (fromTop < edgeSize) return -Math.ceil(12 * (1 - fromTop / edgeSize));
  if (fromBottom < edgeSize) return Math.ceil(12 * (1 - fromBottom / edgeSize));
  return 0;
}
