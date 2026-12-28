import { expect, spyOn } from "bun:test";
import type { SearchStatus } from "@chauffeur/protocol";
import { act } from "react";
import { appSettings } from "@/test/settings";
import { domTest } from "@/test/dom";

const file = import.meta.path;
const status = (changes: Partial<SearchStatus>): SearchStatus => ({
  semantic: "ready", model: "embeddinggemma", embedded: 10, total: 10, messages: 2_400, messages_read: 2_400, download_size: 0, kept: 0, setup: null, ...changes,
});
const row = () => document.querySelector('[data-setting="search-semantic"]')?.textContent ?? "";
const buttons = () => [...document.querySelectorAll('[data-setting="search-semantic"] [data-control] button')].map((button) => button.textContent);
const press = (name: string) => act(async () => { [...document.querySelectorAll("button")].find((button) => button.textContent === name)!.click(); });

/** Settings › This Mac over a daemon that says `now`. */
async function open(render: (node: React.ReactNode) => Promise<void>, now: SearchStatus, unreadable = "") {
  const { client, useApp } = await import("@/state/app");
  const { SettingsDialog } = await import("./SettingsDialog");
  const daemon = { now, calls: [] as string[], refuses: "", unreadable };
  spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "settings.get") {
      const settings = appSettings();
      settings.search = { ...settings.search, semantic: daemon.now.semantic !== "disabled" };
      return settings;
    }
    if (method === "search.status") {
      if (daemon.unreadable) throw new Error(daemon.unreadable);
      return daemon.now;
    }
    if (!method.startsWith("search.")) return new Promise(() => {});
    daemon.calls.push(`${method} ${JSON.stringify(params)}`);
    if (daemon.refuses) throw new Error(daemon.refuses);
    if (method === "search.turn_off") daemon.now = status({ semantic: "disabled", ...((params as { free: boolean }).free ? { kept: 0, download_size: 803_200_266 } : { kept: 861_000_000 }) });
    if (method === "search.turn_on") daemon.now = status({ messages_read: 600, setup: { step: "reading", completed: 0, total: 0, error: null } });
    return daemon.now;
  });
  useApp.setState({ settingsOpen: true, settingsSection: "search", identity: null });
  await render(<SettingsDialog />);
  return daemon;
}

domTest("Settings turns search by meaning off, then offers to give its room back, then to turn it on again", file, async ({ render, until }) => {
  const daemon = await open(render, status({}));
  await until(() => row().includes("On, 2,400 messages read."));
  expect(buttons()).toEqual(["Turn off"]);
  await press("Turn off");
  await until(() => row().includes("It still takes 861 MB on this computer."));
  expect(buttons()).toEqual(["Free up 861 MB", "Turn on"]);
  await press("Free up 861 MB");
  await until(() => row().includes("803 MB to download"));
  expect(buttons()).toEqual(["Turn on"]);
  await press("Turn on");
  await until(() => row().includes("Reading your history, 600 of 2,400 messages"));
  expect(buttons()).toEqual(["Turn off"]);
  expect(daemon.calls).toEqual(['search.turn_off {"free":false}', 'search.turn_off {"free":true}', "search.turn_on {}"]);
});

domTest("a refusal is said, and the row stays as it was", file, async ({ render, until }) => {
  const { useToasts } = await import("@/state/toasts");
  const daemon = await open(render, status({ semantic: "no_ollama", messages_read: 0, download_size: 803_200_266 }));
  await until(() => buttons().length > 0);
  daemon.refuses = "settings.toml is not valid TOML: fix it first";
  await press("Turn on");
  await until(() => useToasts.getState().toasts.length > 0);
  expect(useToasts.getState().toasts[0]!.message).toBe("Could not turn search by meaning on: settings.toml is not valid TOML: fix it first");
  expect(buttons()).toEqual(["Turn on"]);
});

domTest("the settings' own search finds the row, and unfolds what holds its model", file, async ({ render, fill, click, until }) => {
  await open(render, status({}));
  await until(() => row().includes("On, "));
  const model = () => document.querySelector<HTMLInputElement>('[data-testid="search-embedding-model"]')!;
  expect(model()).toBeNull();
  await fill('[aria-label="Search settings"]', "embedding");
  await click('[data-testid="settings-result-search-embedding-model"]');
  expect(document.querySelector('[data-testid="settings-advanced"]')?.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(model());
  await fill('[aria-label="Search settings"]', "by meaning");
  await click('[data-testid="settings-result-search-semantic"]');
  await until(() => document.querySelector('[data-setting="search-semantic"]')!.hasAttribute("data-found"));
});

domTest("a failed check says why, among the modified settings too, and retries without turning search on", file, async ({ render }) => {
  const daemon = await open(render, status({ semantic: "disabled" }), "Index unavailable");
  expect(row()).toContain("Index unavailable");
  await act(async () => { document.querySelector<HTMLElement>('[data-testid="settings-modified"]')!.click(); });
  expect(row()).toContain("Index unavailable");
  Object.assign(daemon, { now: status({}), unreadable: "" });
  await press("Try again");
  expect(buttons()).toEqual(["Turn off"]);
  expect(daemon.calls).toEqual([]);
});

domTest("switching search updates Modified and the reset button immediately", file, async ({ render }) => {
  await open(render, status({}));
  await press("Turn off");
  const modified = () => document.querySelector('[data-testid="settings-modified"]')?.textContent;
  expect(modified()).toBe("Modified · 1");
  expect(row()).toContain("Back to");
  await press("Turn on");
  expect(modified()).toBe("Modified · 0");
  expect(row()).not.toContain("Back to");
});

domTest("a late status check cannot undo a switch", file, async ({ render }) => {
  const { client } = await import("@/state/app");
  const { useSearchStatus } = await import("./SearchByMeaning");
  const pending = Promise.withResolvers<SearchStatus>();
  spyOn(client, "call").mockImplementation(() => pending.promise);
  function Probe() {
    const [current, setStatus] = useSearchStatus();
    return <button onClick={() => setStatus(status({ semantic: "disabled" }))}>{current?.semantic ?? "Switch"}</button>;
  }
  await render(<Probe />);
  await press("Switch");
  await act(async () => pending.resolve(status({})));
  expect(document.body.textContent).toBe("disabled");
});
