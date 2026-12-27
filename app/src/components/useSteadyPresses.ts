import { type MouseEvent, type RefObject, useCallback, useLayoutEffect, useRef } from "react";

/** How long a control that moved, or a request that just came, is not answered: the time to see it. */
export const SETTLE_MS = 700;

/** What only unfolds is left out: a press there does nothing to regret. */
const CONTROLS = "button:not([aria-expanded]), a, input, textarea, select, [data-option]";
const REQUEST = '[data-request-state="open"]';

/** Where a control is on the screen (`left`, `top`) and in its region, however far that is scrolled (`x`, `y`), and when it last moved. */
type Place = { left: number; top: number; x: number; y: number; since: number };

/** A pixel or two is a border or a rounding. */
const near = (a: number, b: number) => Math.abs(a - b) <= 2;
const sameOnScreen = (a: Place, b: Place) => near(a.left, b.left) && near(a.top, b.top);
const sameInRegion = (a: Place, b: Place) => near(a.x, b.x) && near(a.y, b.y);

function placeOf(control: Element, region: Element): Place {
  const { left, top } = control.getBoundingClientRect();
  const place = { left, top, x: left, y: top, since: 0 };
  for (let around = control.parentElement; around; around = around === region ? null : around.parentElement) {
    place.x += around.scrollLeft;
    place.y += around.scrollTop;
  }
  return place;
}

/**
 * Keeps the second press of a double click, or one on its way, from what took the place of its target, in a
 * region where others make things come and go (the Tasks view, a child's requests or a question at the foot of a
 * chat): a control there takes no press of the pointer right after it moved, nor does a request's right after it
 * came. Scrolled, a control moved with the user. Not `on` in a region inside such another.
 */
export function useSteadyPresses(region: RefObject<HTMLElement | null>, on = true) {
  const places = useRef(new Map<Element, Place>());
  useLayoutEffect(() => {
    const root = region.current;
    if (!root || !on) return;
    const look = () => {
      const before = places.current;
      const controls = [...root.querySelectorAll(CONTROLS)].map((control) => ({ control, was: before.get(control), is: placeOf(control, root) }));
      // The user scrolls what is as it was; the browser by itself, only what changed. The place tells it, not the
      // scroll's event: WebKit draws the page again between the two.
      const scrolled = controls.length === before.size && controls.every(({ was, is }) => was && sameInRegion(was, is));
      places.current = new Map(
        controls.map(({ control, was, is }) => {
          // What drifts is told from where it was first.
          if (was && sameOnScreen(was, is)) return [control, sameInRegion(was, is) ? was : { ...was, x: is.x, y: is.y }];
          if (was && scrolled) return [control, { ...is, since: was.since }];
          return [control, { ...is, since: was || control.closest(REQUEST) ? Date.now() : 0 }];
        }),
      );
    };
    look();
    const changes = new MutationObserver(look);
    changes.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
    const sizes = new ResizeObserver(look);
    sizes.observe(root);
    // What is beside it moves it too, as it comes, goes or grows.
    const beside = root.parentElement!;
    changes.observe(beside, { childList: true });
    sizes.observe(beside);
    root.addEventListener("scroll", look, { capture: true, passive: true });
    return () => {
      changes.disconnect();
      sizes.disconnect();
      root.removeEventListener("scroll", look, true);
    };
  }, [region, on]);
  const hold = useCallback((event: MouseEvent<HTMLElement>) => {
    const control = event.target instanceof window.Element ? event.target.closest(CONTROLS) : null;
    const since = (control && places.current.get(control)?.since) ?? 0;
    // The keyboard's click (0) is on the control that has the focus, wherever that went.
    if (event.detail === 0 || Date.now() - since >= SETTLE_MS) return;
    event.preventDefault();
    event.stopPropagation();
  }, []);
  return { onMouseDownCapture: hold, onClickCapture: hold };
}

/** How far apart two presses of one double click may land, in pixels. */
const SAME_PLACE = 10;

/**
 * Keeps a press from an open request when the one before it, at the same place a moment ago, was on something
 * else: what was there left or folded, and the request took its place. For a whole conversation, whose thread
 * comes down as a request at its foot leaves: nothing in it is watched nor measured.
 */
export function useOneRequestPerPress() {
  const last = useRef<{ request: Element | null; x: number; y: number; at: number } | null>(null);
  const hold = useCallback((event: MouseEvent<HTMLElement>) => {
    // The keyboard's click (0) is on the control that has the focus, wherever that went.
    if (event.detail === 0) return;
    const request = event.target instanceof window.Element ? event.target.closest(REQUEST) : null;
    const { clientX: x, clientY: y } = event;
    const before = last.current;
    if (request && before && before.request !== request && Date.now() - before.at < SETTLE_MS && Math.hypot(x - before.x, y - before.y) <= SAME_PLACE) {
      event.preventDefault();
      event.stopPropagation();
    } else last.current = { request, x, y, at: Date.now() };
  }, []);
  return { onMouseDownCapture: hold, onClickCapture: hold };
}
