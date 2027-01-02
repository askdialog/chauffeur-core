import { expect } from "bun:test";
import { domTest, press, pressTab } from "@/test/dom";
import { appSettings } from "@/test/settings";
import { drawn, focused, settingsWindow } from "@/test/settingsWindow";

const file = import.meta.path;
const { workspaces, linear } = appSettings();
const line = (id: string) => document.querySelector(`[data-setting="${id}"]`);
const search = '[aria-label="Search settings"]';
const advanced = () => document.querySelector('[data-testid="settings-advanced"]');
const releases = { "update.status": { current: "1.0.0", available: null, phase: "idle", error: null, releases_url: "https://example.com/releases" } };
const phone = { "mobile.status": { enabled: true, relay: "", managed: true, key_saved: true, phase: "ready", error: null, connected_devices: 0, paired_devices: 0 } };
const spotlight = { "spotlight.status": { state: "indexed", folder: "/Users/nadia/chauffeur", offered: true } };

domTest("nine pages and no tab hold every setting, each with what changes it, the less used ones folded under Advanced", file, async ({ render, click, until }) => {
  const { PAGES, settingsHere } = await import("@/lib/settings");
  const { useDesktopNotifications } = await import("@/lib/desktopNotifications");
  const settings = appSettings({ error_reports_available: true, workspaces: { ...workspaces, memory_guard_percent: 75 } });
  await settingsWindow({ render, until }, { settings, answers: { ...releases, ...phone, ...spotlight } });
  expect(document.querySelectorAll('[role="dialog"] nav')).toHaveLength(1);
  const nav = [...document.querySelectorAll('nav[aria-label="Settings pages"] button')];
  expect(nav.map((button) => button.textContent?.trim())).toEqual(PAGES.map(({ name }) => name));
  const here = settingsHere({ settings, desktop: useDesktopNotifications.getState(), member: true });
  for (const { id: page } of PAGES.slice(1)) {
    await click(`[data-testid="settings-${page}"]`);
    const ids = (folded: boolean) => here.filter((setting) => setting.page === page && (!folded || !setting.advanced)).map(({ id }) => id as string);
    expect([page, drawn()]).toEqual([page, ids(true)]);
    const more = ids(false).length - ids(true).length;
    expect([page, advanced()?.textContent ?? ""]).toEqual([page, more ? `Advanced · ${more}${page === "agents" ? ", 1 modified" : ""}` : ""]);
    if (more) await click('[data-testid="settings-advanced"]');
    expect([page, drawn()]).toEqual([page, ids(false)]);
    await until(() => ids(false).every((id) => !!line(id)?.querySelector("[data-control] :is(button, input)")));
  }
});

domTest("a search opens the setting's page, unfolds Advanced and shows it; the arrows go through what it found, and Enter to its control", file, async ({ render, fill, click, until }) => {
  await settingsWindow({ render, until });
  await fill(search, "memory");
  expect(document.querySelector('[role="status"]')?.textContent).toBe("4 settings");
  expect([line("memory-guard-percent")?.hasAttribute("data-found"), advanced()?.getAttribute("aria-expanded")]).toEqual([true, "true"]);
  document.querySelector<HTMLElement>(search)?.focus();
  await press("ArrowDown");
  expect(document.querySelector("[data-found]")?.getAttribute("data-setting")).toBe("idle-minutes");
  expect(document.activeElement?.matches(search)).toBe(true);
  await press("Enter");
  expect(focused()).toBe("idle-minutes");
  await click('[data-testid="settings-result-debug-mode"]');
  expect([document.querySelector("[data-found]")?.getAttribute("data-setting"), focused()]).toEqual(["debug-mode", "debug-mode"]);
  await fill(search, "nothing like it");
  expect([drawn(), document.querySelector('[data-testid="settings-content"] h2')?.textContent]).toEqual([[], "Nothing for “nothing like it”"]);
});

