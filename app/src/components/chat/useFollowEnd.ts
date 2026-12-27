import { type RefObject, useLayoutEffect } from "react";
import { afterChatScroll, type ChatScrollPosition } from "@/lib/chatScroll";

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
    return () => {
      view.removeEventListener("scroll", scroll);
      resize.disconnect();
    };
  }, [scroller, content, subject]);
}
