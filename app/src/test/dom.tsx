import { test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";

export type DomTest = {
  render: (children: ReactNode) => Promise<void>;
  click: (selector: string) => Promise<void>;
  fill: (selector: string, value: string) => Promise<void>;
  until: (check: () => boolean) => Promise<void>;
};

export function domTest(name: string, file: string, run: (dom: DomTest) => Promise<void>) {
  test(name, async () => {
    const identity = `${file}#${name}`;
    if (process.env.CHAUFFEUR_DOM_TEST !== identity) {
      const pattern = `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
      const child = Bun.spawn([process.execPath, "test", file, "--test-name-pattern", pattern], {
        env: { ...process.env, CHAUFFEUR_DOM_TEST: identity },
        stdout: "pipe", stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (status !== 0) throw new Error(`${stdout}\n${stderr}`);
      return;
    }
    await withDom(run);
  }, 15_000);
}

async function withDom(run: (dom: DomTest) => Promise<void>) {
  const browser = new Window();
  const globals = {
    window: browser, document: browser.document, localStorage: browser.localStorage,
    navigator: browser.navigator, HTMLElement: browser.HTMLElement, Node: browser.Node, Event: browser.Event,
    MutationObserver: browser.MutationObserver, ResizeObserver: browser.ResizeObserver,
    requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
    cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await run({
      render: async (children) => { await act(async () => { root.render(children); }); },
      click: async (selector) => {
        const button = document.querySelector<HTMLButtonElement>(selector);
        if (!button) throw new Error(`Missing button: ${selector}`);
        await act(async () => { button.click(); });
      },
      fill: async (selector, value) => {
        const input = document.querySelector<HTMLInputElement>(selector);
        if (!input) throw new Error(`Missing input: ${selector}`);
        await act(async () => {
          const prototype = input.tagName === "TEXTAREA" ? browser.HTMLTextAreaElement.prototype : browser.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
          setter?.call(input, value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      },
      until: async (check) => {
        // Not Date: a test may hold that clock, and would then wait for ever.
        const deadline = performance.now() + 3000;
        while (!check()) {
          if (performance.now() > deadline) throw new Error(`UI did not reach the expected state: ${document.body.textContent}`);
          await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
        }
      },
    });
  } finally {
    await act(async () => { root.unmount(); });
    await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

/**
 * Tab as a browser does it, which this DOM does not: unless the page keeps the key, the focus goes to the next
 * control of the page, or to the one before.
 */
export async function pressTab(shiftKey = false) {
  await act(async () => {
    const from = document.activeElement as HTMLElement;
    if (!from.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }))) return;
    const controls = [...document.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href], [contenteditable=true], [tabindex]")]
      .filter((control) => control.tabIndex >= 0 && !control.hasAttribute("disabled"));
    controls[controls.indexOf(from) + (shiftKey ? -1 : 1)]?.focus();
  });
}

/** A key as a browser presses it, which this DOM does not: unless the page keeps it, Enter clicks the button that has the focus. */
export const press = (key: string, keys: KeyboardEventInit = {}) => act(async () => {
  const from = document.activeElement as HTMLElement;
  const kept = !from.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...keys }));
  if (key === "Enter" && !kept && from.matches("button")) from.click();
});

/** The corners of its card a line of a list takes, for the outline on it to follow them. */
export const cornersOf = (line: Element) => [
  ...(line.matches(":first-child") && /(^| )first:rounded-t-/.test(line.className) ? ["top"] : []),
  ...(line.matches(":last-child") && /(^| )last:rounded-b-/.test(line.className) ? ["bottom"] : []),
];

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
