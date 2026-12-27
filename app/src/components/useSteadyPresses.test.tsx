import { expect } from "bun:test";
import { type ReactNode, useRef } from "react";
import { domTest } from "@/test/dom";

const file = import.meta.path;

let later = 0;
const now = Date.now;
Date.now = () => now() + later;
/** Time for the user to see what moved. */
const wait = () => void (later += 1000);

/** A region of buttons, each `tops` px down its content, with a line beside it, and those a press reached. */
async function buttons(render: (children: ReactNode) => Promise<void>, on?: boolean) {
  const { act } = await import("react");
  const { useSteadyPresses } = await import("./useSteadyPresses");
  let tops: Record<string, number> = {};
  let drawn = 0;
  const sized = new Map<Element, () => void>();
  globalThis.ResizeObserver = class {
    constructor(readonly tell: () => void) {}
    observe(element: Element) { sized.set(element, this.tell); }
    disconnect() {}
  } as never;
  const pressed: string[] = [];
  const region = () => document.querySelector<HTMLElement>("[data-drawn]")!;
  window.Element.prototype.getBoundingClientRect = function (this: Element) {
    return { left: 0, top: (tops[this.textContent ?? ""] ?? 0) - region().scrollTop } as never;
  };
  function Region() {
    const ref = useRef<HTMLDivElement>(null);
    const steady = useSteadyPresses(ref, on);
    return (
      <div ref={ref} data-drawn={drawn} {...steady}>
        {Object.keys(tops).map((name) => <button key={name} onClick={() => pressed.push(name)}>{name}</button>)}
      </div>
    );
  }
  const page = (beside: string | null) => <main><Region />{beside && <p>{beside}</p>}</main>;
  return {
    /** Draws them there, the region scrolled by the browser at once when `scrolled` is given. */
    draw: async (at: Record<string, number>, scrolled?: number) => {
      tops = at;
      drawn += 1;
      if (scrolled !== undefined) region().scrollTop = scrolled;
      await render(page("Which page?"));
    },
    /** The line beside the region leaves, and moves them there; or it grows, as a browser tells once it is drawn. */
    leaveBeside: async (at: Record<string, number>) => {
      tops = at;
      await render(page(null));
    },
    growBeside: (at: Record<string, number>) => act(async () => {
      tops = at;
      sized.get(document.querySelector("main")!)?.();
    }),
    /** What tells of a scroll: it may come after the page is drawn again. */
    tellScroll: () => act(async () => void region().dispatchEvent(new window.Event("scroll"))),
    /** Whether a press on `name` reaches it. */
    press: async (name: string) => {
      const button = [...region().querySelectorAll("button")].find((b) => b.textContent === name)!;
      const before = pressed.length;
      await act(async () => void button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })));
      return pressed.length > before;
    },
  };
}

domTest("a control that moved takes no press until it can be seen there; a pixel is no move, but pixels add up", file, async ({ render }) => {
  const { draw, press } = await buttons(render);
  await draw({ Allow: 0, Stop: 20 });
  await draw({ Allow: 0, Stop: 21.5 });
  expect(await press("Stop")).toBe(true);
  await draw({ Allow: 0, Stop: 23 });
  expect([await press("Allow"), await press("Stop")]).toEqual([true, false]);
  wait();
  expect(await press("Stop")).toBe(true);
});

domTest("what the user scrolled takes a press at once, whether the page is drawn again before or after the scroll is told", file, async ({ render }) => {
  const { draw, tellScroll, press } = await buttons(render);
  await draw({ Allow: 0, Stop: 40 });
  await draw({ Allow: 0, Stop: 40 }, 30);
  await tellScroll();
  expect(await press("Stop")).toBe(true);
  // A line more above, and the browser scrolls by as much: nothing moved on the screen, then the user goes on.
  await draw({ Allow: 20, Stop: 60 }, 50);
  await draw({ Allow: 20, Stop: 60 }, 60);
  expect(await press("Stop")).toBe(true);
});

domTest("a line that leaves holds what the browser scrolls back in its place, not what stays where the user had scrolled it", file, async ({ render }) => {
  const { draw, tellScroll, press } = await buttons(render);
  await draw({ Allow: 0, Stop: 20, Deny: 40, Tick: 60 });
  document.querySelector<HTMLElement>("[data-drawn]")!.scrollTop = 30;
  await tellScroll();
  await draw({ Allow: 0, Stop: 20, Deny: 40 });
  expect(await press("Stop")).toBe(true);
  await draw({ Allow: 0, Stop: 20 }, 10);
  expect(await press("Stop")).toBe(false);
});

domTest("what leaves or grows beside a region moves what it lists as well", file, async ({ render }) => {
  const { draw, leaveBeside, growBeside, press } = await buttons(render);
  await draw({ Allow: 0 });
  await leaveBeside({ Allow: 40 });
  expect(await press("Allow")).toBe(false);
  wait();
  expect(await press("Allow")).toBe(true);
  await growBeside({ Allow: 20 });
  expect(await press("Allow")).toBe(false);
});

domTest("a region inside another that does it holds nothing of its own", file, async ({ render }) => {
  const { draw, press } = await buttons(render, false);
  await draw({ Allow: 0 });
  await draw({ Allow: 40 });
  expect(await press("Allow")).toBe(true);
});
