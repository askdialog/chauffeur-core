import { expect, mock, spyOn } from "bun:test";
import { act } from "react";
import type { AppState } from "@/state/app";
import { type DomTest, domTest } from "@/test/dom";
import { version } from "../../package.json";

const OPENED_KEY = "chauffeur.version.opened";

/** The app before its daemon answers. */
async function app({ render }: DomTest) {
  Object.assign(globalThis, { CSS: window.CSS });
  // Each domTest runs in a process of its own, the only one these mocks reach.
  void mock.module("@/components/WorkspaceView", () => ({ WorkspaceView: () => null }));
  const { client, useApp } = await import("@/state/app");
  spyOn(client, "start").mockImplementation(() => {});
  spyOn(client, "subscribe").mockReturnValue({ lastSeq: null, close: () => {} } as never);
  const call = spyOn(client, "call").mockImplementation((async () => ({ shares: [], agents: [], workspaces: [], later: [] })) as never);
  const retry = spyOn(client, "retry").mockImplementation(() => {});
  const { App } = await import("@/App");
  let tooLong = () => {};
  const later = globalThis.setTimeout;
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => (ms === 15_000 ? ((tooLong = run), 0) : later(run, ms))) as typeof setTimeout);
  await render(<App />);
  return {
    asked: () => call.mock.calls.map(([method]) => method as string),
    retry,
    waitTooLong: () => act(async () => tooLong()),
    show: (given: Partial<AppState>) => act(async () => useApp.setState(given)),
  };
}

const starting = () => document.querySelector<HTMLElement>('[data-testid="starting"]');
const said = () => starting()!.querySelector('[role="status"]')!.textContent;
const sidebar = () => document.querySelector("[data-sidebar]");

domTest("while Chauffeur starts, its window says so instead of an app with nothing in it", import.meta.path, async (dom) => {
  const { show } = await app(dom);
  expect(said()).toBe("Starting…");
  expect(sidebar()).toBeNull();
  expect(document.querySelector('[data-testid="connection-banner"]')).toBeNull();
  // Connected, it still has nothing to show.
  await show({ connection: { status: "open" } as never });
  expect(sidebar()).toBeNull();

  // The app is there before the screen over it goes, and can be used at once.
  await show({ workspacesLoaded: true });
  expect(sidebar()).not.toBeNull();
  expect(starting()!.className).toContain("pointer-events-none");
  await dom.until(() => !starting());
  // A daemon lost later is another matter: what one was writing stays there.
  await show({ connection: { status: "connecting", attempt: 1 } });
  expect(starting()).toBeNull();
  expect(sidebar()).not.toBeNull();
});

domTest("after an update, it says which version was installed, once", import.meta.path, async (dom) => {
  localStorage.setItem(OPENED_KEY, "0.1.0");
  const { show } = await app(dom);
  expect(said()).toBe(`Version ${version} is installed. Starting…`);
  expect(localStorage.getItem(OPENED_KEY)).toBe("0.1.0");
  await show({ workspacesLoaded: true });
  expect(localStorage.getItem(OPENED_KEY)).toBe(version);
});

domTest("the version that opened here last starts without a word of it", import.meta.path, async (dom) => {
  localStorage.setItem(OPENED_KEY, version);
  await app(dom);
  expect(said()).toBe("Starting…");
});

domTest("a start that takes too long says so, with why, and can be tried again", import.meta.path, async (dom) => {
  const { asked, retry, show, waitTooLong } = await app(dom);
  await show({ connection: { status: "connecting", attempt: 2, error: "chauffeurd did not start" } });
  expect(said()).toBe("Starting…");
  expect(starting()!.querySelector("button")).toBeNull();
  await waitTooLong();
  expect(said()).toContain("longer than usual");
  expect(starting()!.querySelector("details")!.textContent).toContain("chauffeurd did not start");
  await dom.click('[data-testid="starting"] button');
  expect(retry).toHaveBeenCalledTimes(1);

  // Connected, what is missing is the list of workspaces.
  await show({ connection: { status: "open" } as never });
  expect(asked()).not.toContain("workspace.list");
  await dom.click('[data-testid="starting"] button');
  expect(retry).toHaveBeenCalledTimes(1);
  expect(asked()).toContain("workspace.list");
});
