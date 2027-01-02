import { expect } from "bun:test";
import type { AppSettings, LoadoutEntry } from "@chauffeur/protocol";
import { act } from "react";
import { type DomTest, domTest } from "@/test/dom";
import { appSettings } from "@/test/settings";
import { settingsWindow } from "@/test/settingsWindow";

const sol: LoadoutEntry = { agent: "codex", model: "sol", fast: false };
const luna = { ...sol, model: "luna" };
const nova = { ...sol, model: "nova" };
const exception = '[aria-label="Parent exception 1"]';
const save = '[data-testid="save-model"]';
const model = '[data-testid="model-field"]';

/** Settings, at the setting `link` names. */
async function setup(dom: DomTest, link: string, settings: Partial<AppSettings> = {}) {
  const { useApp } = await import("@/state/app");
  const models = [sol, luna, nova].map(({ model }) => ({
    id: model, name: model, efforts: ["medium", "high"], default_effort: "medium", resolved: null,
    description: "", supports_fast: model !== "nova", is_default: model === "sol",
  }));
  useApp.setState({ chatDefault: settings.chat_default, models: [{ agent: "codex", models, error: null }], loadout: [sol, luna] });
  return settingsWindow(dom, { link, settings: appSettings(settings) });
}

async function choose(selector: string, text: string, index = 0) {
  await act(async () => document.querySelectorAll<HTMLElement>(selector)[index].click());
  const option = [...document.querySelectorAll<HTMLElement>("[data-popover] [role=option]")].find((item) => item.textContent === text)!;
  await act(async () => option.click());
}

domTest("a new child rule saves only after the user picks both models", import.meta.path, async (dom) => {
  const { click } = dom;
  const daemon = await setup(dom, "child-model-switch");
  await click('button[aria-expanded="false"]:not([aria-haspopup])');
  await click('[data-testid="add-exception"]');
  const disabled = () => document.querySelector<HTMLButtonElement>(save)!.disabled;
  expect(disabled()).toBe(true);
  await choose(`${exception} ${model}`, "Codex · sol", 1);
  expect(disabled()).toBe(true);
  await choose(`${exception} ${model}`, "Claude Code · All models");
  expect(disabled()).toBe(false);
  await click(save);
  expect(daemon.changes).toEqual([{ child_models: { enabled: true, rules: [
    { parent_agent: "claude", child_agent: "codex", child_model: "sol", fast: false },
  ] } }]);
  expect(document.querySelector('[data-setting="child-model-switch"] [data-control]')?.textContent).toBe("1 exception");
});

domTest("editing inherited effort keeps the new-chat model and Fast mode for children", import.meta.path, async (dom) => {
  const daemon = await setup(dom, "child-effort", { chat_default: { ...luna, fast: true } });
  expect(document.querySelector('[data-testid="child-fast"]')?.getAttribute("aria-checked")).toBe("true");
  await choose('[data-testid="child-effort"]', "High");
  await dom.click(save);
  expect(daemon.changes).toEqual([{ child_models: { enabled: true, rules: [],
    default: { ...luna, fast: true, effort: "high" } } }]);
});

domTest("adding a fallback pins the inherited default and preserves exceptions", import.meta.path, async (dom) => {
  const rule = { parent_agent: "claude", child_agent: "codex", child_model: "nova" } as const;
  const daemon = await setup(dom, "child-model-switch", { child_models: { enabled: true, rules: [rule] } });
  await dom.click('[data-testid="add-fallback"]');
  await dom.click(save);
  expect(daemon.changes).toEqual([{ child_models: { enabled: true, rules: [rule], default: sol, fallbacks: [luna] } }]);
});

domTest("what a child's chat would say is previewed as the daemon words it", import.meta.path, async (dom) => {
  const says = async (primary: LoadoutEntry) => {
    await setup(dom, "child-model-switch", { child_models: { enabled: true, rules: [], default: primary, fallbacks: [luna] } });
    return document.querySelector("details")?.textContent;
  };
  expect(await says({ agent: "claude", model: "opus", fast: false })).toContain("Used luna: Claude's weekly limit is reached");
  // Two models of one agent share its limits.
  expect(await says(sol)).toContain("Used luna: Codex does not offer sol");
});

domTest("returning to new chats clears child options and fallbacks", import.meta.path, async (dom) => {
  const daemon = await setup(dom, "child-fast", { child_models: { enabled: true, default: luna, fallbacks: [nova], rules: [] } });
  await choose(model, "Same as new chats · sol");
  await dom.click(save);
  expect(daemon.changes).toEqual([{ child_models: { enabled: true, rules: [] } }]);
});

