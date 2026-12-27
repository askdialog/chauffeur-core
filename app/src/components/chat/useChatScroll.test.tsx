import { expect } from "bun:test";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ChatScrollIntent } from "@/lib/chatScroll";
import { domTest } from "@/test/dom";

const file = import.meta.path;
const ignore = () => {};

/**
 * A thread over what shows at the foot of the chat, in a browser that lays a change out as WebKit does: first with
 * the foot empty, which lowers a position past the end the taller thread then has.
 */
async function chat(render: (children: ReactNode) => Promise<void>) {
  const { act } = await import("react");
  const { useChatScroll } = await import("./useChatScroll");
  let [room, foot, height, top] = [900, 100, 2000, 1200];
  let laidOut = true;
  let resized = ignore;
  globalThis.Element = window.Element;
  globalThis.ResizeObserver = class {
    constructor(tell: () => void) { resized = tell; }
    observe() {}
    disconnect() {}
  } as never;
  const lower = (view: number) => { top = Math.max(0, Math.min(top, height - view)); };
  const layout = () => {
    if (!laidOut) lower(room);
    laidOut = true;
    lower(room - foot);
  };
  const scroller = document.createElement("div");
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => (layout(), height) },
    clientHeight: { get: () => (layout(), room - foot) },
    scrollTop: { get: () => (layout(), top), set: (to: number) => { layout(); top = to; layout(); } },
    scrollTo: { value: (to: { top: number }) => { scroller.scrollTop = to.top; } },
  });
  let grown = ignore;
  const jumping = { current: false };
  function Chat({ below }: { below: string }) {
    const thread = useRef<HTMLDivElement>(null);
    const [mounted, setMounted] = useState<HTMLElement | null>(null);
    const intent = useRef<ChatScrollIntent>({ following: true, awaitingUserScroll: false });
    grown = useChatScroll(useRef(null), mounted, jumping, useRef(null), intent, 0, { index: "LAST", align: "end" }, ignore).refresh;
    useEffect(() => { thread.current!.append(scroller); setMounted(scroller); }, []);
    return <main><div ref={thread} /><footer><p key={below}>{below}</p></footer></main>;
  }
  const tell = () => act(async () => void scroller.dispatchEvent(new window.Event("scroll")));
  const frames = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await render(<Chat below="Composer" />);
  await frames();
  const left = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  return {
    /** Px left under the reader. */
    left,
    at: () => scroller.scrollTop,
    /** Something else shows at the foot, that high; the browser tells of the scroll it made, if any, once it is drawn. */
    show: async (below: string, footHeight: number) => {
      const before = scroller.scrollTop;
      [foot, laidOut] = [footHeight, false];
      await render(<Chat below={below} />);
      if (scroller.scrollTop !== before) await tell();
    },
    /** The window is resized: where it leaves the reader in the very frame that is painted. */
    resize: (to: number) => {
      room = to;
      resized();
      return left();
    },
    scrollTo: async (to: number) => { scroller.scrollTop = to; await tell(); },
    wheel: (deltaY: number) => act(async () => void scroller.dispatchEvent(new window.WheelEvent("wheel", { deltaY } as never))),
    jumping,
    message: async () => { height += 90; await act(async () => grown()); await frames(); },
  };
}

domTest("a reader at the end is there as what shows under the thread comes, goes, or is replaced by as high, and still follows", file, async ({ render }) => {
  const { left, show, message } = await chat(render);
  expect(left()).toBe(0);
  for (const [below, height] of [["Which market first?", 400], ["Which market last?", 400], ["Composer again", 100], ["A command to allow", 260]] as const) {
    await show(below, height);
    expect([below, left()]).toEqual([below, 0]);
    await message();
    expect([below, left()]).toEqual([below, 0]);
  }
});

domTest("the window resized, a reader at the end sees it at no other place meanwhile", file, async ({ render }) => {
  const { resize } = await chat(render);
  expect([resize(600), resize(900)]).toEqual([0, 0]);
});

domTest("a reader who scrolled up, or just begins to, is not moved by what shows under the thread", file, async ({ render }) => {
  const { at, show, scrollTo, wheel, resize } = await chat(render);
  await wheel(-1);
  await show("Which market first?", 400);
  expect(at()).toBe(1100);
  await scrollTo(500);
  await show("Composer", 100);
  resize(600);
  await show("Which market last?", 400);
  expect(at()).toBe(500);
});

domTest("on their way to a message, a reader is not taken back to the end by what shows under the thread", file, async ({ render }) => {
  const { at, show, jumping } = await chat(render);
  jumping.current = true;
  await show("A command to allow", 260);
  expect(at()).toBe(1100);
});
