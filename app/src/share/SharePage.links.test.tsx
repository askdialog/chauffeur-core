import { expect, spyOn, test } from "bun:test";
import type { ShareSnapshot } from "@chauffeur/protocol";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { api } from "./api";
import { SharePage } from "./SharePage";

const me = { name: "Reader", email: "reader@example.com" };
const owner = { name: "Owner", email: "owner@example.com" };
const snapshot: ShareSnapshot = {
  id: "abcdef01", title: "Design", me, owner, reviewers: [], people: [me, owner], files: [],
  comments: [], unread_mentions: [], viewers: [], online: true,
  canvas: {
    chat: "chat", dir: "", unsorted: [],
    pages: [
      { name: "Home", sections: [{ title: "Home", screens: [{ file: "home.html", width: 300, height: 300 }] }] },
      { name: "Sign in", sections: [{ title: "Sign in", screens: ["empty.html", "error.html"].map(file => ({ file, width: 390, height: 844 })) }] },
    ],
  },
};

/** The reviewer page opened at `url`, until `check` has looked at it. */
async function opened(url: string, check: () => void | Promise<void>) {
  const browser = new Window({ url });
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen = () => {};
    onmessage = () => {};
    send() {}
    close() {}
  }
  class SizeObserver {
    constructor(readonly resize: () => void) {}
    observe(el: HTMLElement) {
      Object.defineProperties(el, { clientWidth: { value: 1200, configurable: true }, clientHeight: { value: 800, configurable: true } });
      this.resize();
    }
    disconnect() {}
  }
  const globals = { document: browser.document, window: browser, location: browser.location, history: browser.history, navigator: browser.navigator,
    PointerEvent: browser.PointerEvent, matchMedia: browser.matchMedia.bind(browser), ResizeObserver: SizeObserver, WebSocket: Socket, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const who = spyOn(api, "me").mockResolvedValue(me);
  const read = spyOn(api, "snapshot").mockResolvedValue(snapshot);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<SharePage />));
    await check();
  } finally {
    await act(() => root.unmount());
    who.mockRestore();
    read.mockRestore();
    await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const selected = () => document.querySelector('[data-testid="canvas-selected"]')?.previousElementSibling?.textContent;
const page = () => document.querySelector('[data-testid="canvas-page"]')?.textContent;
const toast = () => document.querySelector('[data-testid="share-toast"]')?.textContent;

test("a screen's link opens its page with the screen selected", async () => {
  await opened("https://example.test/s/abcdef01?screen=error.html", () => {
    expect(page()).toContain("Sign in");
    expect(selected()).toBe("error.html");
    expect(toast()).toBeUndefined();
  });
});

test("a page's link opens that page, nothing selected", async () => {
  await opened("https://example.test/s/abcdef01?page=Sign+in", () => {
    expect(page()).toContain("Sign in");
    expect(selected()).toBeUndefined();
  });
});

test("a gone screen's link opens the canvas as before and says so", async () => {
  await opened("https://example.test/s/abcdef01?screen=gone.html", () => {
    expect(page()).toContain("Home");
    expect(selected()).toBeUndefined();
    expect(toast()).toContain("no longer in this design");
  });
});

test("the open share offers private reports and the operator's two policies only when configured", async () => {
  const config = spyOn(api, "config").mockResolvedValue({ web_client_id: null, site_url: null, design_url: "https://example.test", version: 1, reporting: true, terms_url: "https://example.test/terms", privacy_url: "https://example.test/privacy" });
  const send = spyOn(api, "report").mockResolvedValue(undefined);
  try {
    await opened("https://example.test/s/abcdef01", async () => {
      expect(document.querySelector("footer")?.textContent).toContain("Report");
      expect(document.querySelector('footer a[href="https://example.test/terms"]')).toBeTruthy();
      expect(document.querySelector('footer a[href="https://example.test/privacy"]')).toBeTruthy();
      await act(() => document.querySelector<HTMLButtonElement>("footer button")!.click());
      document.querySelector<HTMLSelectElement>("dialog select")!.value = "privacy";
      document.querySelector<HTMLTextAreaElement>("dialog textarea")!.value = "details";
      await act(async () => { document.querySelector("dialog form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
      expect(send).toHaveBeenCalledWith("design", "abcdef01", "privacy", "details");
      expect(document.querySelector("dialog")?.textContent).toContain("Thanks");
    });
    await opened("https://example.test/s/abcdef01?native=1", () => {
      expect(document.querySelector("footer a")).toBeNull();
      expect(document.querySelector("footer button")?.className).toContain("min-h-[44px]");
    });
    config.mockResolvedValue({ web_client_id: null, site_url: null, design_url: "https://example.test", version: 1 });
    await opened("https://example.test/s/abcdef01", () => expect(document.querySelector("footer")).toBeNull());
  } finally { config.mockRestore(); send.mockRestore(); }
});
