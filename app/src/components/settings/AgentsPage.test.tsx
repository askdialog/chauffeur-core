import { expect } from "bun:test";
import type { LoadoutEntry } from "@chauffeur/protocol";
import { act } from "react";
import { deferred, type DomTest, domTest } from "@/test/dom";
import { appSettings } from "@/test/settings";
import { settingsWindow } from "@/test/settingsWindow";

const file = import.meta.path;
const sol: LoadoutEntry = { agent: "codex", model: "sol", effort: "medium", fast: false };
const luna = { ...sol, model: "luna" };
const says = (id: string) => document.querySelector(`[data-testid="${id}"] button`)?.textContent;

/** Settings, on an installation where no default model was ever chosen. */
async function setup(dom: DomTest, link: string | null = null) {
  const { useApp } = await import("@/state/app");
  const models = [sol, luna].map(({ model }) => ({
    id: model, name: model, efforts: ["medium", "high"], default_effort: "medium", resolved: null, description: "", supports_fast: false, is_default: model === "sol",
  }));
  useApp.setState({ models: [{ agent: "codex", models, error: null }], loadout: [sol, luna] });
  return settingsWindow(dom, { link, settings: appSettings({ chat_default: undefined }), answers: { "loadout.set": {} } });
}

domTest("the favorites in another order leave the default model no one chose as new chats start with it", file, async (dom) => {
  const { saveLoadout } = await import("@/state/app");
  const daemon = await setup(dom);
  expect(says("chat-default")).toBe("solMedium");
  // As the picker does, from this window's own controls too.
  await act(() => saveLoadout([luna, sol]));
  expect(daemon.settings.chat_default).toEqual(sol);
  expect(says("chat-default")).toBe("solMedium");
  // Its effort changed, it is still that model.
  await dom.click('[data-testid="chat-default"] button');
  await dom.click("[data-popover] [data-testid=model-effort]");
  await act(async () => [...document.querySelectorAll<HTMLElement>("[data-popover] button")].find((level) => level.textContent === "High")?.click());
  expect(daemon.settings.chat_default).toEqual({ ...sol, effort: "high" });
});

domTest("no model is taken for the default, nor favorites counted, before the favorites are read", file, async (dom) => {
  const { useApp } = await import("@/state/app");
  const { promise, resolve } = deferred<unknown>();
  const daemon = await setup(dom, "about");
  await act(async () => useApp.setState({ loadout: null }));
  daemon.answers["loadout.get"] = promise;
  await dom.click('[data-testid="settings-agents"]');
  const count = () => document.querySelector('button[data-testid="llm-favorites"]')?.textContent;
  expect([says("chat-default"), count()]).toEqual(["Agent default", "Open"]);
  resolve({ entries: [luna] });
  await dom.until(() => count() === "1 favorite");
  expect(says("chat-default")).toBe("lunaMedium");
});

domTest("until it is known how many models this machine has, their line does not offer to install one", file, async (dom) => {
  const daemon = await setup(dom, "agents");
  const line = () => document.querySelector('button[data-testid="local-models"]')?.textContent;
  expect(line()).toBe("Open");
  daemon.answers["ollama.status"] = { models: [] };
  await dom.click('[data-testid="settings-code"]');
  await dom.click('[data-testid="settings-agents"]');
  await dom.until(() => line() === "Install");
});