domTest("Escape empties the search before it closes the window", file, async ({ render, fill, until }) => {
  await settingsWindow({ render, until });
  await fill(search, "sound");
  document.querySelector<HTMLElement>(search)?.focus();
  await press("Escape");
  expect([document.querySelector<HTMLInputElement>(search)?.value, document.querySelectorAll('nav[aria-label="Settings pages"]').length]).toEqual(["", 1]);
  await press("Escape");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

domTest("what the user changed is marked, gathered under Modified, and goes back to its first value; the keyboard follows", file, async ({ render, click, until }) => {
  const settings = appSettings({ prompt_suggestions: false, start_at_login: true, workspaces: { ...workspaces, memory_guard_percent: 75 } });
  const daemon = await settingsWindow({ render, until }, { settings });
  const filter = () => document.querySelector('[data-testid="settings-modified"]');
  expect(filter()?.textContent).toBe("Modified · 3");
  await click('[data-testid="settings-modified"]');
  expect([filter()?.getAttribute("aria-pressed"), drawn()]).toEqual(["true", ["prompt-suggestions", "memory-guard-percent", "start-at-login"]]);
  expect(line("memory-guard-percent")?.textContent).toMatch(/^Agents & models › AdvancedMemory limit Back to “60% of this (Mac|computer)”/);
  await click('[data-testid="prompt-suggestions-back"]');
  expect([daemon.changes, drawn()]).toEqual([[{ prompt_suggestions: true }], ["memory-guard-percent", "start-at-login"]]);
  // The line is gone: the one that took its place has the keyboard.
  expect(focused()).toBe("memory-guard-percent");
  await click('[data-testid="start-at-login-back"]');
  expect(focused()).toBe("memory-guard-percent");
  // On its page, it stays, with the keyboard on its control.
  await click('[data-setting="memory-guard-percent"] button');
  expect([document.querySelector("[data-found]")?.getAttribute("data-setting"), advanced()?.getAttribute("aria-expanded")]).toEqual(["memory-guard-percent", "true"]);
  await click('[data-testid="memory-guard-percent-back"]');
  expect(daemon.settings.workspaces.memory_guard_percent).toBe(60);
  expect([document.querySelector('[data-testid="memory-guard-percent-back"]'), focused(), filter()?.textContent]).toEqual([null, "memory-guard-percent", "Modified · 0"]);
  await click('[data-testid="settings-modified"]');
  expect(document.querySelector('[data-testid="settings-content"]')?.textContent).toContain("Everything is as on the first day.");
});

domTest("a panel opens in place of its page and gives the keyboard back to its line", file, async ({ render, click, until }) => {
  await settingsWindow({ render, until }, { settings: appSettings({ workspaces: { ...workspaces, clone_roots: ["~/code"] } }) });
  await click('[data-testid="settings-code"]');
  await click('[data-testid="settings-advanced"]');
  await click('button[data-testid="clone-roots"]');
  expect([document.querySelector('[data-testid="settings-content"] h2')?.textContent, drawn(), focused()]).toEqual(["Where your code is", [], "settings-back"]);
  await pressTab();
  expect(document.activeElement?.getAttribute("title")).toBe("Remove ~/code");
  await click('[data-testid="settings-back"]');
  expect([focused(), advanced()?.getAttribute("aria-expanded"), document.querySelector("[data-found]")]).toEqual(["clone-roots", "true", null]);
});

domTest("the links the app and its cards had before still lead to their setting", file, async ({ render, click, until }) => {
  const { act } = await import("react");
  const { openSettings, useApp } = await import("@/state/app");
  await settingsWindow({ render, until }, { link: "search" });
  const shown = () => document.querySelector("[data-found]")?.getAttribute("data-setting") ?? document.querySelector('[data-testid="settings-content"] h2')?.textContent;
  expect([shown(), focused()]).toEqual(["search-semantic", "search-semantic"]);
  // With the window open and gone elsewhere, the same link twice included.
  for (const [link, leads] of [["prompts", "Saved messages"], ["transfer", "Cloud machine"], ["sleep", "keep-awake-never"], ["sleep", "keep-awake-never"], ["workspaces", "Code"], ["slack", "Slack"]] as const) {
    await click('[data-testid="settings-about"]');
    await act(async () => openSettings(true, link));
    expect([link, shown()]).toEqual([link, leads]);
  }
  await act(async () => openSettings(true, "extensions"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toStartWith("Extensions");
  await act(async () => openSettings(true, "daily-review"));
  expect(useApp.getState()).toMatchObject({ settingsOpen: false, page: "reviews" });
});

domTest("Slack's own panel is for members: its link leads the others to the account that makes one, and losing it closes the panel", file, async ({ render, until }) => {
  const { act } = await import("react");
  const { client, openSettings, useApp } = await import("@/state/app");
  await settingsWindow({ render, until }, { link: "slack" });
  const title = () => document.querySelector('[data-testid="settings-content"] h2')?.textContent;
  const member = (member: boolean) => act(async () => useApp.setState({ identity: { email: member ? "user@team.example" : null, team_domain: "team.example", member, can_sign_in: true, can_share: true } }));
  expect(title()).toBe("Slack");
  await member(false);
  expect([title(), focused(), line("slack-settings")]).toEqual(["Connections", "account-settings", null]);
  await act(async () => openSettings(false));
  const asked = (client.call as unknown as { mock: { calls: string[][] } }).mock.calls;
  asked.length = 0;
  await act(async () => openSettings(true, "slack"));
  await until(() => title() === "Connections");
  expect([focused(), asked.map(([method]) => method).filter((method) => method.startsWith("slack."))]).toEqual(["account-settings", []]);
  // Signed in from there, the user is where the link led.
  await member(true);
  expect(title()).toBe("Slack");
});

domTest("a change the daemon refuses is said, and the setting keeps its value; settings that cannot be read can be asked again", file, async ({ render, click, until }) => {
  const daemon = await settingsWindow({ render, until }, { link: "start-at-login" });
  const on = () => document.querySelector('button[data-testid="start-at-login"]')?.getAttribute("aria-checked");
  daemon.answers["settings.set"] = new Error("the disk is full");
  await click('button[data-testid="start-at-login"]');
  expect([document.querySelector('[role="alert"]')?.textContent, on()]).toEqual(["Could not change it: the disk is full", "false"]);
  // It is about this page's setting: elsewhere, it says nothing.
  await click('[data-testid="settings-about"]');
  expect(document.querySelectorAll('[role="alert"]').length).toBe(0);
  await click('[data-testid="settings-machine"]');
  delete daemon.answers["settings.set"];
  await click('button[data-testid="start-at-login"]');
  expect([document.querySelector('[role="alert"]'), on()]).toEqual([null, "true"]);

  const { act } = await import("react");
  const { openSettings } = await import("@/state/app");
  await act(async () => openSettings(false));
  daemon.answers["settings.get"] = new Error("the daemon is starting");
  await act(async () => openSettings());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not read the settings: the daemon is starting");
  delete daemon.answers["settings.get"];
  await click('[role="alert"] button');
  expect(document.querySelector('[data-testid="settings-content"] h2')?.textContent).toBe("Essentials");
});

domTest("Essentials puts first what waits for the user, each with the way to settle it", file, async ({ render, click, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const { useApp } = await import("@/state/app");
  useApp.setState({ usage: [{ agent: "claude", account: "signed_out" }, { agent: "codex", account: "signed_in" }] as never });
  const settings = appSettings({ linear: { ...linear, key_saved: true }, workspaces: { ...workspaces, default_repos: ["shop-web", "shop-api"] } });
  await settingsWindow({ render, until }, { settings, answers: { "linear.viewer": new RpcCallError("linear.viewer", { code: 401, message: "Linear refuses the API key" }) } });
  const needs = () => [...document.querySelectorAll('[data-testid="needs"] [data-line]')].map((need) => need.getAttribute("data-line"));
  await until(() => needs().length === 2);
  expect(needs()).toEqual(["need-agents", "need-linear"]);
  const content = document.querySelector('[data-testid="settings-content"]');
  expect(content?.querySelectorAll("[data-line]")).toHaveLength(8);
  expect(content?.querySelector("[data-line]")?.textContent).toBe("Claude is signed outIts chats cannot run until you sign in again.Sign in to Claude");
  expect(content?.textContent).toContain("Codex is connected.");
  expect(content?.textContent).toContain("Each workspace starts with shop-web and shop-api.");
  await click('[data-line="need-linear"] button');
  expect(document.querySelector('[data-testid="settings-content"] h2')?.textContent).toBe("Linear tickets");
  await until(() => !!content?.isConnected || !!document.querySelector('[data-testid="linear-key-replace"]'));
  expect(document.querySelector('[data-testid="linear-key-replace"]')).not.toBeNull();
});

domTest("started without the network, Essentials tells nothing disconnected", file, async ({ render, until }) => {
  const { useApp } = await import("@/state/app");
  useApp.setState({ usage: [{ agent: "claude", account: "unknown", error: "no answer after 20 s" }, { agent: "vibe", account: "unknown", error: null }] as never });
  const silent = new Error("timed out");
  await settingsWindow({ render, until }, {
    settings: appSettings({ linear: { ...linear, key_saved: true } }),
    answers: { "linear.viewer": silent, "slack.status": silent, "mobile.status": silent, "github.status": { account: null, unanswered: true } },
  });
  const says = (id: string) => document.getElementById(`setting-${id}-hint`)?.textContent;
  await until(() => says("connections") !== "Asking them…");
  expect([says("agents"), says("connections"), document.querySelector('[data-testid="needs"]')]).toEqual([
    "Claude does not answer.", "Linear, Slack and phone access do not answer.", null,
  ]);
});
