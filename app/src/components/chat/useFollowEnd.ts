import { type RefObject, useLayoutEffect } from "react";
import { afterChatScroll, type ChatScrollPosition } from "@/lib/chatScroll";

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
 * Shows a scroller on the end of its content and keeps it there as it grows, until the reader
 * scrolls up; back at the end, it follows again. Another `subject` starts on its end.
 */
export function useFollowEnd(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, subject: string) {
  useLayoutEffect(() => {
    const view = scroller.current;
    const inner = content.current;
    if (!view || !inner) return;
    const position = (): ChatScrollPosition => ({ top: view.scrollTop, height: view.scrollHeight, viewport: view.clientHeight });
    let intent = { following: true, awaitingUserScroll: false };
    let before = position();
    const follow = () => {
      if (intent.following) view.scrollTop = view.scrollHeight;
      before = position();
    };
    const scroll = () => {
      const after = position();
      intent = afterChatScroll(intent, before, after, false);
      before = after;
    };
    follow();
    view.addEventListener("scroll", scroll, { passive: true });
    // Text drawn late (a diagram, an image, a coloured block) moves the end without a render here.
    const resize = new ResizeObserver(follow);
    resize.observe(inner);
    resize.observe(view);
    const unwatch = onPageChange(inner, follow);
    return () => {
      view.removeEventListener("scroll", scroll);
      resize.disconnect();
      unwatch();
    };
  }, [scroller, content, subject]);
}
