import { type RefObject, useLayoutEffect } from "react";
import { type Box, toastRoom } from "@/lib/toastPlace";

/** What a toast never covers: a message field with its Send, what a dialog asks to write and its buttons, a request still open. */
const KEPT = '[data-keep-clear], [role=dialog] textarea, [data-request-state="open"]';
const CLIPS = ["auto", "scroll", "hidden", "clip"];
const MARGIN = 16;
/** The attributes that move something, or tell a request that opens or is answered; not the text, which an agent writes all along. */
const WATCHED = ["class", "style", "hidden", "open", "data-request-state"];
/** Between two measures of the page. */
const PACE_MS = 100;

/**
 * Places the stack of toasts where it covers none of that, and again at each change of the page. Watched
 * only while one shows.
 */
export function useToastPlace(stack: RefObject<HTMLElement | null>, showing: boolean) {
  useLayoutEffect(() => {
    const element = stack.current;
    if (!showing || !element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = -PACE_MS;
    const place = () => {
      timer = undefined;
      last = performance.now();
      const { clientWidth, clientHeight } = document.documentElement;
      const right = clientWidth - MARGIN;
      const column = { left: right - element.offsetWidth, top: MARGIN, right, bottom: clientHeight - MARGIN };
      const [latest, oldest] = [element.firstElementChild, element.lastElementChild];
      if (!latest || !oldest) return;
      const height = latest.getBoundingClientRect().bottom - oldest.getBoundingClientRect().top;
      const room = toastRoom(column, height, keptBoxes());
      const cut = height > room.bottom - room.top;
      element.toggleAttribute("data-cut", cut);
      // Written only when it changes: the page's changes are watched, these too.
      const style = { bottom: `${clientHeight - room.bottom}px`, maxHeight: cut ? `${room.bottom - room.top}px` : "" };
      if (element.style.bottom !== style.bottom || element.style.maxHeight !== style.maxHeight) Object.assign(element.style, style);
    };
    const changed = () => void (timer ??= setTimeout(place, Math.max(0, last + PACE_MS - performance.now())));
    place();
    const changes = new MutationObserver(changed);
    changes.observe(document.body, { subtree: true, childList: true, attributeFilter: WATCHED });
    window.addEventListener("resize", changed);
    window.addEventListener("scroll", changed, true);
    return () => {
      clearTimeout(timer);
      changes.disconnect();
      window.removeEventListener("resize", changed);
      window.removeEventListener("scroll", changed, true);
    };
  }, [showing]);
}

/** The boxes of what is to be left in sight; behind a dialog, nothing is in reach. */
function keptBoxes(): Box[] {
  const dialog = [...document.querySelectorAll("[aria-modal=true]")].at(-1);
  return [...(dialog ?? document).querySelectorAll(KEPT)].flatMap((element) => shownBox(element) ?? []);
}

/** The part of an element that shows: a view kept mounted behind another has none, nor what was scrolled away. */
function shownBox(element: Element): Box | null {
  if (window.getComputedStyle(element).visibility === "hidden") return null;
  let { left, top, right, bottom } = element.getBoundingClientRect();
  for (let around = element.parentElement; around; around = around.parentElement) {
    if (!CLIPS.includes(window.getComputedStyle(around).overflowY)) continue;
    const clip = around.getBoundingClientRect();
    [left, top, right, bottom] = [Math.max(left, clip.left), Math.max(top, clip.top), Math.min(right, clip.right), Math.min(bottom, clip.bottom)];
  }
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}
