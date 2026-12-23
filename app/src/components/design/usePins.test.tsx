import { expect } from "bun:test";
import type { DesignComment } from "@chauffeur/protocol";
import { act } from "react";
import { type Thread, withCapture } from "@/lib/comments";
import { domTest } from "@/test/dom";
import { usePins } from "./usePins";

const comment: DesignComment = {
  id: "c1", screen: "cart.html", author: { name: "Nadia", email: "nadia@acme.example" }, at: 1, text: "Too small",
  pin: { x: 50, y: 50, element: { selector: "#pay", text: "Pay" } },
};
const threads: Thread[] = [{ comment, replies: [], number: 1 }];
const SRC = "http://127.0.0.1:5000/s/w/c/cart.html?v=1";

/** A screen's page, answering as the daemon's capture script does. */
function page(src: string): HTMLIFrameElement {
  const answer = (message: { type: string; request: number }) => {
    const data = message.type === "chauffeur:check" ? { ...message, found: { "#pay": true } } : { ...message, element: { selector: "#pay", text: "Pay" } };
    queueMicrotask(() => window.dispatchEvent(Object.assign(new Event("message"), { data })));
  };
  return { getAttribute: () => src, contentWindow: { postMessage: answer } } as unknown as HTMLIFrameElement;
}

let pins: ReturnType<typeof usePins>;
function Canvas({ threads }: { threads: Thread[] }) {
  pins = usePins(threads);
  return null;
}

domTest("a comment put on a pictured screen waits for its page, then names the element", import.meta.path, async ({ render }) => {
  await render(<Canvas threads={[]} />);
  const element = pins.elementUnder("cart.html", 50, 50, null);
  await act(async () => pins.onFrame("cart.html", page(withCapture(SRC)), true));
  expect(await element).toEqual({ selector: "#pay", text: "Pay" });
});

domTest("a screen's pins are to be checked once for each of its versions", import.meta.path, async ({ render, until }) => {
  await render(<Canvas threads={threads} />);
  expect(pins.unchecked("cart.html", SRC)).toBe(true);
  expect(pins.unchecked("other.html", SRC)).toBe(false);
  await act(async () => pins.onFrame("cart.html", page(withCapture(SRC)), true));
  await until(() => !pins.unchecked("cart.html", SRC));
  expect(pins.unchecked("cart.html", SRC.replace("v=1", "v=2"))).toBe(true);
});
