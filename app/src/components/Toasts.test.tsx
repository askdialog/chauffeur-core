import { expect, spyOn } from "bun:test";
import { act } from "react";
import { domTest } from "@/test/dom";

const file = import.meta.path;

type Lines = [top: number, bottom: number];

/** What a toast that a message reached leaves it to grow by. */
const FOUR_LINES = 76;

/**
 * A window of 900 × 560 where a toast is 38 px high and each selector's element takes these lines, from
 * edge to edge. Returns how many times one of these elements was measured.
 */
function layOut(lines: Record<string, Lines>): () => number {
  let measured = 0;
  for (const [side, size] of [["clientWidth", 900], ["clientHeight", 560]] as const) {
    Object.defineProperty(document.documentElement, side, { configurable: true, value: size });
  }
  Object.defineProperty(window.HTMLElement.prototype, "offsetWidth", { configurable: true, value: 380 });
  window.Element.prototype.getBoundingClientRect = function (this: Element) {
    const own = Object.entries(lines).find(([selector]) => this.matches(selector))?.[1];
    if (own) measured++;
    const [top, bottom] = this.matches("[role=status]") ? [0, 38] : (own ?? [0, 0]);
    return { left: 0, right: 900, top, bottom } as never;
  };
  return () => measured;
}

domTest("a toast leaves the message field and Send in sight, and a request that opens under it", file, async ({ render, until }) => {
  const { Toasts } = await import("@/App");
  const { ComposerBox } = await import("./chat/ChatPanel");
  const { toast, useToasts } = await import("@/state/toasts");
  layOut({ "[data-keep-clear]": [440, 560], "[data-request-state]": [250, 436] });
  const page = (request: "open" | "answered" | null) =>
    render(
      <>
        <Toasts />
        {request && <div data-request-state={request} />}
        <ComposerBox
          draftKey="c1"
          working={false}
          placeholder="Message the agent…"
          commandsFor={{ workspaceId: "w1", agent: "claude" }}
          connectorSetup={false}
          onSend={async () => {}}
          onInterrupt={() => {}}
          controls={null}
        />
      </>,
    );
  useToasts.setState({ toasts: [] });
  await page(null);
  await act(async () => toast("Copied"));
  const stack = document.querySelector<HTMLElement>("[data-global-feedback]")!;
  const send = document.querySelector('button[title^="Send"]')!;
  expect(send.closest("[data-keep-clear]")).not.toBeNull();
  const above = `${560 - 440 + 8}px`;
  expect(stack.style.bottom).toBe(above);
  await page("open");
  await until(() => stack.style.bottom === `${560 - 250 + 8}px`);
  await page("answered");
  await until(() => stack.style.bottom === above);
});

domTest("a toast that a message reaches goes four lines up, and stays there while one writes them", file, async ({ render, until }) => {
  const { Toasts } = await import("@/App");
  const { toast, useToasts } = await import("@/state/toasts");
  const lines: Record<string, Lines> = { form: [440, 560] };
  const measured = layOut(lines);
  // The DOM of the tests lays nothing out: what watches the field is told of its new size.
  const watching = new Map<Element, () => void>();
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: () => void) {}
    observe(element: Element) { watching.set(element, this.callback); }
    disconnect() { watching.clear(); }
  } as never;
  useToasts.setState({ toasts: [] });
  await render(<><Toasts /><form data-keep-clear><div contentEditable /></form></>);
  await act(async () => toast("Could not create it", "error"));
  const stack = document.querySelector<HTMLElement>("[data-global-feedback]")!;
  const write = async (top: number) => {
    const before = measured();
    lines.form = [top, 560];
    watching.get(document.querySelector("form")!)?.();
    await until(() => measured() > before);
  };
  expect(stack.style.bottom).toBe(`${560 - 440 + 8}px`);
  await write(421);
  const above = `${560 - 421 + 8 + FOUR_LINES}px`;
  expect(stack.style.bottom).toBe(above);
  await write(345);
  expect(stack.style.bottom).toBe(above);
  await write(440);
  expect(stack.style.bottom).toBe(above);
  await write(326);
  expect(stack.style.bottom).toBe(`${560 - 326 + 8 + FOUR_LINES}px`);
});

domTest("behind a dialog nothing is in reach: only its buttons are left in sight", file, async ({ render, until }) => {
  const { Toasts } = await import("@/App");
  const { Modal } = await import("./ui");
  const { toast, useToasts } = await import("@/state/toasts");
  layOut({ "main [data-keep-clear]": [100, 560], "[role=dialog] [data-keep-clear]": [460, 504] });
  const page = (open: boolean) =>
    render(
      <>
        <main><form data-keep-clear /></main>
        <Toasts />
        <Modal open={open} title="Create" onClose={() => {}} footer={<button>Create</button>}>
          Its name
        </Modal>
      </>,
    );
  useToasts.setState({ toasts: [] });
  await page(false);
  await act(async () => toast("Could not create it", "error"));
  const stack = document.querySelector<HTMLElement>("[data-global-feedback]")!;
  expect(stack.style.bottom).toBe(`${560 - 100 + 8}px`);
  await page(true);
  await until(() => stack.style.bottom === `${560 - 460 + 8}px`);
});

domTest("the first message of a new workspace is left in sight as well as its dialog's buttons", file, async ({ render }) => {
  const { Toasts } = await import("@/App");
  const { client, openCreate } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  const { toast, useToasts } = await import("@/state/toasts");
  const rpc = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "settings.get") return { linear: { enabled: false }, workspaces: {} };
    if (method === "commands.list") return { commands: [] };
    return {};
  });
  // No room for a toast between the message and the buttons.
  layOut({ "[role=dialog] textarea": [172, 440], "[role=dialog] [data-keep-clear]": [460, 504] });
  useToasts.setState({ toasts: [] });
  try {
    openCreate();
    await render(<><Toasts /><CreateWorkspaceDialog /></>);
    await act(async () => toast("Copied"));
    expect(document.querySelector<HTMLElement>("[data-global-feedback]")!.style.bottom).toBe(`${560 - 172 + 8}px`);
  } finally {
    rpc.mockRestore();
  }
});

domTest("while a toast shows, what an agent writes measures nothing, and what moves the page is measured at most every 100 ms", file, async ({ render, until }) => {
  const { Toasts } = await import("@/App");
  const { toast, useToasts } = await import("@/state/toasts");
  const measured = layOut({ "[data-keep-clear]": [440, 560], "[data-request-state=open]": [250, 430] });
  await render(<><Toasts /><p>The</p><div data-request-state="answered" /><form data-keep-clear /></>);
  useToasts.setState({ toasts: [] });
  await act(async () => toast("Copied"));
  const stack = document.querySelector<HTMLElement>("[data-global-feedback]")!;
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  await wait(150);
  const before = measured();
  expect(before).toBeGreaterThan(0);
  const words = document.querySelector("p")!.firstChild as Text;
  for (let word = 0; word < 10; word++) {
    words.data += " word";
    await wait(20);
  }
  expect(measured()).toBe(before);
  const began = performance.now();
  for (let step = 0; step < 15; step++) {
    document.querySelector("p")!.className = `step-${step}`;
    await wait(20);
  }
  await wait(120);
  // The field alone is measured each time.
  expect(measured() - before).toBeLessThanOrEqual(Math.ceil((performance.now() - began) / 100));
  // The last change is never left out.
  document.querySelector("[data-request-state]")!.setAttribute("data-request-state", "open");
  await until(() => stack.style.bottom === `${560 - 250 + 8}px`);
});
