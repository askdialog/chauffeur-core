import { expect, spyOn } from "bun:test";
import type { TerminalInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";
import { liveSession, processOf } from "@/test/liveSession";

const file = import.meta.path;
const workspace = { id: "w", slug: "w", state: "ready", worktrees: [{ id: "t", repo: "shop-web", origin: "workspace", removed: false }] } as unknown as WorkspaceInfo;

/** Terminal, with what the run commands of its workspace say; `terminals` are open already. */
async function setup(render: (node: React.ReactNode) => Promise<void>, terminals: TerminalInfo[] = []) {
  const { client, requestOutput, useApp } = await import("@/state/app");
  const { TerminalPanel } = await import("../TerminalPanel");
  const asked: string[] = [];
  spyOn(client, "call").mockImplementation((async (method: string) => {
    asked.push(method);
    if (method === "terminal.list") return { terminals };
    return method === "terminal.open" ? new Promise(() => {}) : { data: "", end_offset: 0, terminal: terminals[0] };
  }) as never);
  useApp.setState({ terminalRequest: {} });
  const live = liveSession();
  const show = () => render(<TerminalPanel workspace={workspace} session={live.session} visible inUse />);
  return {
    ...live,
    show,
    requestOutput,
    opened: () => asked.filter((method) => method === "terminal.open").length,
    tabs: () => [...document.querySelectorAll("[data-output-tab]")].map((tab) => tab.textContent),
    output: () => document.querySelector('[data-testid="script-output"]')?.textContent ?? null,
    closeKey: () => act(async () => void window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "w", code: "KeyW", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))),
  };
}

domTest("a run command's output is a tab of Terminal, read only, shown without opening a terminal", file, async ({ render }) => {
  const c = await setup(render);
  await c.list([], processOf("dev", { command: "npm run dev -- --port $CHAUFFEUR_PORT", tail: ["\x1b[32mVITE v7\x1b[0m ready"], started_at: new Date(Date.now() - 12 * 60_000).toISOString() }));
  c.requestOutput("w", "dev", true);
  await c.show();
  expect(c.tabs()).toEqual(["dev"]);
  expect(c.output()).toBe("$ npm run dev -- --port $CHAUFFEUR_PORTVITE v7 ready");
  expect(document.body.textContent).toContain("Output of dev, read only");
  expect(document.body.textContent).toContain("Started 12m ago");
  expect(document.querySelector('[data-testid="script-output"]')!.matches("[role=log][tabindex='0']")).toBe(true);
  expect(c.opened()).toBe(0);
});

domTest("with something running and no terminal open, Terminal shows what it says", file, async ({ render }) => {
  const c = await setup(render);
  await c.list([], processOf("dev"));
  await c.show();
  expect(c.output()).toContain("Waiting for output…");
  expect(c.opened()).toBe(0);
});

domTest("with nothing to show, Terminal opens a terminal", file, async ({ render }) => {
  const c = await setup(render);
  await c.show();
  expect(c.opened()).toBe(1);
});

domTest("the tab goes with a script the user stops; one that ended by itself stays until it is closed", file, async ({ render, click }) => {
  const c = await setup(render);
  await c.list([], processOf("dev"), processOf("admin", { running: false, exit_code: 1, ended_at: new Date().toISOString() }));
  c.requestOutput("w", "dev", true);
  await c.show();
  expect(c.tabs()).toEqual(["dev", "admin"]);
  // What runs is stopped from the Run button, not by closing what it says.
  await c.closeKey();
  expect(c.tabs()).toEqual(["dev", "admin"]);
  await c.list([], processOf("dev", { running: false, exit_code: 143, stopped: true }), processOf("admin", { running: false, exit_code: 1, ended_at: new Date().toISOString() }));
  expect(c.tabs()).toEqual(["admin"]);
  expect(document.body.textContent).toContain("Stopped just now, with exit code 1");
  await click('[aria-label="Close output"]');
  expect(c.tabs()).toEqual([]);
  expect(document.body.textContent).toContain("No terminal");
});
