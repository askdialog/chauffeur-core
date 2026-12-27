import { type RefObject, useLayoutEffect } from "react";
import { afterChatScroll, atChatEnd, type ChatScrollPosition } from "@/lib/chatScroll";
import { onPageChange, onReaderInput, USER_SCROLL_SETTLE_MS } from "./scrollSignals";

/**
 * Shows a scroller on the end of its content and keeps it there as it grows, until the reader
 * scrolls up; back at the end, it follows again. Another `subject` starts on its end, by identity:
 * what was opened anew is another one.
 */
export function useFollowEnd(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, subject: unknown) {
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
    let settling: ReturnType<typeof setTimeout>;
    const settle = () => {
      clearTimeout(settling);
      settling = setTimeout(() => { intent = { following: atChatEnd(position()), awaitingUserScroll: false }; }, USER_SCROLL_SETTLE_MS);
    };
    const scroll = () => {
      const after = position();
      intent = afterChatScroll(intent, before, after, false);
      before = after;
      if (intent.awaitingUserScroll) settle();
    };
    follow();
    view.addEventListener("scroll", scroll, { passive: true });
    // Let go of at once: what arrives before the view has moved would take the reader back.
    const unlisten = onReaderInput(view, () => {
      intent = { following: false, awaitingUserScroll: true };
      settle();
    });
    // Text drawn late (a diagram, an image, a coloured block) moves the end without a render here.
    const resize = new ResizeObserver(follow);
    resize.observe(inner);
    resize.observe(view);
    const unwatch = onPageChange(inner, follow);
    return () => {
      view.removeEventListener("scroll", scroll);
      unlisten();
      clearTimeout(settling);
      resize.disconnect();
      unwatch();
    };
  }, [scroller, content, subject]);
}
