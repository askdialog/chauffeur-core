import { expect, type Mock, spyOn } from "bun:test";
import type { EventEnvelope, Tool } from "@chauffeur/protocol";
import { act } from "react";
import { type DomTest, domTest, press } from "@/test/dom";
import { drawn, focused, settingsWindow } from "@/test/settingsWindow";

const file = import.meta.path;
const LINEAR: Tool = { id: "linear", name: "Linear", about: "Issues and projects", status: "off", level: "write" };
const SENTRY: Tool = { id: "sentry", name: "Sentry", about: "Errors and performance", status: "off", level: "write" };
const SIGN_IN = "https://linear.example/authorize";

const line = (id = "linear") => document.querySelector(`[data-setting="tool-${id}"]`)!;
const says = (id?: string) => line(id).querySelector('[role="status"]')?.textContent;
const buttons = (id?: string) => [...line(id).querySelectorAll("button")].map((button) => [button.textContent, button.getAttribute("aria-label")]);

/** The settings at the section, the daemon telling `tools`; `told` has it tell others. */
async function opened(dom: DomTest, tools: Tool[], { link = "agent-tools", answers = {}, beside }: { link?: string; answers?: Record<string, unknown>; beside?: React.ReactNode } = {}) {
  const { client, startApp, useApp } = await import("@/state/app");
  const native = await import("@/lib/native");
  const { useToasts } = await import("@/state/toasts");
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const browser = spyOn(native, "openExternal").mockResolvedValue(undefined);
  startApp();
  const told = (next: Tool[]) =>
    act(async () => subscribe.mock.calls[0][1]({ seq: null, ts: "2027-01-02T10:00:00Z", event: { scope: "registry", event: { type: "connections", tools: next } } } as EventEnvelope));
  await told(tools);
  const daemon = await settingsWindow(dom, { link, answers, beside });
  const calls = () => (client.call as unknown as Mock<(method: string, params: unknown) => unknown>).mock.calls.filter(([method]) => method.startsWith("connections."));
  return { daemon, told, browser, calls, useApp, toasts: () => useToasts.getState().toasts.map(({ message }) => message) };
}

domTest("while the daemon offers no tool, nothing of the page nor of the search speaks of any", file, async (dom) => {
  const before = ["account-settings", "linear-key", "slack-settings", "mobile-settings", "worker-settings"];
  const { told } = await opened(dom, [], { link: "connections" });
  expect(drawn()).toEqual(before);
  expect(document.body.textContent).not.toContain("Tools for your agents");
  await dom.fill('[aria-label="Search settings"]', "mcp");
  expect(document.body.textContent).toContain("Nothing for “mcp”");
  await dom.fill('[aria-label="Search settings"]', "");
  await dom.click('[data-testid="settings-connections"]');
  await told([LINEAR, SENTRY]);
  expect(drawn()).toEqual([...before, "agent-tools", "tool-linear", "tool-sentry"]);
  // Under a title of its own, not among the lines of the page's frame.
  const frame = document.querySelector('[data-setting="linear-key"]')?.parentElement;
  expect(!!frame?.querySelector('[data-setting="agent-tools"]')).toBe(false);
  // Linear is there twice, for its tickets and for the agents: no two lines go by one name.
  const names = [...document.querySelectorAll('[data-setting] [id^="setting-"]:not([id$="-hint"])')].map((name) => name.textContent);
  expect(names).toContain("Linear tickets");
  expect(names).toContain("Linear");
  expect(new Set(names).size).toBe(names.length);
  await dom.fill('[aria-label="Search settings"]', "mcp");
  expect(document.querySelector("[data-found]")?.getAttribute("data-setting")).toBe("agent-tools");
});

