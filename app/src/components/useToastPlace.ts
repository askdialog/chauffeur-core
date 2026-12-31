import { type RefObject, useLayoutEffect } from "react";
import { type Box, type Kept, toastRoom } from "@/lib/toastPlace";

/** What a toast never covers: a message field with its Send, what a dialog asks to write and its buttons, a request still open. */
const KEPT = '[data-keep-clear], [role=dialog] textarea, [data-request-state="open"]';
const CLIPS = ["auto", "scroll", "hidden", "clip"];
const MARGIN = 16;
/** The attributes that move something, or tell a request that opens or is answered; not the text, which an agent writes all along. */
const WATCHED = ["class", "style", "hidden", "open", "data-request-state"];
/** Between two measures of the page. */
const PACE_MS = 100;

/**
 * Places the stack of toasts where it covers none of that, and again at each change of the page: only to
 * uncover something while the same things show, wherever is best once one comes or goes. Watched only
 * while a toast shows.
 */
export function useToastPlace(stack: RefObject<HTMLElement | null>, showing: boolean) {
  useLayoutEffect(() => {
    const element = stack.current;
    if (!showing || !element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = -PACE_MS;
    let held: { bottom: number; by: Element[] } | undefined;
    const place = () => {
      timer = undefined;
      last = performance.now();
      const { clientWidth, clientHeight } = document.documentElement;
      const right = clientWidth - MARGIN;
      const column = { left: right - element.offsetWidth, top: MARGIN, right, bottom: clientHeight - MARGIN };
      const [latest, oldest] = [element.firstElementChild, element.lastElementChild];
      if (!latest || !oldest) return;
      const height = latest.getBoundingClientRect().bottom - oldest.getBoundingClientRect().top;
      const kept = keptInSight();
      const by = kept.map(({ element }) => element);
      const same = held?.by.length === by.length && held.by.every((element, i) => element === by[i]);
      if (!same) {
        sizes.disconnect();
        by.forEach((element) => sizes.observe(element));
      }
      const room = toastRoom(column, height, kept, same ? held?.bottom : undefined);
      held = { bottom: room.bottom, by };
      const cut = height > room.bottom - room.top;
      element.toggleAttribute("data-cut", cut);
      // Written only when it changes: the page's changes are watched, these too.
      const style = { bottom: `${clientHeight - room.bottom}px`, maxHeight: cut ? `${room.bottom - room.top}px` : "" };
      if (element.style.bottom !== style.bottom || element.style.maxHeight !== style.maxHeight) Object.assign(element.style, style);
    };
    const changed = () => void (timer ??= setTimeout(place, Math.max(0, last + PACE_MS - performance.now())));
    // What one writes in a field changes no element of the page, only its size.
    const sizes = new ResizeObserver(changed);
    place();
    const changes = new MutationObserver(changed);
    changes.observe(document.body, { subtree: true, childList: true, attributeFilter: WATCHED });
    const resized = () => {
      held = undefined;
      changed();
    };
    window.addEventListener("resize", resized);
    window.addEventListener("scroll", changed, true);
    return () => {
      clearTimeout(timer);
      sizes.disconnect();
      changes.disconnect();
      window.removeEventListener("resize", resized);
      window.removeEventListener("scroll", changed, true);
    };
  }, [showing]);
}

/** What is to be left in sight, with its box; behind a dialog, nothing is in reach. */
function keptInSight(): (Kept & { element: Element })[] {
  const dialog = [...document.querySelectorAll("[aria-modal=true]")].at(-1);
  return [...(dialog ?? document).querySelectorAll(KEPT)].flatMap((element) => {
    const box = shownBox(element);
    // The chat's field alone grows with its text (ComposerEditor); the others scroll.
    return box ? [{ ...box, element, grows: element.querySelector("[contenteditable=true]") !== null }] : [];
  });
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
