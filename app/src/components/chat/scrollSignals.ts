// What a view that keeps its reader at the end listens to: the page changing around them, and the reader going up.

/** How long an upward input keeps the end released after its last scroll event. */
export const USER_SCROLL_SETTLE_MS = 150;

/**
 * Calls `changed` each time the page changed in `area`, but for what `except` holds: before the browser tells of a
 * scroll, and before it paints. WebKit may lay a change out halfway, the old gone and the new not there yet: it takes
 * a view back to the end of what is left, and tells of it once all is in place, as if the reader had scrolled.
 */
export function onPageChange(area: Element, changed: () => void, except?: Element): () => void {
  const observer = new MutationObserver((records) => {
    if (!except || records.some(({ target }) => !except.contains(target))) changed();
  });
  observer.observe(area, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/**
 * Calls `any` for each input of the reader's that may scroll `view`, by any device and before it moves, then `up` for
 * one that goes up in it.
 */
export function onReaderInput(view: HTMLElement, up: () => void, any: () => void = () => {}): () => void {
  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    any();
    if (event.deltaY >= 0 || view.scrollTop <= 0) return;
    // A code block, table or card with its own scroll area keeps its wheel movement.
    for (let el = event.target instanceof Element ? event.target : null; el && el !== view; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(style.overflowY) &&
          (el.scrollTop > 0 || /contain|none/.test(style.overscrollBehaviorY))) return;
    }
    up();
  };
  const pointer = (event: PointerEvent) => {
    any();
    if (event.clientX >= view.getBoundingClientRect().right - 12) up();
  };
  const touch = (event: TouchEvent) => {
    any();
    if (event.touches.length === 1) up();
  };
  const key = (event: KeyboardEvent) => {
    if (event.target instanceof Element && event.target.closest("input, textarea, select, button, a, [contenteditable=true]")) return;
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
      any();
      if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) up();
    }
  };
  view.addEventListener("wheel", wheel, { passive: true });
  view.addEventListener("pointerdown", pointer);
  view.addEventListener("touchstart", touch, { passive: true });
  view.addEventListener("keydown", key);
  return () => {
    view.removeEventListener("wheel", wheel);
    view.removeEventListener("pointerdown", pointer);
    view.removeEventListener("touchstart", touch);
    view.removeEventListener("keydown", key);
  };
}