domTest("a tool is connected in the user's browser, and the line follows what the daemon tells", file, async (dom) => {
  const { told, browser, calls, useApp } = await opened(dom, [LINEAR, SENTRY], { answers: { "connections.connect": { tools: [], url: SIGN_IN } } });
  expect(document.querySelector('[data-setting="agent-tools"]')?.textContent).toStartWith(
    "Tools for your agentsConnect once for Claude, Codex and Mistral; nothing changes in your terminal.",
  );
  expect([says(), buttons()]).toEqual(["Issues and projects.", [["Connect", "Linear: Connect"]]]);
  // A link to the section leads the keyboard to its first control.
  expect(focused()).toBe("tool-linear");
  await press("Enter");
  expect(calls()).toEqual([["connections.connect", { id: "linear", level: "write" }]]);
  await dom.until(() => browser.mock.calls.length > 0);
  expect(browser.mock.calls).toEqual([[SIGN_IN]]);

  await told([{ ...LINEAR, status: "connecting" }, SENTRY]);
  expect([says(), buttons(), says("sentry")]).toEqual(["Waiting for Linear…", [["Cancel", "Linear: Cancel"]], "Errors and performance."]);
  expect(focused()).toBe("tool-linear");

  await act(async () => useApp.setState({ workspaces: { w: { id: "w", slug: "calm-river", title: "Coupon stacking rules" } as never } }));
  const on: Tool = { ...LINEAR, status: "on", account: "nadia@team.example", last_used: { at: new Date(Date.now() - 12 * 60_000).toISOString(), workspace: "calm-river" } };
  await told([on, SENTRY]);
  expect(line().querySelector("[id$=-hint]")?.textContent).toBe("Connected as nadia@team.example.Used 12m ago in Coupon stacking rules.");
  // Read aloud when it changes: where the tool stands, not each minute that passes since its last use.
  expect(says()).toBe("Connected as nadia@team.example.");
  expect(buttons()).toEqual([["Read and write", "What agents can do in Linear: Read and write"], ["Disconnect", "Linear: Disconnect"]]);
  expect(focused()).toBe("tool-linear");
  await press("Enter");
  expect(calls().at(-1)).toEqual(["connections.disconnect", { id: "linear" }]);
});

domTest("a sign-in given up opens no page and says nothing more, and the second press of a double click gives up none", file, async (dom) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let fail!: (error: Error) => void;
  const { daemon, told, browser, calls, toasts } = await opened(dom, [LINEAR], {
    answers: { "connections.connect": new Promise((_, reject) => (fail = reject)), "connections.cancel": { tools: [] } },
  });
  await dom.click('[data-testid="tool-linear"]');
  await told([{ ...LINEAR, status: "connecting" }]);
  const again = new window.MouseEvent("click", { bubbles: true, detail: 2 });
  await act(async () => void document.querySelector('[data-testid="tool-linear"]')?.dispatchEvent(again));
  expect(calls().map(([method]) => method)).toEqual(["connections.connect"]);
  await dom.click('[data-testid="tool-linear"]');
  expect(calls().at(-1)).toEqual(["connections.cancel", { id: "linear" }]);
  await act(async () => fail(new RpcCallError("connections.connect", { code: -32010, message: "Could not start sign-in." })));
  await told([LINEAR]);
  expect([browser.mock.calls, toasts(), says()]).toEqual([[], [], "Issues and projects."]);

  // Nor does one whose page came as it was given up.
  let answer!: (login: unknown) => void;
  daemon.answers["connections.connect"] = new Promise((resolve) => (answer = resolve));
  await dom.click('[data-testid="tool-linear"]');
  await told([{ ...LINEAR, status: "connecting" }]);
  await dom.click('[data-testid="tool-linear"]');
  await act(async () => answer({ tools: [], url: SIGN_IN }));
  await told([LINEAR]);
  expect([browser.mock.calls, toasts()]).toEqual([[], []]);

  // One that failed by itself says so.
  daemon.answers["connections.connect"] = new RpcCallError("connections.connect", { code: -32010, message: "Could not start sign-in." });
  await dom.click('[data-testid="tool-linear"]');
  await dom.until(() => toasts().length > 0);
  expect(toasts()).toEqual(["Could not connect Linear: Could not start sign-in."]);
});

domTest("a browser that does not open ends the wait and is said", file, async (dom) => {
  const { browser, calls, toasts } = await opened(dom, [LINEAR], { answers: { "connections.connect": { tools: [], url: SIGN_IN } } });
  browser.mockRejectedValue(new Error("no browser"));
  await dom.click('[data-testid="tool-linear"]');
  await dom.until(() => toasts().length > 0);
  expect(toasts()).toEqual(["Could not connect Linear: your browser did not open Linear's page (no browser)"]);
  expect(calls().at(-1)).toEqual(["connections.cancel", { id: "linear" }]);
});

domTest("a tool that could not be disconnected is still there, and the user is told why", file, async (dom) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const refused = new RpcCallError("connections.disconnect", { code: -32010, message: "Could not erase the connection. Unlock your keyring and try again." });
  const { toasts } = await opened(dom, [{ ...LINEAR, status: "on" }], { answers: { "connections.disconnect": refused } });
  await dom.click('[title="Linear: Disconnect"], [aria-label="Linear: Disconnect"]');
  await dom.until(() => toasts().length > 0);
  expect(toasts()).toEqual(["Could not disconnect Linear: Could not erase the connection. Unlock your keyring and try again."]);
  expect(buttons().map(([text]) => text)).toEqual(["Read and write", "Disconnect"]);
});