domTest("disabled exceptions survive editing the primary and reordering fallbacks, and a refused save keeps the draft", import.meta.path, async (dom) => {
  const { click } = dom;
  const rules = [{ parent_agent: "claude", child_agent: "codex", child_model: "retired" }] as const;
  const daemon = await setup(dom, "child-fast", { child_models: { enabled: false, rules: [...rules], default: sol, fallbacks: [luna, nova] } });
  expect(document.body.textContent).toContain("retired");
  await click('[data-testid="child-fast"]');
  await choose('[data-testid="child-effort"]', "High");
  await click('[title="Move fallback 2 up"]');
  daemon.answers["settings.set"] = new Error("the disk is full");
  await click(save);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Could not change it: the disk is full");
  delete daemon.answers["settings.set"];
  await click(save);
  expect(daemon.changes).toEqual([{ child_models: { enabled: false, rules: [...rules],
    default: { ...sol, fast: true, effort: "high" }, fallbacks: [nova, luna] } }]);
});

domTest("the model of chauffeur new is its own until it goes back to that of new chats, which clears all its keys", import.meta.path, async (dom) => {
  const daemon = await setup(dom, "cli-model-switch", { default_agent: "codex", default_model: "luna", default_fast: true });
  const says = () => document.querySelector('[data-testid="cli-model-switch"]')?.textContent;
  expect(says()).toContain("luna");
  await dom.click('[data-testid="cli-model-switch-back"]');
  expect([daemon.changes, says()]).toEqual([[{ default_agent: "", default_model: "" }], "Same as new chats"]);
});

domTest("reordering shortcuts pins the old implicit chat default first", import.meta.path, async (dom) => {
  const { client } = await import("@/state/app");
  await setup(dom, "favorite-effort");
  await dom.click('[title="Move sol down"]');
  expect(client.call).toHaveBeenCalledWith("settings.set", { chat_default: sol });
  expect(client.call).toHaveBeenCalledWith("loadout.set", { entries: [luna, sol] });
});

domTest("the chat default saves without moving favorites", import.meta.path, async (dom) => {
  const { client } = await import("@/state/app");
  const daemon = await setup(dom, "chat-default");
  await dom.click('[data-testid="chat-default"] button');
  const option = [...document.querySelectorAll<HTMLElement>("[data-popover] [role=option]")].find((row) => row.textContent?.includes("luna"));
  await act(async () => option?.click());
  expect(daemon.changes).toEqual([{ chat_default: luna }]);
  expect(client.call).not.toHaveBeenCalledWith("loadout.set", expect.anything());
});

domTest("a rule keeps its own fallback options when the default is inherited", import.meta.path, async (dom) => {
  const { click } = dom;
  const rule = { parent_agent: "claude", child_agent: "codex", child_model: "luna" } as const;
  const daemon = await setup(dom, "child-effort", { child_models: { enabled: true, rules: [rule] } });
  await click(`${exception} [data-testid="add-fallback"]`);
  await click(`${exception} [aria-label="Fast mode for sol"]`);
  await choose(`${exception} [aria-label="Reasoning effort for sol"]`, "High");
  await click(save);
  expect(daemon.changes).toEqual([{ child_models: { enabled: true, rules: [
    { ...rule, fallbacks: [{ ...sol, fast: true, effort: "high" }] },
  ] } }]);
});

domTest("a favorite takes its own speed, and an explicit default stays untouched", import.meta.path, async (dom) => {
  const { client } = await import("@/state/app");
  const daemon = await setup(dom, "favorite-fast", { chat_default: nova });
  await dom.click('[data-testid="llm-favorite-0"] [aria-expanded]');
  await dom.click('[data-testid="favorite-fast"]');
  expect(daemon.changes).toEqual([]);
  expect(client.call).toHaveBeenCalledWith("loadout.set", { entries: [{ ...sol, fast: true }, luna] });
});

domTest("where models are chosen, an agent that gave none is named, and can be asked again", import.meta.path, async (dom) => {
  const { client, useApp } = await import("@/state/app");
  for (const link of ["child-model-switch", "llm-favorites"]) {
    await setup(dom, link);
    expect([link, document.querySelector('[data-testid="models-missing"]')]).toEqual([link, null]);
    await act(async () => useApp.setState((s) => ({ models: [...(s.models ?? []), { agent: "claude", models: [], error: "not signed in" }] })));
    expect(document.querySelector('[data-testid="models-missing"]')?.textContent).toBe("Claude did not give its models: what you chose stays.Ask again");
    await dom.click('[data-testid="models-missing"] button');
    expect(client.call).toHaveBeenLastCalledWith("models.list", { refresh: true });
    await act(async () => useApp.setState({ modelsLoading: false }));
  }
});