domTest("a tool that stopped says why, and connects again at the level it had", file, async (dom) => {
  const { told, calls } = await opened(dom, [{ ...LINEAR, status: "expired", level: "read" }]);
  expect([says(), buttons()]).toEqual(["Linear signed you out: your agents can no longer use it.", [["Reconnect", "Linear: Reconnect"]]]);
  expect(line().querySelector('[role="status"]')?.className).toContain("text-attention");
  await dom.click('[data-testid="tool-linear"]');
  expect(calls()).toEqual([["connections.connect", { id: "linear", level: "read" }]]);
  await told([{ ...LINEAR, status: "failed", error: "Could not connect Linear. Try signing in again." }]);
  expect([says(), buttons()]).toEqual(["Could not connect Linear. Try signing in again.", [["Reconnect", "Linear: Reconnect"]]]);
});

domTest("what agents can do in a tool is chosen on its line; to write in one they only read, the user signs in again", file, async (dom) => {
  const { daemon, told, browser, calls } = await opened(dom, [{ ...LINEAR, status: "on" }], { answers: { "connections.set_level": { tools: [] } } });
  const choose = async (level: string) => {
    await dom.click('[data-testid="tool-linear-level"]');
    const option = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((one) => one.textContent?.startsWith(level));
    await dom.until(() => !!option());
    await act(async () => option()!.click());
  };
  await choose("Read only");
  expect(calls()).toEqual([["connections.set_level", { id: "linear", level: "read" }]]);
  expect(browser).not.toHaveBeenCalled();
  await told([{ ...LINEAR, status: "on", level: "read" }]);
  expect(buttons()[0]).toEqual(["Read only", "What agents can do in Linear: Read only"]);
  daemon.answers["connections.set_level"] = { tools: [], url: SIGN_IN };
  await choose("Read and write");
  expect(calls().at(-1)).toEqual(["connections.set_level", { id: "linear", level: "write" }]);
  await dom.until(() => browser.mock.calls.length > 0);
  expect(browser.mock.calls).toEqual([[SIGN_IN]]);
});

domTest("the message's + leads to the section when there is a tool in it, and is as before otherwise", file, async (dom) => {
  const { ComposerAddMenu } = await import("../chat/ComposerAddMenu");
  const { openSettings } = await import("@/state/app");
  const menu = (connectors: boolean) => (
    <ComposerAddMenu workspaceId="w" agent="codex" connectors={connectors} slackSuggested={false} sessionStarted={false} onFiles={() => {}} onResult={() => {}} />
  );
  const items = () => [...document.querySelectorAll<HTMLElement>("[data-popover] button")];
  const open = () => dom.click('button[title="Add to chat"]');
  const { told, useApp } = await opened(dom, [], { beside: menu(true) });
  await act(async () => openSettings(false));
  await open();
  expect(items().map((item) => item.textContent?.trim())).toEqual(["Attach files…", "Add connector…"]);
  await open();
  await told([LINEAR, SENTRY]);
  await open();
  expect(items().map((item) => item.textContent?.trim())).toEqual(["Attach files…", "Tools for your agents…", "Add connector…"]);
  await act(async () => items()[1]?.click());
  await dom.until(() => !!document.querySelector('[data-setting="agent-tools"]'));
  expect(document.querySelector("[data-found]")?.getAttribute("data-setting")).toBe("agent-tools");
  expect(focused()).toBe("tool-linear");

  // A chat that takes no connector (a design chat's) is not offered them.
  await act(async () => useApp.setState({ extensions: [{ id: "database", name: "Database", version: "0.33.0", enabled: true, package: { desired_installed: true } }] as never, settingsOpen: false }));
  await dom.render(menu(false));
  await open();
  expect(items().map((item) => item.textContent?.trim())).toEqual(["Attach files…", "Database result"]);
});

domTest("the tools are read at each connection, and a daemon that has none to tell leaves the list empty", file, async () => {
  const { client, startApp, useApp } = await import("@/state/app");
  spyOn(client, "start").mockImplementation(() => {});
  const connection = spyOn(client, "onStateChange");
  const { RpcCallError } = await import("@/lib/rpc");
  let answer: unknown = { tools: [LINEAR] };
  spyOn(client, "call").mockImplementation((async (method: string) => {
    if (method !== "connections.list") return new Promise(() => {});
    if (answer instanceof Error) throw answer;
    return answer;
  }) as never);
  startApp();
  const connects = () => act(async () => connection.mock.calls.forEach(([told]) => told({ status: "open" } as never)));
  await connects();
  expect(useApp.getState().agentTools).toEqual([LINEAR]);
  answer = new RpcCallError("connections.list", { code: -32601, message: "no such method" });
  await connects();
  expect(useApp.getState().agentTools).toEqual([]);
});
